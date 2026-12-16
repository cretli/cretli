import { createDesktopClient } from '../../../devices/desktopClient.js';

/** Human-operated desktop session. Dependencies are injectable for deterministic lifecycle tests. */
export class DesktopWidgetSession {
  constructor({ request, openSocket, confirm, changed = () => {}, paint = async (_blob, _current) => {}, clear = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id), setRepeater = (fn, ms) => setInterval(fn, ms), clearRepeater = (id) => clearInterval(id), client = createDesktopClient() }) {
    this.request = request;
    this.openSocket = openSocket;
    this.confirm = confirm;
    this.changed = changed;
    this.paint = paint;
    this.clear = clear;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.setRepeater = setRepeater;
    this.clearRepeater = clearRepeater;
    this.client = client;
    this.id = ''; this.control = false; this.ready = false; this.busy = false;
    this.frameAvailable = false; this.frameEpoch = 0; this.locked = false; this.secureDesktop = false;
    this.active = true; this.visible = true; this.epoch = 0; this.message = ''; this.status = null; this.statusGen = 0;
  }
  get blocked() { return this.locked || this.secureDesktop; }
  get canInteract() { return Boolean(this.id && this.ready && this.frameAvailable && !this.blocked); }
  updateMessage() { this.message = this.blocked ? 'widgetLocked' : this.control ? 'widgetControlling' : 'widgetLive'; }
  statusMessage(s) {
    return !s.enabled ? 'widgetDisabled' : !s.supported ? 'widgetWindows' : s.session === 'other' ? 'widgetOther' : '';
  }
  errorMessage(error) {
    return error.message === 'forbidden' ? 'widgetOwner' : error.message === 'desktop-busy' ? 'widgetOther'
      : error.message === 'session-replaced' ? 'err_session_replaced' : 'widgetLost';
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
      const { id, desktop } = await this.request('start', { client: this.client, resume: false });
      if (epoch !== this.epoch) { await this.request('stop', { id }).catch(() => {}); return; }
      this.id = id; this.control = false;
      // The stream carries only later desktop changes: a service that starts on Winlogon stays blocked until Default is reported.
      this.secureDesktop = typeof desktop === 'string' && desktop !== 'Default';
      this.updateMessage();
      this.touch();
      const ws = this.openSocket(); this.ws = ws; ws.binaryType = 'arraybuffer';
      let frames = Promise.resolve();
      ws.onopen = () => { if (this.ws === ws) ws.send(JSON.stringify({ type: 'hello', id, settings: { format: 'jpeg', quality: 82, maxSize: 1920, fps: 0 }, window: 2 })); };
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
        } else if (msg.type === 'error') this.stop(this.errorMessage(new Error(msg.code)));
        else if (msg.type === 'state' && msg.state === 'closed') this.stop('widgetLost');
        else if (msg.type === 'state' || msg.type === 'desktop') {
          if (msg.type === 'state' && ['locked', 'live'].includes(msg.state)) this.locked = msg.state === 'locked';
          if (msg.type === 'desktop') this.secureDesktop = msg.name !== 'Default';
          ++this.frameEpoch; this.frameAvailable = false;
          this.updateMessage();
        }
        this.changed();
      };
      ws.onclose = () => { if (this.ws === ws) this.stop('widgetLost'); };
      ws.onerror = () => { if (this.ws === ws) this.stop('widgetLost'); };
    } catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
    finally { if (epoch === this.epoch) { this.busy = false; this.changed(); } }
  }
  send(msg) { if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(msg)); }
  async enableControl() {
    if (!this.canInteract || this.control) return;
    const epoch = this.epoch;
    try {
      await this.request('control', { id: this.id, enabled: true });
      if (epoch === this.epoch) { this.control = true; this.updateMessage(); this.changed(); }
    } catch (error) { if (epoch === this.epoch) this.stop(this.errorMessage(error)); }
  }
  /** Token of the interaction gate a gesture starts in; a tap from an older gate is dropped. */
  beginGesture() { return { epoch: this.frameEpoch, control: this.control }; }
  tap(point, gesture) {
    if (gesture && (gesture.epoch !== this.frameEpoch || !gesture.control)) return;
    if (!this.control || !this.canInteract) return;
    this.touch();
    for (const action of ['down', 'up']) this.send({ type: 'input', event: { type: 'pointer', action, button: 0, ...point } });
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
    this.clearTimer(this.idle); this.clearTimer(this.offscreen); this.clearRepeater(this.ping);
    ws?.close(); this.clear(); this.changed();
    if (id) void this.request('stop', { id }).catch(() => {});
  }
  dispose() { this.active = false; this.stop(); }
}
