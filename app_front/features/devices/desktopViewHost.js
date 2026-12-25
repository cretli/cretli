/** Everything the Desktop tab and the desktop chat card do alike: mouse, keyboard, clipboard, picture settings, statistics. */
import { RemoteDockHost } from './remoteDock.js';
import { DesktopGestures } from './desktopGestures.js';
import { t } from '../../i18n/index.js';
import { ALLOWED_KEYS, FPS_OPTIONS, FPS_STORAGE_KEY, LIVE_FORWARD_KEYS, MAX_CLIPBOARD, MODE_STORAGE_KEY, POINTER_STORAGE_KEY, QUALITY_PRESETS, QUALITY_STORAGE_KEY, TYPING_STORAGE_KEY, chunkText, diffLiveText, loadSetting, saveSetting } from './desktopPanelConstants.js';

/**
 * The subclass owns the session and provides: `sessionId`, `epoch`, `control`, `busy`, `toggleControl()`,
 * `sendNow(event)`, `enqueue(action, payload)`, `restartFrames()` and `handleInputError(code)`.
 */
export class DesktopViewHost extends RemoteDockHost {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = {
    error: { state: true },
    notice: { state: true },
    hasPicture: { state: true },
    diagnostics: { state: true },
    typingMode: { state: true },
    aspect: { state: true },
    fps: { state: true },
    quality: { state: true },
    stats: { state: true },
    hideCursor: { state: true },
  };

  constructor() {
    super();
    this.error = '';
    this.notice = '';
    this.hasPicture = false;
    this.diagnostics = false;
    /** @type {any} */
    this.serverStats = null;
    this.typingMode = loadSetting(TYPING_STORAGE_KEY, ['live', 'buffer'], 'live');
    this.aspect = 16 / 9;
    this.fps = loadSetting(FPS_STORAGE_KEY, FPS_OPTIONS, 'auto');
    this.quality = loadSetting(QUALITY_STORAGE_KEY, Object.keys(QUALITY_PRESETS), 'medium');
    this.hideCursor = loadSetting(POINTER_STORAGE_KEY, ['shown', 'hidden'], 'shown') === 'hidden';
    this.modifiers = new Set();
    this.physicalKeys = new Set();
    this.liveValue = '';
    /** @type {any} */
    this.stats = null;
    this.frameTimes = [];
    this.latency = 0;
    this.statsAt = 0;
    this.gestures = new DesktopGestures({
      send: (event) => this.send(event),
      changed: () => this.requestUpdate(),
      bounds: () => this.viewportBounds(),
    });
    this.gestures.mode = loadSetting(MODE_STORAGE_KEY, ['mouse', 'touchpad'], 'mouse');
    this.onBlur = () => this.releaseInput();
  }

  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('blur', this.onBlur);
  }

  disconnectedCallback() {
    window.removeEventListener('blur', this.onBlur);
    super.disconnectedCallback();
  }

  updated(changed) {
    super.updated(changed);
    if (changed.has('notice') && this.notice) {
      clearTimeout(this.noticeTimer);
      this.noticeTimer = setTimeout(() => { this.notice = ''; }, 4000);
    }
  }

  releaseInput() {
    this.gestures.cancel();
    this.modifiers.clear();
    this.physicalKeys.clear();
  }

  setFps(value) {
    const next = FPS_OPTIONS.find((option) => String(option) === String(value));
    if (next === undefined) return;
    this.fps = next;
    saveSetting(FPS_STORAGE_KEY, next);
    this.own.restartFrames();
  }

  setQuality(value) {
    if (!QUALITY_PRESETS[value]) return;
    this.quality = value;
    saveSetting(QUALITY_STORAGE_KEY, value);
    this.own.restartFrames();
  }

  setTypingMode(mode) {
    if (!['live', 'buffer'].includes(mode)) return;
    this.typingMode = mode;
    this.liveValue = '';
    saveSetting(TYPING_STORAGE_KEY, mode);
    void this.updateComplete.then(() => this.focusTextField());
  }

  /** Longest gap between arriving frames in the current stats window: averages hide freezes. */
  noteArrival() {
    const now = performance.now();
    if (this.lastArrival) this.maxGap = Math.max(this.maxGap || 0, now - this.lastArrival);
    this.lastArrival = now;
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
    if (!this.own.sessionId) { if (this.stats) this.stats = null; return; }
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

  flushMove() {
    clearTimeout(this.moveTimer);
    this.moveTimer = null;
    const move = this.nextMove;
    this.nextMove = null;
    if (move) this.own.sendNow(move);
  }

  scheduleMove() {
    this.moveTimer = setTimeout(() => {
      this.moveTimer = null;
      if (!this.own.streamReady && this.own.pending > 2) this.scheduleMove();
      else this.flushMove();
    }, this.own.streamReady ? 16 : 40);
  }

  send(event) {
    if (event.type === 'pointer' && event.action === 'move') {
      this.nextMove = event;
      if (!this.moveTimer) this.scheduleMove();
      return;
    }
    this.flushMove();
    this.own.sendNow(event);
  }

  sendText(text) {
    for (const chunk of chunkText(text)) this.send({ type: 'text', text: chunk });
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

  /** Characters typed without Ctrl/Alt/Win go as text, so the phone's or PC's layout never matters. */
  static printable(event) {
    const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
    return event.key?.length === 1 && !event.metaKey && (altGraph || (!event.ctrlKey && !event.altKey));
  }

  key(event, down) {
    if (!this.own.control) return;
    if (event.keyCode === 27) {
      event.preventDefault();
      if (down && !event.repeat && !this.own.busy) void this.own.toggleControl();
      return;
    }
    const altGraph = typeof event.getModifierState === 'function' && event.getModifierState('AltGraph');
    // AltGr reports as Ctrl+Alt; forwarding those would turn Polish letters into shortcuts.
    if ((event.keyCode === 17 || event.keyCode === 18) && (altGraph || event.key === 'AltGraph')) { event.preventDefault(); return; }
    if (down && this.modifiers.size === 0 && DesktopViewHost.printable(event)) {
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
    if (!text || !this.own.sessionId || !this.own.control) return;
    const clipped = text.length > MAX_CLIPBOARD ? text.slice(0, MAX_CLIPBOARD) : text;
    const epoch = this.own.epoch;
    this.error = '';
    try {
      await this.own.enqueue('clipboard', { id: this.own.sessionId, text: clipped, paste: true });
      if (epoch === this.own.epoch) this.notice = t('desktop.pasted', { count: clipped.length });
    } catch (err) {
      if (epoch === this.own.epoch) this.own.handleInputError(err.message);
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
    const epoch = this.own.epoch;
    this.error = '';
    try {
      const { text } = await this.own.enqueue('clipboard/read', { id: this.own.sessionId });
      if (epoch !== this.own.epoch) return;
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
      if (epoch === this.own.epoch) this.own.handleInputError(err.message);
    }
  }

  switchPointerMode(mode) {
    this.gestures.setMode(mode);
    saveSetting(MODE_STORAGE_KEY, mode);
    this.modifiers.clear();
    this.physicalKeys.clear();
  }
}
