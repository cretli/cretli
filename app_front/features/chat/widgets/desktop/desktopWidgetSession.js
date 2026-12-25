import { AWAKE_STORAGE_KEY, loadSetting } from '../../../devices/desktopPanelConstants.js';
import { createDesktopClient } from '../../../devices/desktopClient.js';

/** Human-operated desktop session. Dependencies are injectable for deterministic lifecycle tests. */
export class DesktopWidgetSession {
  constructor({ request, openSocket, confirm, changed = () => {}, paint = async (_blob, _current) => {}, clear = () => {}, gate = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id), setRepeater = (fn, ms) => setInterval(fn, ms), clearRepeater = (id) => clearInterval(id), client = createDesktopClient() }) {
    this.request = request;
    this.openSocket = openSocket;
    this.confirm = confirm;
    this.changed = changed;
    this.paint = paint;
    this.clear = clear;
    // Called whenever the picture stops being trustworthy: a gesture begun before must not act after.
    this.gate = gate;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.setRepeater = setRepeater;
    this.clearRepeater = clearRepeater;
    this.client = client;
    this.id = ''; this.control = false; this.ready = false; this.busy = false;
    this.frameAvailable = false; this.frameEpoch = 0; this.locked = false; this.secureDesktop = false;
    this.active = true; this.visible = true; this.epoch = 0; this.message = ''; this.status = null; this.statusGen = 0;
    this.settings = { format: 'jpeg', quality: 82, maxSize: 1920, fps: 0 };
    this.hideCursor = false; this.monitors = []; this.monitor = ''; this.switching = false;
    this.latency = 0; this.serverStats = null; this.stopped = Promise.resolve();
  }
  get blocked() { return this.locked || this.secureDesktop; }
  get canInteract() { return Boolean(this.id && this.ready && this.frameAvailable && !this.blocked); }
  updateMessage() { this.message = this.blocked ? 'widgetLocked' : this.control ? 'widgetControlling' : 'widgetLive'; }
  statusMessage(s) {
    return !s.enabled ? 'widgetDisabled' : !s.supported ? (s.platform === 'linux' ? 'widgetUnsupported' : 'widgetWindows') : s.session === 'other' ? 'widgetOther' : '';
  }
  errorMessage(error) {
    return error.message === 'forbidden' ? 'widgetOwner' : error.message === 'desktop-busy' ? 'widgetOther'
      : error.message === 'session-replaced' ? 'err_session_replaced' : error.message === 'consent-required' ? 'consentRequired' : error.message === 'desktop-unsupported' ? 'widgetUnsupported' : 'widgetLost';
  }
  async load() {
    const gen = ++this.statusGen;
    try {
      const status = await this.request('status');
      if (gen !== this.statusGen) return;
      this.status = status; this.message = this.statusMessage(status);
    } catch (error) { if (gen === this.statusGen) this.message = this.errorMessage(error); }
    this.changed();
  }
  async connect() {
    if (this.busy || this.id || !this.active || !this.visible) return;
    const epoch = ++this.epoch;
    this.busy = true; ++this.statusGen; this.changed();
    try {
      const status = await this.request('status');
      if (epoch !== this.epoch) return;
      this.status = status;
      this.message = this.statusMessage(status);
      if (this.message) return;
      if (status.session === 'own' && !await this.confirm()) return;
      if (epoch !== this.epoch) return;
      const { id, desktop } = await this.request('start', { client: this.client, resume: false, ...(loadSetting(AWAKE_STORAGE_KEY, ['on', 'off'], 'on') === 'off' ? { keepAwake: false } : {}), ...(this.hideCursor ? { hideCursor: true } : {}) });
      if (epoch !== this.epoch) { await this.request('stop', { id }).catch(() => {}); return; }
      this.id = id; this.control = false;
      // The stream carries only later desktop changes: a service that starts on Winlogon stays blocked until Default is reported.
      this.secureDesktop = typeof desktop === 'string' && desktop !== 'Default';
      this.updateMessage();
      this.touch();
      this.openStream();
      if (status.platform === 'linux') void this.loadMonitors();
    } catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
    finally { if (epoch === this.epoch) { this.busy = false; this.changed(); } }
  }
  /** Opens the picture stream of the running session; an older socket of it is ignored from here on. */
  openStream() {
    const ws = this.openSocket(); this.ws = ws; ws.binaryType = 'arraybuffer';
    let frames = Promise.resolve();
    ws.onopen = () => { if (this.ws === ws) ws.send(JSON.stringify({ type: 'hello', id: this.id, settings: this.settings, window: 2 })); };
    ws.onmessage = ({ data }) => {
      if (this.ws !== ws) return;
      if (typeof data !== 'string') {
        const frameEpoch = this.frameEpoch;
        frames = frames.then(async () => {
          if (this.ws !== ws || data.byteLength <= 20 || new DataView(data).getUint8(0) !== 1) return;
          const current = () => this.ws === ws && this.frameEpoch === frameEpoch && !this.blocked;
          if (current()) {
            await this.paint(new Blob([new Uint8Array(data, 20)], { type: 'image/jpeg' }), current);
            if (current()) { this.frameAvailable = true; this.changed(); }
          }
          if (this.ws === ws) this.send({ type: 'ack' });
        }).catch(() => { if (this.ws === ws) this.stop('widgetLost'); });
        return;
      }
      let msg; try { msg = JSON.parse(data); } catch { return; }
      if (msg.type === 'ready') {
        this.ready = true;
        this.clearRepeater(this.ping);
        this.ping = this.setRepeater(() => this.send({ type: 'ping', t: Date.now() }), 2000);
      } else if (msg.type === 'pong') {
        if (Number.isFinite(msg.t)) { const rtt = Date.now() - msg.t; this.latency = this.latency ? this.latency * 0.7 + rtt * 0.3 : rtt; }
        this.serverStats = msg.server || null;
        return;
      } else if (msg.type === 'cursor') return;
      else if (msg.type === 'error') this.stop(this.errorMessage(new Error(msg.code)));
      else if (msg.type === 'state' && msg.state === 'closed') this.stop('widgetLost');
      else if (msg.type === 'state' || msg.type === 'desktop') {
        if (msg.type === 'state' && ['locked', 'live'].includes(msg.state)) this.locked = msg.state === 'locked';
        if (msg.type === 'desktop') this.secureDesktop = msg.name !== 'Default';
        this.dropFrame();
        this.updateMessage();
      }
      this.changed();
    };
    ws.onclose = () => { if (this.ws === ws) this.stop('widgetLost'); };
    ws.onerror = () => { if (this.ws === ws) this.stop('widgetLost'); };
  }
  /** The picture on screen no longer counts: input waits for the next drawn one. */
  dropFrame() { ++this.frameEpoch; this.frameAvailable = false; this.gate(); }
  async loadMonitors() {
    const id = this.id;
    try { const catalog = await this.request('displays', { id }); if (id === this.id) this.acceptMonitors(catalog); } catch { /* The picker stays hidden. */ }
  }
  acceptMonitors(catalog) {
    this.monitors = Array.isArray(catalog?.monitors) ? catalog.monitors : [];
    this.monitor = catalog?.monitor || ''; this.changed();
  }
  /** Reopens the stream, so a late picture of the old monitor can never accept a click. */
  async setMonitor(monitor) {
    if (!this.id || this.switching) return false;
    const epoch = this.epoch, old = this.ws;
    this.switching = true; this.ws = null; this.ready = false; this.clearRepeater(this.ping); old?.close();
    this.dropFrame(); this.touch(); this.changed();
    let done = false;
    try {
      const catalog = await this.request('monitor', { id: this.id, monitor });
      if (epoch === this.epoch) { this.acceptMonitors(catalog); done = true; }
    } catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
    finally {
      this.switching = false;
      if (done) this.openStream();
      this.changed();
    }
    return done;
  }
  setSettings(settings) { this.settings = { ...this.settings, ...settings }; if (this.ready) this.send({ type: 'settings', settings: this.settings }); }
  /** The computer reads the pointer mode when sharing starts; control stays off until the human asks again. */
  async restart() { this.stop(); await this.stopped; await this.connect(); }
  send(msg) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg)); }
  async enableControl() {
    if (!this.canInteract || this.control) return;
    const epoch = this.epoch;
    try {
      await this.request('control', { id: this.id, enabled: true });
      if (epoch === this.epoch) { this.gate(); this.control = true; this.updateMessage(); this.changed(); }
    } catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
  }
  async disableControl() {
    if (!this.control) return;
    const id = this.id, epoch = this.epoch;
    this.gate(); this.control = false; this.updateMessage(); this.changed();
    try { await this.request('control', { id, enabled: false }); }
    catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
  }
  /** Input of the human. Presses need a current picture; letting go is always allowed. */
  input(event) {
    if (!this.id || !this.control) return false;
    const release = event.type === 'release' || (event.type === 'pointer' && event.action === 'up') || (event.type === 'key' && event.down === false);
    if (!this.canInteract && !release) return false;
    this.touch(); this.send({ type: 'input', event }); return true;
  }
  touch() { this.clearTimer(this.idle); this.idle = this.setTimer(() => this.stop(), 120000); }
  visibility(visible) { this.visible = visible; if (!visible) this.stop(); }
  intersection(visible) {
    this.clearTimer(this.offscreen);
    if (!visible) this.offscreen = this.setTimer(() => this.stop(), 10000);
  }
  setActive(active) { this.active = active; if (!active) this.stop(); }
  stop(message) {
    ++this.epoch;
    const id = this.id, ws = this.ws;
    this.id = ''; this.ws = null; this.control = false; this.ready = false; this.busy = false;
    this.message = message ?? (id ? '' : this.message);
    this.frameAvailable = false; ++this.frameEpoch; this.locked = false; this.secureDesktop = false;
    this.monitors = []; this.monitor = ''; this.latency = 0; this.serverStats = null;
    this.clearTimer(this.idle); this.clearTimer(this.offscreen); this.clearRepeater(this.ping);
    ws?.close(); this.clear(); this.changed();
    if (id) this.stopped = this.request('stop', { id }).catch(() => {});
  }
  dispose() { this.active = false; this.stop(); }
}
