import { expectUnlockCard, forgetUnlockCard } from '../chat/widgets/consent/consentWidgetModel.js';
import { createDesktopClient } from './desktopClient.js';
import { DesktopViewHost } from './desktopViewHost.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { chatRuntime } from '../chat/state/chatRuntimeState.js';
import '../../components/ui/index.js';
import './devices-panel.scss';
import './desktop-panel.scss';
import './desktopAgentBanner.js';
import { DESKTOP_TAKEOVER_EVENT, consumeDesktopTakeover } from './desktopTakeover.js';
import { AWAKE_STORAGE_KEY, QUALITY_PRESETS, BACKGROUND_OPTIONS, BACKGROUND_STORAGE_KEY, POINTER_STORAGE_KEY, MONITOR_STORAGE_KEY, MAX_RECONNECTS, STREAM_WINDOW, STREAM_HEADER_BYTES, FORMAT_STORAGE_KEY, FORMATS, STREAM_FIRST_FRAME_MS, STREAM_PING_MS, LOCKED_RETRY_MS, RECONNECTABLE, canvasOptions, loadSetting, saveSetting, sleep } from './desktopPanelConstants.js';
import { desktopErrorText, renderDesktopPanel } from './desktopPanelView.js';
import { cancelVideoPaint, closeDecoder, configureDecoder, decodeChunk } from './desktopPanelVideo.js';
import { loadDisplays, setMonitor } from './desktopPanelSetup.js';

class CrDesktopPanel extends DesktopViewHost {
  static properties = {
    session: { state: true },
    status: { state: true },
    control: { state: true },
    busy: { state: true },
    format: { state: true },
    videoActive: { state: true },
    backgroundMinutes: { state: true },
    connState: { state: true },
    secureDesktop: { state: true },
    secureActive: { state: true },
    secureBusy: { state: true },
    secureProgress: { state: true },
    displays: { state: true },
    displayTarget: { state: true },
    displayDevice: { state: true },
    displayMode: { state: true },
    displayBusy: { state: true },
    restoreFailed: { state: true },
    monitors: { state: true },
    monitor: { state: true },
    unlock: { state: true },
    unlockBusy: { state: true },
  };

  constructor() {
    super();
    this.client = createDesktopClient();
    this.session = '';
    this.status = null;
    this.control = false;
    this.busy = false;
    this.format = loadSetting(FORMAT_STORAGE_KEY, FORMATS, 'jpeg');
    this.videoActive = false;
    this.videoFallback = false;
    /** @type {any} */
    this.decoder = null;
    // H.264 pipeline state, driven by desktopPanelVideo.js.
    this.configuring = false;
    /** @type {ArrayBuffer[]} */
    this.heldChunks = [];
    this.needKey = false;
    this.videoEncoder = '';
    this.decodeQueue = 0;
    /** @type {any} */
    this.pendingVideoFrame = null;
    this.skippedPaints = 0;
    this.paintHandle = 0;
    this.secureBusy = false;
    /** @type {string[]} */
    this.secureProgress = [];
    this.backgroundMinutes = loadSetting(BACKGROUND_STORAGE_KEY, BACKGROUND_OPTIONS, 5);
    this.connState = '';
    /** @type {{ widgetId: string, chatId: string } | null} Cretli Admin card that unlocks the screen. */
    this.unlock = null;
    this.unlockBusy = false;
    this.displays = [];
    this.displayTarget = 'primary';
    this.displayDevice = '';
    this.displayMode = '';
    this.displayBusy = false;
    this.restoreFailed = false;
    /** @type {{ id: string }[]} */
    this.monitors = [];
    this.monitor = '';
    this.wantedMonitor = (() => { try { return localStorage.getItem(MONITOR_STORAGE_KEY) || ''; } catch { return ''; } })();
    // True until the running stream has drawn a picture: until then the canvas may show another monitor.
    this.awaitingPicture = true;
    this.paused = false;
    this.reconnectAttempts = 0;
    this.lastBytes = 0;
    this.queue = Promise.resolve();
    this.pending = 0;
    this.epoch = 0;
    this.onHidden = () => {
      if (document.hidden || !this.panelActive()) void this.enterBackground();
      else void this.leaveBackground();
    };
    this.onPageHide = () => { void this.stop(); };
    // "Take over" announced that the agent's lock is off: open the owner's regular session at once.
    this.onTakeover = () => {
      if (!consumeDesktopTakeover() || this.session || this.busy) return;
      void this.start();
    };
  }

