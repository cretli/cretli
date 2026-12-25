import { AndroidLiveActions } from './androidLiveActions.js';
import { DesktopGestures } from './desktopGestures.js';

const FPS_OPTIONS = Object.freeze([2, 4, 8, 12, 15, 24, 30]);

/** Owns emulator discovery and one abortable Android live-view lease. */
export class AndroidLiveState {
  constructor({ request, changed = () => {}, urls = URL, now = () => performance.now() }) {
    this.request = request; this.changed = changed; this.urls = urls; this.now = now;
    this.workspace = ''; this.avds = []; this.running = []; this.emulator = null;
    this.bounds = null; this.selectedAvd = ''; this.rotation = 0;
    this.emulatorBusy = false; this.emulatorError = ''; this.emulatorLoaded = false; this.pollingVisible = true; this.pollingBusy = false;
    this.serial = ''; this.session = ''; this.connected = false; this.control = false;
    this.connecting = false; this.controlRequest = 0;
    // `observe` = read-only frames next to a test run's lease; control stays hidden and refused.
    this.mode = 'control';
    this.quality = 'medium'; this.fps = 4; this.error = ''; this.image = '';
    this.width = 0; this.height = 0; this.rtt = 0; this.frames = 0; this.fpsActual = 0;
    this.loop = 0; this.sequence = 0; this.controller = null; this.inputStarted = 0; this.inputOrigin = null; this.aspect = 0;
    this.reconnectAttempt = 0;
    this.actions = new AndroidLiveActions(); this.actionTimer = 0; this.eventsTimer = 0;
    this.gestures = new DesktopGestures({ send: event => this.gesture(event), longPress: point => this.sendInput({ type: 'hold', ...point, ms: 650 }), changed, bounds: () => this.bounds?.() || { left: 0, top: 0, width: 1, height: 1 } });
  }
  changedNow() { this.changed(); }
  wait(delay) {
    return new Promise(resolve => {
      this.retryResolve = resolve;
      this.loop = setTimeout(() => { this.retryResolve = null; resolve(undefined); }, delay);
    });
  }
  url(path, workspace = this.workspace) { return `/api/devices/android/${path}?workspaceFolder=${encodeURIComponent(workspace)}`; }
  /** @param {string} path @param {any} [body] @param {{signal?: AbortSignal}} [options] */
  async call(path, body, { signal } = {}) {
    const response = await this.request(this.url(path), body === undefined ? { method: 'GET', cache: 'no-store', signal } : {
      method: 'POST', cache: 'no-store', signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok && response.status !== 204) { const data = await response.json().catch(() => ({})); throw new Error(data.error || `HTTP ${response.status}`); }
    return response;
  }
  async setWorkspace(workspace) {
    if (this.workspace === workspace) return;
    this.stopLive(); this.workspace = workspace; this.running = []; this.avds = []; this.serial = ''; this.emulatorLoaded = false;
    if (workspace) await this.refreshEmulator();
    this.changedNow();
  }
  async refreshEmulator() {
    if (!this.workspace || this.emulatorBusy) return;
    this.emulatorBusy = true; this.emulatorError = ''; this.changedNow();
    try { const data = await (await this.call('emulator/status')).json(); this.emulator = data; this.avds = data.avds || []; this.running = data.running || []; this.emulatorLoaded = true;
    } catch (error) { this.emulatorError = error.message; }
    finally { this.emulatorBusy = false; this.changedNow(); }
  }
  async loadEmulatorStatus() {
    const data = await (await this.call('emulator/status')).json();
    this.emulator = data; this.avds = data.avds || []; this.running = data.running || []; this.emulatorLoaded = true;
    this.changedNow();
  }
  async pollEmulator() {
    if (!this.workspace || !this.pollingVisible || this.emulatorBusy || this.pollingBusy) return;
    this.pollingBusy = true;
    try {
      const data = await (await this.call('emulator/status')).json();
      this.emulator = data; this.avds = data.avds || []; this.running = data.running || []; this.emulatorLoaded = true;
      this.changedNow();
    } catch { /* Background refresh preserves user-visible action errors. */ }
    finally { this.pollingBusy = false; }
  }
  setPollingVisible(visible) {
    this.pollingVisible = Boolean(visible);
    if (this.pollingVisible) void this.pollEmulator();
  }
  async startEmulator(avd) {
    this.emulatorBusy = true; this.emulatorError = ''; this.changedNow();
    try { await this.call('emulator/start', { avd }); await this.loadEmulatorStatus(); }
    catch (error) { this.emulatorError = error.message; }
    finally { this.emulatorBusy = false; this.changedNow(); }
  }
  async stopEmulator(serial) {
    this.emulatorBusy = true; this.emulatorError = ''; this.changedNow();
    try { if (serial === this.serial) this.stopLive(); await this.call('emulator/stop', { serial }); if (this.serial === serial) this.serial = ''; await this.loadEmulatorStatus(); }
    catch (error) { this.emulatorError = error.message; }
    finally { this.emulatorBusy = false; this.changedNow(); }
  }
  async rotateEmulator() {
    if (!this.serial.startsWith('emulator-')) return;
    try { await this.call('emulator/rotate', { serial: this.serial }); }
    catch (error) { this.error = error.message; }
    this.changedNow();
  }
  select(serial) { if (serial === this.serial) return; this.stopLive(); this.mode = 'observe'; this.serial = serial; this.error = ''; this.changedNow(); }
  /** Opens the live view of `serial` as an observer (frames only, no lease). */
  async observe(serial) {
    const intent = this.sequence + 1;
    await this.stopLive();
    if (this.sequence !== intent) return;
    this.serial = serial; this.mode = 'observe'; this.error = ''; this.changedNow();
    await this.connect();
  }
  /** Human takeover is explicit; a foreign owner must finish and release first. */
  async requestControl() {
    const intent = this.sequence + 1;
    await this.stopLive();
    if (this.sequence !== intent) return;
    this.mode = 'control';
    await this.connect(false);
    if (this.connected) {
      const sequence = this.sequence;
      await this.toggleControl();
      if (sequence === this.sequence && !this.control) { await this.stopLive(); this.mode = 'observe'; this.changedNow(); }
    }
  }
  /** Ends the live view without retaining an intent to control. */
  disconnect() { void this.stopLive(); this.mode = 'observe'; this.changedNow(); }
  async setQuality(quality) {
    this.quality = quality;
    if (this.connected) {
      const intent = this.sequence + 1;
      await this.stopLive();
      if (this.sequence !== intent) return;
      this.mode = 'observe'; await this.connect();
    }
    this.changedNow();
  }
  async connect(retry = true) {
    if (!this.serial || this.connected) return;
    const workspace = this.workspace;
    const seq = ++this.sequence; this.connecting = true; this.error = ''; this.controller = new AbortController(); this.changedNow();
    try {
      const data = await (await this.call('live/start', { serial: this.serial, quality: this.quality, ...(this.mode === 'observe' ? { mode: 'observe' } : {}) }, { signal: this.controller.signal })).json();
      if (seq !== this.sequence) { await this.stopSession(data.id, workspace); return; }
      this.session = data.id; this.connected = true; this.connecting = false; this.control = false; this.gestures.enabled = false; this.frames = 0; this.reconnectAttempt = 0; this.fpsWindow = this.now();
      void this.frame(seq); void this.events(seq);
    } catch (error) {
      if (seq === this.sequence && !this.controller?.signal.aborted) {
        this.error = error.message; this.changedNow();
        if (!retry || ['device-busy', 'session-expired', 'device-not-in-pool', 'emulator-assignment-uncertain', 'forbidden'].includes(error.message)) { this.connecting = false; this.changedNow(); return; }
        const delay = Math.min(15000, 1000 * (2 ** Math.min(this.reconnectAttempt++, 4)));
        await this.wait(delay);
        if (seq === this.sequence && this.workspace && this.serial && !this.controller?.signal.aborted) void this.connect();
      }
    }
    this.changedNow();
  }
  /** Follows what the agent, a test or a human does; the picture works the same when this is unavailable. */
  async events(seq) {
    const session = this.session, signal = this.controller?.signal;
    const current = () => seq === this.sequence && session === this.session && !signal?.aborted;
    const pause = delay => new Promise(resolve => { this.eventsTimer = setTimeout(resolve, delay); });
    let after = 0;
    while (current()) {
      const started = this.now();
      try {
        const { events } = await (await this.call('live/events', { id: session, after }, { signal })).json();
        if (!current() || !Array.isArray(events)) return;
        if (events.length) { after = events.at(-1).seq; this.actions.apply(events, this.now()); this.showActions(); }
        else if (this.now() - started < 250) await pause(250);
      } catch (error) {
        if (!current() || ['session-expired', 'device-not-in-pool', 'forbidden', 'HTTP 404'].includes(error.message)) return;
        await pause(1000);
      }
    }
  }
  /** Redraws now and once more when a marker or the glow is due to disappear. */
  showActions() {
    clearTimeout(this.actionTimer);
    const now = this.now(), { next } = this.actions.view(now);
    if (Number.isFinite(next)) this.actionTimer = setTimeout(() => this.showActions(), Math.max(16, next - now + 5));
    this.changedNow();
  }
  async frame(seq) {
    while (seq === this.sequence && this.connected && !this.controller?.signal.aborted) {
      const started = this.now();
      try {
        const response = await this.call('live/frame', { id: this.session }, { signal: this.controller.signal });
        if (seq !== this.sequence) return;
        this.rtt = Math.round(this.now() - started);
        this.width = Number(response.headers.get('X-Android-Width')) || this.width;
        this.height = Number(response.headers.get('X-Android-Height')) || this.height;
        if (this.width && this.height) this.aspect = this.width / this.height;
        if (response.status !== 204) {
          const old = this.image; this.image = this.urls.createObjectURL(await response.blob()); if (old) this.urls.revokeObjectURL(old);
          this.frames++;
          const elapsed = this.now() - this.fpsWindow;
          if (elapsed >= 1000) { this.fpsActual = Math.round(this.frames * 1000 / elapsed); this.frames = 0; this.fpsWindow = this.now(); }
        }
        this.changedNow();
        await new Promise(resolve => { this.loop = setTimeout(resolve, Math.max(0, 1000 / this.fps - (this.now() - started))); });
      } catch (error) {
        if (seq !== this.sequence) return;
        if (error instanceof DOMException && error.code === DOMException.ABORT_ERR) return;
        this.error = error.message;
        const oldSession = this.session;
        this.session = ''; this.connected = false; this.connecting = true; this.control = false; this.gestures.enabled = false;
        clearTimeout(this.eventsTimer); clearTimeout(this.actionTimer); this.actions.clear();
        if (this.image) this.urls.revokeObjectURL(this.image); this.image = '';
        this.mode = 'observe';
        if (oldSession) await this.stopSession(oldSession, this.workspace);
        if (seq !== this.sequence) return;
        this.changedNow();
        if (['session-expired', 'device-not-in-pool', 'forbidden'].includes(error.message)) { this.connecting = false; this.changedNow(); return; }
        const delay = Math.min(15000, 1000 * (2 ** Math.min(this.reconnectAttempt++, 4)));
        await this.wait(delay);
        // Reconnection only observes; control always needs a new human request.
        if (seq === this.sequence && this.workspace && this.serial) void this.connect();
        return;
      }
    }
  }
  async toggleControl() {
    if (!this.connected || this.busy || this.mode === 'observe') return;
    const request = ++this.controlRequest, seq = this.sequence, session = this.session;
    const isCurrent = () => request === this.controlRequest && seq === this.sequence && this.connected && session === this.session;
    this.busy = true; const enabled = !this.control;
    try {
      await this.call('live/control', { id: session, enabled });
      if (!isCurrent()) return;
      this.control = enabled; this.gestures.enabled = enabled; if (!enabled) this.gestures.cancel();
    } catch (error) {
      if (isCurrent()) this.error = error.message;
    } finally {
      if (request === this.controlRequest) { this.busy = false; this.changedNow(); }
    }
  }
  gesture(event) {
    if (event.type === 'release') { this.inputOrigin = null; return; }
    if (event.type !== 'pointer' || !this.control) return;
    if (event.action === 'down') { this.inputOrigin = { x: event.x, y: event.y, at: this.now() }; return; }
    if (event.action === 'move') return;
    if (event.action === 'up' && this.inputOrigin) {
      const origin = this.inputOrigin; this.inputOrigin = null;
      if (this.now() - origin.at >= 550 && Math.hypot(event.x - origin.x, event.y - origin.y) < 0.015) this.sendInput({ type: 'hold', x: event.x, y: event.y, ms: Math.min(1200, Math.round(this.now() - origin.at)) });
      else if (Math.hypot(event.x - origin.x, event.y - origin.y) < 0.015) this.sendInput({ type: 'tap', x: event.x, y: event.y });
      else this.sendInput({ type: 'swipe', x1: origin.x, y1: origin.y, x2: event.x, y2: event.y, durationMs: Math.max(80, Math.min(1200, Math.round(this.now() - origin.at))) });
    }
    if (event.action === 'wheel') {
      const point = this.gestures.position; const dy = event.delta > 0 ? 0.22 : -0.22;
      this.sendInput({ type: 'swipe', x1: point.x, y1: Math.max(0, Math.min(1, point.y - dy)), x2: point.x, y2: Math.max(0, Math.min(1, point.y + dy)), durationMs: 250 });
    }
  }
  async sendInput(event) {
    if (!this.control || !this.session) return;
    const sequence = this.sequence;
    try { await this.call('live/input', { id: this.session, event }); }
    catch (error) {
      if (sequence !== this.sequence) return;
      if (['session-expired', 'device-not-active', 'lease-lost', 'forbidden'].includes(error.message)) { await this.stopLive(); this.mode = 'observe'; }
      this.error = error.message; this.changedNow();
    }
  }
  sendText(text) { if (!/^[\x20-\x7e]+$/.test(text)) { this.error = 'text-unsupported'; this.changedNow(); return; } if (text) void this.sendInput({ type: 'text', text }); }
  async stopSession(id, workspace) {
    const url = this.url('live/stop', workspace);
    await this.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  async stopLive() {
    const id = this.session; this.sequence++; clearTimeout(this.loop); this.retryResolve?.(undefined); this.retryResolve = null; this.controller?.abort(); this.controller = null;
    clearTimeout(this.eventsTimer); clearTimeout(this.actionTimer); this.actions.clear();
    this.controlRequest++; this.busy = false; this.connecting = false;
    this.session = ''; this.connected = false; this.control = false; this.gestures.enabled = false; this.gestures.cancel();
    if (this.image) this.urls.revokeObjectURL(this.image); this.image = '';
    if (id) await this.stopSession(id, this.workspace);
    this.changedNow();
  }
  dispose() { this.stopLive(); clearInterval(this.emulatorTimer); }
  startPolling() { clearInterval(this.emulatorTimer); this.emulatorTimer = setInterval(() => void this.pollEmulator(), 2500); }
  get fpsOptions() { return FPS_OPTIONS; }
}
