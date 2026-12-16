import { createDesktopClient } from './desktopClient.js';
import { LitElement } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import './desktop-panel.scss';
import { DesktopGestures } from './desktopGestures.js';
import { DOCK_MARGIN, FPS_OPTIONS, FPS_STORAGE_KEY, QUALITY_PRESETS, QUALITY_STORAGE_KEY, BACKGROUND_OPTIONS, BACKGROUND_STORAGE_KEY, TYPING_STORAGE_KEY, MAX_CLIPBOARD, MAX_RECONNECTS, STREAM_WINDOW, STREAM_HEADER_BYTES, FORMAT_STORAGE_KEY, FORMATS, STREAM_FIRST_FRAME_MS, STREAM_PING_MS, LOCKED_RETRY_MS, RECONNECTABLE, ALLOWED_KEYS, LIVE_FORWARD_KEYS, loadSetting, saveSetting, sleep, chunkText, diffLiveText } from './desktopPanelConstants.js';
import { desktopErrorText, renderDesktopPanel } from './desktopPanelView.js';
import { cancelVideoPaint, closeDecoder, configureDecoder, decodeChunk } from './desktopPanelVideo.js';
import { loadDisplays } from './desktopPanelSetup.js';

class CrDesktopPanel extends LitElement {
  static properties = {
    session: { state: true },
    status: { state: true },
    error: { state: true },
    notice: { state: true },
    hasPicture: { state: true },
    diagnostics: { state: true },
    control: { state: true },
    busy: { state: true },
    keyboard: { state: true },
    typingMode: { state: true },
    aspect: { state: true },
    fps: { state: true },
    quality: { state: true },
    format: { state: true },
    videoActive: { state: true },
    backgroundMinutes: { state: true },
    connState: { state: true },
    secureDesktop: { state: true },
    secureActive: { state: true },
    secureBusy: { state: true },
    secureProgress: { state: true },
    stats: { state: true },
    displays: { state: true },
    displayTarget: { state: true },
    displayDevice: { state: true },
    displayMode: { state: true },
    displayBusy: { state: true },
    restoreFailed: { state: true },
    isFullscreen: { state: true },
    toolsOpen: { state: true },
    pageScroll: { state: true },
    dockPos: { state: true },
    dockCollapsed: { state: true },
    dockDragging: { state: true },
  };

  createRenderRoot() { return this; }

  constructor() {
    super();
    this.client = createDesktopClient();
    this.session = '';
    this.status = null;
    this.error = '';
    this.notice = '';
    this.hasPicture = false;
    this.diagnostics = false;
    this.serverStats = null;
    this.control = false;
    this.busy = false;
    this.keyboard = false;
    this.typingMode = loadSetting(TYPING_STORAGE_KEY, ['live', 'buffer'], 'live');
    this.aspect = 16 / 9;
    this.fps = loadSetting(FPS_STORAGE_KEY, FPS_OPTIONS, 'auto');
    this.quality = loadSetting(QUALITY_STORAGE_KEY, Object.keys(QUALITY_PRESETS), 'medium');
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
    this.stats = null;
    this.displays = [];
    this.displayTarget = 'primary';
    this.displayDevice = '';
    this.displayMode = '';
    this.displayBusy = false;
    this.restoreFailed = false;
    this.isFullscreen = false;
    this.toolsOpen = false;
    this.pageScroll = false;
    this.dockPos = null;
    this.dockCollapsed = false;
    this.dockDragging = false;
    this.modifiers = new Set();
    this.physicalKeys = new Set();
    this.paused = false;
    this.reconnectAttempts = 0;
    this.liveValue = '';
    this.frameTimes = [];
    this.latency = 0;
    this.lastBytes = 0;
    this.statsAt = 0;
    this._dockDrag = null;
    this.gestures = new DesktopGestures({
      send: (event) => this.send(event),
      changed: () => this.requestUpdate(),
      bounds: () => {
        // The image fills the padding box, so map against it rather than the bordered rect.
        const viewport = this.querySelector('.desktop-viewport');
        if (!viewport) return { left: 0, top: 0, width: 1, height: 1 };
        const rect = viewport.getBoundingClientRect();
        return { left: rect.left + viewport.clientLeft, top: rect.top + viewport.clientTop, width: viewport.clientWidth || 1, height: viewport.clientHeight || 1 };
      },
    });
    this.queue = Promise.resolve();
    this.pending = 0;
    this.epoch = 0;
    this.onHidden = () => {
      if (document.hidden || !this.panelActive()) void this.enterBackground();
      else void this.leaveBackground();
    };
    this.onPageHide = () => { void this.stop(); };
    this.onBlur = () => { this.gestures.cancel(); this.modifiers.clear(); this.physicalKeys.clear(); };
    this.onResize = () => { this.gestures.constrain(); this.clampDockPos(); this.requestUpdate(); };
    this.onLanguage = () => this.requestUpdate();
    this.onFullscreen = () => {
      this.onBlur();
      this.isFullscreen = Boolean(document.fullscreenElement && this.contains(document.fullscreenElement));
      this.toolsOpen = false;
      if (!this.isFullscreen) {
        this.dockCollapsed = false;
        this.dockDragging = false;
        this._dockDrag = null;
      }
      this.onResize();
    };
  }