  get sessionId() { return this.session; }

  panelActive() { return this.closest('.panel')?.classList.contains('active') ?? true; }

  async request(action, payload) {
    let response;
    try {
      response = await cretliApiFetch(`/api/desktop/${action}`, payload === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive: action === 'stop' || (action === 'keepalive' && payload?.background === true),
      });
    } catch {
      throw new Error('network');
    }
    if (!response.ok) {
      let code = 'desktop-failed';
      try { code = (await response.json()).error || code; } catch { code = response.status >= 500 ? 'network' : code; }
      throw new Error(code);
    }
    if (action !== 'frame') return response.json();
    const cursor = { x: Number(response.headers.get('X-Desktop-Cursor-X') ?? NaN), y: Number(response.headers.get('X-Desktop-Cursor-Y') ?? NaN) };
    return { blob: response.status === 204 ? null : await response.blob(), ...cursor };
  }

  /** Linux: asks for an owner-signed Cretli Admin unlock; the picture resumes by itself after the signature. */
  async requestUnlock() {
    if (this.unlockBusy) return;
    const chatId = chatRuntime.activeChatId || '';
    if (!chatId) { this.error = 'unlock-chat-required'; return; }
    this.unlockBusy = true;
    this.error = '';
    expectUnlockCard(chatId);
    try {
      const [result] = await Promise.all([
        this.request('unlock', { chatId }),
        import('../chat/widgets/cr-chat-widget.js'),
      ]);
      this.unlock = result?.widgetId ? { widgetId: result.widgetId, chatId } : null;
      if (!this.unlock) this.notice = t('desktop.ownerUnlockInChat');
    } catch (err) {
      forgetUnlockCard(chatId);
      this.error = err.message;
    } finally {
      this.unlockBusy = false;
    }
  }

  willUpdate(changed) {
    super.willUpdate?.(changed);
    // The card is only useful while the screen is locked.
    if (changed.has('connState') && this.unlock && this.connState !== 'locked') this.unlock = null;
  }

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('visibilitychange', this.onHidden);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener(DESKTOP_TAKEOVER_EVENT, this.onTakeover);
    this.observer = new MutationObserver(this.onHidden);
    const panel = this.closest('.panel');
    if (panel) this.observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    this.request('status').then((value) => { this.status = value; }).catch((err) => { this.error = err.message; }).finally(() => {
      // Opened by a takeover from a chat: the panel did not exist yet when the event fired.
      if (consumeDesktopTakeover() && !this.session && !this.busy) void this.start();
    });
    this.statsTimer = setInterval(() => { if (this.session && !this.paused) this.refreshStats(); }, 1000);
  }

  disconnectedCallback() {
    clearInterval(this.statsTimer);
    void this.stop();
    this.observer?.disconnect();
    document.removeEventListener('visibilitychange', this.onHidden);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener(DESKTOP_TAKEOVER_EVENT, this.onTakeover);
    super.disconnectedCallback();
  }

  /** Ordered channel for input and settings; frames use their own loop so they never block typing. */
  enqueue(action, payload) {
    const epoch = this.epoch;
    this.pending++;
    const result = this.queue.then(() => {
      if (epoch !== this.epoch) throw new Error('session-expired');
      return this.request(action, payload);
    });
    this.queue = result.catch(() => {}).finally(() => { if (epoch === this.epoch) this.pending--; });
    return result;
  }

  async start({ restoreControl = false, resume = false } = {}) {
    this.busy = true;
    this.error = '';
    this.notice = '';
    if (!this.reconnectAttempts) this.connState = 'connecting';
    const epoch = ++this.epoch;
    try {
      // Fresh capabilities: the server probes ffmpeg in the background after the first status call.
      this.status = await this.request('status').catch(() => this.status);
      const { id, secure } = await this.request('start', { client: this.client, resume, ...(loadSetting(AWAKE_STORAGE_KEY, ['on', 'off'], 'on') === 'off' ? { keepAwake: false } : {}), ...(this.hideCursor ? { hideCursor: true } : {}) });
      if (epoch !== this.epoch || !this.isConnected) { await this.request('stop', { id }).catch(() => {}); return; }
      this.session = id;
      this.secureActive = secure === true;
      this.secureDesktop = false;
      this.paused = false;
      await loadDisplays(this, epoch);
      if (restoreControl && epoch === this.epoch) {
        await this.enqueue('control', { id, enabled: true });
        if (epoch === this.epoch) { this.control = true; this.gestures.enabled = true; }
      }
      if (epoch !== this.epoch) return;
      if (document.hidden || !this.panelActive()) { void this.enterBackground(); return; }
      this.openStream(epoch);
    } catch (err) {
      if (epoch !== this.epoch) return;
      if (this.reconnectAttempts && RECONNECTABLE.has(err.message)) void this.reconnect(err.message, restoreControl);
      else { this.error = err.message; this.connState = ''; this.reconnectAttempts = 0; }
    } finally {
      this.busy = false;
    }
  }

  /** Replace a broken session with a fresh helper, keeping the last image and control state. */
  async reconnect(code, restoreControl = this.control) {
    const attempt = ++this.reconnectAttempts;
    const old = this.session;
    this.gestures.enabled = false;
    this.gestures.cancel();
    this.modifiers.clear();
    this.physicalKeys.clear();
    const epoch = ++this.epoch;
    clearTimeout(this.timer);
    this.timer = null;
    this.closeStream();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.session = '';
    this.control = false;
    if (old) this.request('stop', { id: old }).catch(() => {});
    if (attempt > MAX_RECONNECTS) {
      this.error = code;
      this.reconnectAttempts = 0;
      this.connState = '';
      this.dropImage();
      return;
    }
    this.connState = 'reconnecting';
    await sleep(Math.min(8000, 600 * 2 ** (attempt - 1)));
    if (epoch !== this.epoch || !this.isConnected) return;
    await this.start({ restoreControl, resume: true });
  }

  /** Hidden page or another app tab: hold the session on the server instead of dropping it. */
  async enterBackground() {
    if (!this.session || this.paused) return;
    if (!this.backgroundMinutes) { void this.stop(); return; }
    this.paused = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.closeStream();
    this.keyboard = false;
    this.onBlur();
    this.connState = 'background';
    try {
      await this.enqueue('keepalive', { id: this.session, background: true, minutes: this.backgroundMinutes });
    } catch { /* The session is checked again when the page returns. */ }
  }

  async leaveBackground() {
    if (!this.paused) return;
    this.paused = false;
    if (!this.session) return;
    const epoch = this.epoch;
    this.connState = 'connecting';
    try {
      await this.enqueue('keepalive', { id: this.session });
    } catch (err) {
      if (epoch !== this.epoch) return;
      this.reconnectAttempts = 0;
      if (RECONNECTABLE.has(err.message)) void this.reconnect(err.message);
      else { this.error = err.message; void this.stop(); }
      return;
    }
    if (epoch === this.epoch) this.openStream(epoch);
  }

  /* ---------- Push stream over WebSocket (falls back to polling when unavailable) ---------- */

  /** H.264 needs WebCodecs in the browser and a working ffmpeg on the PC; otherwise JPEG. */
  effectiveFormat() {
    const decoderReady = typeof window !== 'undefined' && typeof /** @type {any} */ (window).VideoDecoder === 'function';
    return this.format === 'h264' && !this.videoFallback && decoderReady && this.status?.video?.available !== false ? 'h264' : 'jpeg';
  }

  streamSettings() {
    return { fps: this.fps === 'auto' ? 0 : this.fps, ...QUALITY_PRESETS[this.quality], format: this.effectiveFormat() };
  }

  /** Switch the running stream to JPEG after any H.264 failure, and say why. */
  fallbackToJpeg(code) {
    if (this.videoFallback) return;
    this.videoFallback = true;
    closeDecoder(this);
    this.videoActive = false;
    this.notice = t('desktop.videoFallback', { reason: desktopErrorText(code) });
    if (!this.streamSend({ type: 'settings', settings: this.streamSettings() }) && this.session) this.openStream(this.epoch);
  }

  setCursor(x, y) {
    if (!(x >= 0 && y >= 0) || this.gestures.points.size || this.gestures.drag || Date.now() - (this.lastInput || 0) <= 500) return;
    const cursor = this.gestures.cursor;
    if (cursor.x === x && cursor.y === y) return;
    this.gestures.cursor = { x, y };
    // Move the overlay directly: a full panel render several times a second costs phone frames.
    const dot = /** @type {HTMLElement | null} */ (this.querySelector('.desktop-cursor'));
    if (dot) { dot.style.left = `${x * 100}%`; dot.style.top = `${y * 100}%`; }
  }

  openStream(epoch) {
    this.closeStream();
    // Older servers do not route /ws-desktop; only stream when the server advertises it.
    if (typeof WebSocket === 'undefined' || this.pollOnly || this.status?.stream !== true) { void this.frame(epoch); return; }
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${location.host}/ws-desktop`);
    ws.binaryType = 'arraybuffer';
    this.stream = ws;
    this.streamReady = false;
    this.frameChain = Promise.resolve();
    let gotFrame = false;
    const fallback = setTimeout(() => {
      // No frame at all: proxies or old servers may block the socket; polling still works.
      if (!gotFrame && this.stream === ws) { this.pollOnly = true; this.closeStream(); if (epoch === this.epoch) void this.frame(epoch); }
    }, STREAM_FIRST_FRAME_MS);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'hello', id: this.session, settings: this.streamSettings(), window: STREAM_WINDOW }));
    };
    ws.onmessage = (event) => {
      if (this.stream !== ws || epoch !== this.epoch) return;
      if (typeof event.data !== 'string') {
        gotFrame = true;
        clearTimeout(fallback);
        const buffer = /** @type {ArrayBuffer} */ (event.data);
        if (buffer.byteLength <= STREAM_HEADER_BYTES) return;
        this.noteArrival();
        // Video goes straight to the decoder; only JPEG decoding is chained (it is async).
        if (new DataView(buffer).getUint8(0) === 2) { decodeChunk(this, buffer, ws); return; }
        this.frameChain = this.frameChain.then(() => this.onStreamFrame(buffer, ws, epoch)).catch(() => {});
        return;
      }
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.type === 'ready') {
        this.streamReady = true;
        this.pingTimer = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping', t: performance.now() })); }, STREAM_PING_MS);
      } else if (msg.type === 'pong' && Number.isFinite(msg.t)) {
        const rtt = performance.now() - msg.t;
        this.latency = this.latency ? this.latency * 0.7 + rtt * 0.3 : rtt;
        this.serverStats = msg.server || null;
      } else if (msg.type === 'state') {
        if (msg.state === 'locked') this.connState = 'locked';
        else if (msg.state === 'live') this.connState = 'live';
        else if (msg.state === 'video-failed') this.fallbackToJpeg('video-failed');
      } else if (msg.type === 'video') {
        // Synchronous start: chunks that follow are held until the decoder is configured.
        void configureDecoder(this, msg, ws, epoch);
      } else if (msg.type === 'cursor') {
        this.setCursor(Number(msg.x), Number(msg.y));
      } else if (msg.type === 'desktop') {
        // UAC prompt or lock screen, shown through the SYSTEM service.
        this.secureDesktop = msg.name !== 'Default';
      } else if (msg.type === 'error' && String(msg.code).startsWith('video-')) {
        // H.264 could not start (no ffmpeg, virtual monitor…): reopen the stream as JPEG.
        gotFrame = true;
        clearTimeout(fallback);
        this.fallbackToJpeg(msg.code);
      } else if (msg.type === 'error') {
        this.handleInputError(msg.code);
      }
    };
    ws.onclose = (event) => {
      clearTimeout(fallback);
      if (this.stream !== ws) return;
      this.closeStream();
      if (epoch !== this.epoch || this.paused || !this.session) return;
      if (!gotFrame && event.code !== 4410) { this.pollOnly = true; void this.frame(epoch); return; }
      void this.reconnect(event.code === 4410 ? 'session-expired' : 'network');
    };
  }

  closeStream() {
    closeDecoder(this);
    cancelVideoPaint(this);
    clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.awaitingPicture = true;
    const ws = this.stream;
    this.stream = null;
    this.streamReady = false;
    if (ws && ws.readyState <= 1) { try { ws.close(1000); } catch { /* Already closing. */ } }
  }

  streamSend(message) {
    if (!this.stream || this.stream.readyState !== 1 || !this.streamReady) return false;
    this.stream.send(JSON.stringify(message));
    return true;
  }

  /** JPEG frame (ArrayBuffer with the 20-byte header). */
  async onStreamFrame(buffer, ws, epoch) {
    if (this.stream !== ws || epoch !== this.epoch) return;
    const view = new DataView(buffer);
    if (this.videoActive) { closeDecoder(this); this.videoActive = false; }
    this.setCursor(view.getFloat32(8, true), view.getFloat32(12, true));
    if (this.connState !== 'live') this.connState = 'live';
    this.reconnectAttempts = 0;
    const jpeg = new Blob([new Uint8Array(buffer, STREAM_HEADER_BYTES)], { type: 'image/jpeg' });
    await this.showFrame(jpeg, epoch);
    // Return the credit only after the frame is on screen, so a slow phone throttles the PC.
    if (this.stream === ws && ws.readyState === 1) ws.send('{"type":"ack"}');
    if (epoch === this.epoch) this.recordStats(this.latency, jpeg.size);
  }

  /** One opaque 2D context per canvas element. */
  context(canvas) {
    if (!canvas) return null;
    if (this.ctxCanvas !== canvas) {
      this.ctxCanvas = canvas;
      this.ctx = canvas.getContext('2d', canvasOptions());
    }
    return this.ctx;
  }

  displayOptions() { return this.displays.filter((display) => (this.displayTarget === 'virtual' ? display.virtualDisplay : display.primary)); }
  selectedDisplay() { return this.displayOptions().find((display) => display.id === this.displayDevice); }

  dropImage() {
    this.hasPicture = false;
    cancelVideoPaint(this);
    this.videoActive = false;
    this.videoFallback = false;
    this.stats = null;
    this.frameTimes = [];
  }

  async stop() {
    this.gestures.enabled = false;
    this.gestures.cancel();
    this.modifiers.clear();
    this.physicalKeys.clear();
    this.keyboard = false;
    this.toolsOpen = false;
    clearTimeout(this.moveTimer);
    this.nextMove = null;
    ++this.epoch;
    clearTimeout(this.timer);
    this.timer = null;
    this.closeStream();
    this.queue = Promise.resolve();
    this.pending = 0;
    this.paused = false;
    this.reconnectAttempts = 0;
    this.connState = '';
    const id = this.session;
    this.session = '';
    this.control = false;
    this.dropImage();
    if (id) { try { await this.request('stop', { id }); } catch { /* The server lease also closes abandoned sessions. */ } }
  }

  setFormat(value) {
    if (!FORMATS.includes(value)) return;
    this.format = value;
    this.videoFallback = false;
    saveSetting(FORMAT_STORAGE_KEY, value);
    this.restartFrames();
  }

  /** The computer picks the pointer mode when sharing starts, so a running session is restarted. */
  async toggleCursor() {
    if (this.busy) return;
    this.hideCursor = !this.hideCursor;
    saveSetting(POINTER_STORAGE_KEY, this.hideCursor ? 'hidden' : 'shown');
    if (!this.session) return;
    const restoreControl = this.control;
    this.busy = true;
    await this.stop();
    if (this.isConnected) await this.start({ restoreControl });
    else this.busy = false;
  }

  /** @param {string} monitor */
  setMonitor(monitor) { return setMonitor(this, monitor); }

  setBackground(value) {
    const next = Number(value);
    if (!BACKGROUND_OPTIONS.includes(next)) return;
    this.backgroundMinutes = next;
    saveSetting(BACKGROUND_STORAGE_KEY, next);
  }

  /** Apply a new rate at once instead of waiting for a slow-rate timer to expire. */
  restartFrames() {
    if (this.streamSend({ type: 'settings', settings: this.streamSettings() })) return;
    if (this.session && this.timer && !this.paused) {
      clearTimeout(this.timer);
      this.timer = null;
      void this.frame(this.epoch);
    }
  }

  async frame(epoch) {
    if (!this.session || epoch !== this.epoch || this.paused) return;
    const started = performance.now();
    try {
      const frame = await this.request('frame', { id: this.session, ...QUALITY_PRESETS[this.quality], force: !this.hasPicture || this.awaitingPicture });
      if (epoch !== this.epoch || this.paused) return;
      this.reconnectAttempts = 0;
      if (this.connState !== 'live') this.connState = 'live';
      if (!this.gestures.points.size && !this.gestures.drag && Date.now() - (this.lastInput || 0) > 500 && Number.isFinite(frame.x) && Number.isFinite(frame.y)) {
        const { x, y } = this.gestures.cursor;
        if (x !== frame.x || y !== frame.y) this.gestures.cursor = { x: frame.x, y: frame.y };
      }
      if (frame.blob) await this.showFrame(frame.blob, epoch);
      if (epoch !== this.epoch || this.paused) return;
      this.recordStats(performance.now() - started, frame.blob?.size);
      this.scheduleFrame(epoch, started);
    } catch (err) {
      if (epoch !== this.epoch || this.paused) return;
      const code = err.message;
      if (code === 'desktop-unavailable') {
        // Locked screen, UAC prompt or sign-in screen: keep the session and look again shortly.
        this.connState = 'locked';
        this.timer = setTimeout(() => { this.timer = null; void this.frame(epoch); }, LOCKED_RETRY_MS);
      } else if (code === 'desktop-busy') {
        this.timer = setTimeout(() => { this.timer = null; void this.frame(epoch); }, 300);
      } else if (RECONNECTABLE.has(code)) {
        void this.reconnect(code);
      } else {
        this.error = code;
        void this.stop();
      }
    }
  }

  scheduleFrame(epoch, started) {
    // Auto requests the next frame as soon as the previous one arrives (bounded by the network).
    const interval = this.fps === 'auto' ? 0 : 1000 / this.fps;
    const delay = Math.max(this.fps === 'auto' ? 10 : 0, Math.round(interval - (performance.now() - started)));
    this.timer = setTimeout(() => { this.timer = null; void this.frame(epoch); }, delay);
  }

  /** Decode off-screen first, then swap: the visible image never flashes or changes size mid-frame. */
  /** The one drawing surface for both formats; null until the first picture is rendered. */
  canvas() { return /** @type {HTMLCanvasElement | null} */ (this.querySelector('.desktop-canvas')); }

  /**
   * Make the canvas exist and match the picture size. Only the first picture or a size change
   * re-renders the panel; every other frame is a plain canvas draw with no Lit update.
   */
  async prepareCanvas(width, height) {
    const aspect = width && height ? width / height : this.aspect;
    let changed = false;
    if (!this.hasPicture) { this.hasPicture = true; changed = true; }
    if (Math.abs(aspect - this.aspect) > 0.002) { this.aspect = aspect; changed = true; }
    if (changed) { await this.updateComplete; this.gestures.constrain(); }
    const canvas = this.canvas();
    if (canvas && (canvas.width !== width || canvas.height !== height)) { canvas.width = width; canvas.height = height; }
    return canvas;
  }

  /** JPEG: decode off the main thread (createImageBitmap) and draw straight into the canvas. */
  async showFrame(blob, epoch) {
    let bitmap;
    try { bitmap = await createImageBitmap(blob); } catch { return; }
    try {
      if (epoch !== this.epoch) return;
      const canvas = await this.prepareCanvas(bitmap.width, bitmap.height);
      if (epoch !== this.epoch) return;
      this.context(canvas)?.drawImage(bitmap, 0, 0);
      this.awaitingPicture = false;
      this.lastBytes = blob.size;
    } finally {
      bitmap.close();
    }
  }

  async toggleControl() {
    const epoch = this.epoch;
    const enabled = !this.control;
    this.gestures.cancel();
    this.modifiers.clear();
    this.physicalKeys.clear();
    this.busy = true;
    try {
      await this.enqueue('control', { id: this.session, enabled });
      if (epoch === this.epoch) {
        this.control = enabled;
        this.gestures.enabled = enabled;
        if (!enabled) this.keyboard = false;
      }
    } catch (err) {
      if (epoch === this.epoch) this.handleInputError(err.message);
    } finally {
      this.busy = false;
    }
  }

  /** Input failures: transient ones reconnect, a locked screen only shows a notice. */
  handleInputError(code) {
    if (code === 'desktop-unavailable') { this.connState = 'locked'; return; }
    if (code === 'clipboard-failed' || code === 'input-failed') { this.notice = ''; this.error = code; return; }
    if (RECONNECTABLE.has(code)) { void this.reconnect(code); return; }
    this.error = code;
    void this.stop();
  }

  sendNow(event) {
    if (!this.session || this.paused || (!this.control && event.type !== 'release')) return;
    // A press must never land on a monitor that is not on screen yet; letting go always may.
    if (this.awaitingPicture && event.type === 'pointer' && event.action !== 'up') return;
    this.lastInput = Date.now();
    // Over the stream socket input is fire-and-forget; the helper keeps the order.
    if (this.streamSend({ type: 'input', event })) return;
    if (this.pending >= 64) { this.error = 'input-overflow'; void this.stop(); return; }
    const epoch = this.epoch;
    this.enqueue('input', { id: this.session, event }).catch((err) => {
      if (epoch === this.epoch) this.handleInputError(err.message);
    });
  }

  render() { return renderDesktopPanel(this); }
}

if (!customElements.get('cr-desktop-panel')) customElements.define('cr-desktop-panel', CrDesktopPanel);
export { CrDesktopPanel };
export { chunkText, diffLiveText } from './desktopPanelConstants.js';