  updated(changed) {
    if (changed.has('notice') && this.notice) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = setTimeout(() => { this.notice = ''; }, 4000);
    }
  }

  panelActive() { return document.getElementById('devices-panel')?.classList.contains('active') ?? true; }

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

  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('visibilitychange', this.onHidden);
    document.addEventListener('fullscreenchange', this.onFullscreen);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('resize', this.onResize);
    window.addEventListener('cr-lang-changed', this.onLanguage);
    this.observer = new MutationObserver(this.onHidden);
    const panel = document.getElementById('devices-panel');
    if (panel) this.observer.observe(panel, { attributes: true, attributeFilter: ['class'] });
    this.request('status').then((value) => { this.status = value; }).catch((err) => { this.error = err.message; });
    this.statsTimer = setInterval(() => { if (this.session && !this.paused) this.refreshStats(); }, 1000);
  }

  disconnectedCallback() {
    clearInterval(this.statsTimer);
    void this.stop();
    this.observer?.disconnect();
    document.removeEventListener('visibilitychange', this.onHidden);
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('resize', this.onResize);
    window.removeEventListener('cr-lang-changed', this.onLanguage);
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
      const { id, secure } = await this.request('start', { client: this.client, resume });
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

  /** Longest gap between arriving frames in the current stats window: averages hide freezes. */
  noteArrival() {
    const now = performance.now();
    if (this.lastArrival) this.maxGap = Math.max(this.maxGap || 0, now - this.lastArrival);
    this.lastArrival = now;
  }

  /** One opaque, low-latency 2D context per canvas element. */
  context(canvas) {
    if (!canvas) return null;
    if (this.ctxCanvas !== canvas) {
      this.ctxCanvas = canvas;
      this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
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

  setFps(value) {
    const next = FPS_OPTIONS.find((option) => String(option) === String(value));
    if (next === undefined) return;
    this.fps = next;
    saveSetting(FPS_STORAGE_KEY, next);
    this.restartFrames();
  }

  setFormat(value) {
    if (!FORMATS.includes(value)) return;
    this.format = value;
    this.videoFallback = false;
    saveSetting(FORMAT_STORAGE_KEY, value);
    this.restartFrames();
  }

  setQuality(value) {
    if (!QUALITY_PRESETS[value]) return;
    this.quality = value;
    saveSetting(QUALITY_STORAGE_KEY, value);
    this.restartFrames();
  }

  setBackground(value) {
    const next = Number(value);
    if (!BACKGROUND_OPTIONS.includes(next)) return;
    this.backgroundMinutes = next;
    saveSetting(BACKGROUND_STORAGE_KEY, next);
  }

  setTypingMode(mode) {
    if (!['live', 'buffer'].includes(mode)) return;
    this.typingMode = mode;
    this.liveValue = '';
    saveSetting(TYPING_STORAGE_KEY, mode);
    void this.updateComplete.then(() => this.focusTextField());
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
      const frame = await this.request('frame', { id: this.session, ...QUALITY_PRESETS[this.quality], force: !this.hasPicture });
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
      this.lastBytes = blob.size;
    } finally {
      bitmap.close();
    }
  }

  recordStats(latency, bytes) {
    this.frameTimes.push({ at: performance.now(), bytes: bytes || 0 });
    if (Number.isFinite(latency) && latency > 0) this.latency = this.latency ? this.latency * 0.8 + latency * 0.2 : latency;
    if (performance.now() - this.statsAt >= 1000) this.refreshStats();
  }

  /** Frame rate and data rate over the last three seconds; also runs on a timer so a still screen reads as such. */
  refreshStats() {
    const now = performance.now();
    this.lastMaxGap = this.maxGap || 0;
    this.maxGap = 0;
    this.statsAt = now;
    while (this.frameTimes.length && now - this.frameTimes[0].at > 3000) this.frameTimes.shift();
    if (!this.session) { if (this.stats) this.stats = null; return; }
    const frames = this.frameTimes.length;
    const span = frames > 1 ? Math.max(1, now - this.frameTimes[0].at) / 1000 : 3;
    const bytes = this.frameTimes.reduce((sum, sample) => sum + sample.bytes, 0);
    const kbps = (bytes * 8) / 1000 / span;
    this.stats = {
      idle: frames === 0,
      fps: frames > 1 ? (frames - 1) / span : frames / 3,
      latency: Math.round(this.latency),
      rate: kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`,
    };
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

  flushMove() {
    clearTimeout(this.moveTimer);
    this.moveTimer = null;
    const move = this.nextMove;
    this.nextMove = null;
    if (move) this.sendNow(move);
  }

  scheduleMove() {
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      if (!this.streamReady && this.pending > 2) this.scheduleMove();
      else this.flushMove();
    }, this.streamReady ? 16 : 40);
  }

  send(event) {
    if (event.type === 'pointer' && event.action === 'move') {
      this.nextMove = event;
      if (!this.moveTimer) this.scheduleMove();
      return;
    }
    this.flushMove();
    this.sendNow(event);
  }

  sendNow(event) {
    if (!this.session || this.paused || (!this.control && event.type !== 'release')) return;
    this.lastInput = Date.now();
    // Over the stream socket input is fire-and-forget; the helper keeps the order.
    if (this.streamSend({ type: 'input', event })) return;
    if (this.pending >= 64) { this.error = 'input-overflow'; void this.stop(); return; }
    const epoch = this.epoch;
    this.enqueue('input', { id: this.session, event }).catch((err) => {
      if (epoch === this.epoch) this.handleInputError(err.message);
    });
  }

  sendText(text) {
    for (const chunk of chunkText(text)) this.send({ type: 'text', text: chunk });
  }

  pointer(event, action) {
    if (this.toolsOpen && action === 'down') this.toolsOpen = false;
    if (event.pointerType === 'touch' && !this.isFullscreen && (!this.control || this.pageScroll)) return;
    event.preventDefault();
    const viewport = event.currentTarget;
    if (action === 'down') {
      viewport.focus();
      viewport.setPointerCapture(event.pointerId);
    }
    this.gestures[action](event);
  }

  modifier(key) {
    if (this.modifiers.has(key)) this.modifiers.delete(key);
    else this.modifiers.add(key);
    this.send({ type: 'key', key, down: this.modifiers.has(key) });
    this.requestUpdate();
  }

  /** Tap a key (down and up). */
  press(key) {
    this.send({ type: 'key', key, down: true });
    this.send({ type: 'key', key, down: false });
  }

  releasePhysical() {
    for (const key of this.physicalKeys) if (!this.modifiers.has(key)) this.send({ type: 'key', key, down: false });
    this.physicalKeys.clear();
  }

  async fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await this.querySelector('.desktop-session')?.requestFullscreen();
    } catch {
      this.error = 'fullscreen-unavailable';
    }
  }

  /** Characters typed without Ctrl/Alt/Win go as text, so the phone's or PC's layout never matters. */
  static printable(event) {
    const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
    return event.key?.length === 1 && !event.metaKey && (altGraph || (!event.ctrlKey && !event.altKey));
  }

  key(event, down) {
    if (!this.control) return;
    if (event.keyCode === 27) {
      event.preventDefault();
      if (down && !event.repeat && !this.busy) void this.toggleControl();
      return;
    }
    const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
    // AltGr reports as Ctrl+Alt; forwarding those would turn Polish letters into shortcuts.
    if ((event.keyCode === 17 || event.keyCode === 18) && (altGraph || event.key === 'AltGraph')) { event.preventDefault(); return; }
    if (down && this.modifiers.size === 0 && CrDesktopPanel.printable(event)) {
      event.preventDefault();
      this.sendText(event.key);
      return;
    }
    if (!ALLOWED_KEYS.has(event.keyCode)) return;
    if (!down && !this.physicalKeys.has(event.keyCode)) { event.preventDefault(); return; }
    event.preventDefault();
    if (down) this.physicalKeys.add(event.keyCode);
    else this.physicalKeys.delete(event.keyCode);
    if (!event.repeat && (down || !this.modifiers.has(event.keyCode))) this.send({ type: 'key', key: event.keyCode, down });
    else if (event.repeat && down) this.send({ type: 'key', key: event.keyCode, down: true });
  }

  async toggleKeyboard() {
    this.keyboard = !this.keyboard;
    this.liveValue = '';
    await this.updateComplete;
    if (this.keyboard) this.focusTextField();
  }

  focusTextField() {
    /** @type {HTMLElement | null} */ (this.querySelector(this.typingMode === 'live' ? '.desktop-live-input' : '.desktop-text-input'))?.focus();
  }

  sendTextInput() {
    const field = this.querySelector('.desktop-text-input');
    if (field && 'value' in field && field.value) {
      this.sendText(String(field.value));
      field.value = '';
    }
  }

  /* ---------- Live typing: every edit of the field is mirrored on the PC at once ---------- */

  onLiveInput(event) {
    const field = /** @type {HTMLTextAreaElement} */ (event.target);
    const { backspaces, text } = diffLiveText(this.liveValue, field.value);
    for (let i = 0; i < backspaces; i++) this.press(8);
    if (text) this.sendText(text);
    this.liveValue = field.value;
    // Keep the field short; never reset in the middle of an IME composition.
    if (!event.isComposing && field.value.length > 160) { field.value = ''; this.liveValue = ''; }
  }

  onLiveKeydown(event) {
    const field = /** @type {HTMLTextAreaElement} */ (event.target);
    if (event.isComposing || event.keyCode === 229) return;
    // Nothing left to delete locally: the Backspace is meant for the PC.
    if (event.keyCode === 8 && !field.value) { event.preventDefault(); this.press(8); return; }
    if (event.keyCode === 13 && !field.value) { event.preventDefault(); this.press(13); return; }
    if (LIVE_FORWARD_KEYS.has(event.keyCode)) { event.preventDefault(); this.press(event.keyCode); return; }
    // Shortcuts (Ctrl+A, Ctrl+Z, Alt+Tab…) go to Windows; Ctrl+V stays local so the paste event fires.
    const shortcut = (event.ctrlKey || event.altKey || event.metaKey) && !(typeof event.getModifierState === 'function' && event.getModifierState('AltGraph'));
    if (shortcut && ALLOWED_KEYS.has(event.keyCode) && ![16, 17, 18, 91].includes(event.keyCode) && !((event.ctrlKey || event.metaKey) && event.keyCode === 86)) {
      event.preventDefault();
      const held = [[event.ctrlKey, 17], [event.altKey, 18], [event.metaKey, 91]].filter(([on]) => on).map(([, key]) => key);
      for (const key of held) this.send({ type: 'key', key, down: true });
      this.press(event.keyCode);
      for (const key of held.reverse()) this.send({ type: 'key', key, down: false });
    }
  }

  onLivePaste(event) {
    const text = event.clipboardData?.getData('text') || '';
    if (!text) return;
    event.preventDefault();
    void this.pasteText(text);
  }

  /** Long or multi-line text goes through the Windows clipboard and Ctrl+V; that is reliable in every app. */
  async pasteText(text) {
    if (!text || !this.session || !this.control) return;
    const clipped = text.length > MAX_CLIPBOARD ? text.slice(0, MAX_CLIPBOARD) : text;
    const epoch = this.epoch;
    this.error = '';
    try {
      await this.enqueue('clipboard', { id: this.session, text: clipped, paste: true });
      if (epoch === this.epoch) this.notice = t('desktop.pasted', { count: clipped.length });
    } catch (err) {
      if (epoch === this.epoch) this.handleInputError(err.message);
    }
  }

  async pasteFromPhone() {
    let text = '';
    try { text = await navigator.clipboard.readText(); } catch { text = ''; }
    if (text) { await this.pasteText(text); return; }
    // Clipboard reads need permission; the long-press Paste in the text field always works.
    this.notice = t('desktop.pasteHint');
    if (!this.keyboard) await this.toggleKeyboard();
    else this.focusTextField();
  }

  async copyFromPc() {
    const epoch = this.epoch;
    this.error = '';
    try {
      const { text } = await this.enqueue('clipboard/read', { id: this.session });
      if (epoch !== this.epoch) return;
      if (!text) { this.notice = t('desktop.clipboardEmpty'); return; }
      try {
        await navigator.clipboard.writeText(text);
        this.notice = t('desktop.copied', { count: text.length });
      } catch {
        // No clipboard permission: leave the text in the field so it can be copied by hand.
        if (this.typingMode !== 'buffer') this.setTypingMode('buffer');
        if (!this.keyboard) await this.toggleKeyboard();
        await this.updateComplete;
        const field = this.querySelector('.desktop-text-input');
        if (field && 'value' in field) field.value = text;
        this.notice = t('desktop.copyManual');
      }
    } catch (err) {
      if (epoch === this.epoch) this.handleInputError(err.message);
    }
  }

  switchPointerMode(mode) {
    this.gestures.setMode(mode);
    this.modifiers.clear();
    this.physicalKeys.clear();
  }

  /* ---------- Draggable fullscreen floating dock ---------- */

  clampDockPos() {
    if (!this.dockPos || !this.isFullscreen) return;
    const session = this.querySelector('.desktop-session');
    const dock = this.querySelector('.desktop-fs-dock');
    if (!session || !dock) return;
    const sRect = session.getBoundingClientRect();
    const dRect = dock.getBoundingClientRect();
    const maxX = Math.max(DOCK_MARGIN, sRect.width - dRect.width - DOCK_MARGIN);
    const maxY = Math.max(DOCK_MARGIN, sRect.height - dRect.height - DOCK_MARGIN);
    const x = Math.max(DOCK_MARGIN, Math.min(maxX, this.dockPos.x));
    const y = Math.max(DOCK_MARGIN, Math.min(maxY, this.dockPos.y));
    if (x !== this.dockPos.x || y !== this.dockPos.y) this.dockPos = { x, y };
  }

  onDockPointerDown(e) {
    if (!e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const session = this.querySelector('.desktop-session');
    const dock = this.querySelector('.desktop-fs-dock');
    if (!session || !dock) return;
    const sRect = session.getBoundingClientRect();
    const dRect = dock.getBoundingClientRect();
    this._dockDrag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      origX: dRect.left - sRect.left,
      origY: dRect.top - sRect.top,
      maxX: Math.max(DOCK_MARGIN, sRect.width - dRect.width - DOCK_MARGIN),
      maxY: Math.max(DOCK_MARGIN, sRect.height - dRect.height - DOCK_MARGIN),
    };
    this.dockDragging = true;
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  onDockPointerMove(e) {
    const drag = this._dockDrag;
    if (!drag || drag.id !== e.pointerId) return;
    e.preventDefault();
    const x = Math.max(DOCK_MARGIN, Math.min(drag.maxX, drag.origX + (e.clientX - drag.startX)));
    const y = Math.max(DOCK_MARGIN, Math.min(drag.maxY, drag.origY + (e.clientY - drag.startY)));
    this.dockPos = { x, y };
  }

  onDockPointerEnd(e) {
    if (!this._dockDrag || this._dockDrag.id !== e.pointerId) return;
    this._dockDrag = null;
    this.dockDragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  }

  async toggleDockCollapsed() {
    this.dockCollapsed = !this.dockCollapsed;
    if (this.dockCollapsed) this.toolsOpen = false;
    await this.updateComplete;
    this.clampDockPos();
  }

  render() { return renderDesktopPanel(this); }
}

if (!customElements.get('cr-desktop-panel')) customElements.define('cr-desktop-panel', CrDesktopPanel);
export { CrDesktopPanel };
export { chunkText, diffLiveText } from './desktopPanelConstants.js';
