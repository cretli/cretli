/**
 * Read-only live view of the screen an agent is using, with the same controls as Remote desktop: full screen with
 * the floating bar, zoom, monitor, frame rate and quality. It never sends input; pause, stop and take over are
 * passed to the banner that owns the consent.
 */
import { html, nothing } from 'lit';
import '../../components/ui/index.js';
import './desktop-panel.scss';
import './android-live-actions.scss';
import { t } from '../../i18n/index.js';
import { AndroidLiveActions, renderActionMarks } from './androidLiveActions.js';
import { openAgentObserver } from './desktopAgentObserver.js';
import { DesktopGestures } from './desktopGestures.js';
import { QUALITY_PRESETS, loadSetting, saveSetting } from './desktopPanelConstants.js';
import { renderFpsControl, renderMonitorControl, renderQualityControl } from './desktopPanelView.js';
import { RemoteDockHost, popoverClasses, renderFullscreenButton, renderRemoteDock, renderRemoteViewport, renderZoomControls } from './remoteDock.js';

/** The server takes these pictures between the agent's own actions, so the rates stay low. */
const VIEW_FPS = Object.freeze([1, 2, 4, 8, 12, 15, 24, 30]);
const FPS_KEY = 'cretli-agent-view-fps';
const QUALITY_KEY = 'cretli-agent-view-quality';
const FOLLOW_KEY = 'cretli-agent-view-follow';
const FOLLOW_SCALE = 2;
const STATS_WINDOW_MS = 3000;
/** Longest edge the server sends. */
const MAX_EDGE = 3840;
const WHOLE = Object.freeze({ id: '', x: 0, y: 0, w: 1, h: 1 });

export class CrDesktopAgentView extends RemoteDockHost {
  /** @type {import('lit').PropertyDeclarations} */
  static properties = {
    actions: { attribute: false }, busy: { attribute: false }, paused: { attribute: false },
    state: { state: true }, frame: { state: true }, follow: { state: true }, monitors: { state: true },
    monitor: { state: true }, fps: { state: true }, quality: { state: true }, ratio: { state: true },
  };

  constructor() {
    super();
    /** @type {{ canPause?: boolean, canResume?: boolean, canStop?: boolean, canTakeover?: boolean }} */
    this.actions = {};
    this.busy = false;
    this.paused = false;
    /** Markers of the agent's actions; the picture itself never contains them. */
    this.marks = new AndroidLiveActions({ demo: false });
    this.markLabel = '';
    this.markId = 0;
    /** @type {any} */
    this.markTimer = null;
    this.state = 'connecting';
    this.frame = '';
    /** Width to height of the whole picture. */
    this.ratio = 16 / 9;
    /** @type {{ id: string, x: number, y: number, w: number, h: number }[]} */
    this.monitors = [];
    this.monitor = '';
    this.fps = loadSetting(FPS_KEY, VIEW_FPS, 15);
    this.quality = loadSetting(QUALITY_KEY, Object.keys(QUALITY_PRESETS), 'high');
    this.follow = loadSetting(FOLLOW_KEY, ['on', 'off'], 'off') === 'on';
    /** @type {{ x: number, y: number } | null} Cursor in the whole picture. */
    this.cursor = null;
    /** @type {{ at: number, bytes: number }[]} */
    this.samples = [];
    /** @type {{ close: () => void } | null} */
    this.observer = null;
    this.requestedSize = 0;
    // Remote input stays disabled: the gestures only move the local picture.
    this.gestures = new DesktopGestures({ send: () => {}, changed: () => this.requestUpdate(), bounds: () => this.viewportBounds() });
  }

  /* Read by the shared dock and viewport. */
  get control() { return false; }
  get fillsScreen() { return true; }
  get displayBusy() { return false; }
  get controlLabel() { return t('desktop.agentTakeover'); }
  toggleControl() { if (this.actions.canTakeover) this.request('takeover'); }
  toggleKeyboard() {}

  connectedCallback() {
    super.connectedCallback();
    this.open();
  }

  disconnectedCallback() {
    this.observer?.close();
    this.observer = null;
    clearTimeout(this.markTimer);
    super.disconnectedCallback();
  }

  /** The preset is meant for what is shown, so one monitor of a wide picture needs the whole picture larger. */
  get pictureSettings() {
    // Match the portal capture exactly to avoid a second JPEG encode and keep detail for pinch zoom.
    if (this.quality === 'high') return { fps: Number(this.fps), quality: 90, maxSize: MAX_EDGE };
    const { quality, maxSize } = QUALITY_PRESETS[this.quality];
    return { fps: Number(this.fps), quality, maxSize: Math.min(MAX_EDGE, Math.round(maxSize / this.area.w)) };
  }

  /** (Re)connects with the current picture settings; the last picture stays until the next one arrives. */
  open() {
    this.observer?.close();
    this.samples = [];
    const settings = this.pictureSettings;
    this.requestedSize = settings.maxSize;
    this.observer = openAgentObserver({
      settings,
      onFrame: (url, cursor, bytes) => this.onFrame(url, cursor, bytes),
      onAction: (action) => this.onAction(action),
      onMonitors: (monitors) => { this.monitors = monitors; void this.track(); },
      onState: (state, detail) => {
        this.state = state;
        if (state === 'locked') this.frame = '';
        this.dispatchEvent(new CustomEvent('agent-view-state', { detail: { state, detail } }));
      },
    });
  }

  onFrame(url, cursor, bytes) {
    const now = performance.now();
    this.samples = [...this.samples.filter((sample) => now - sample.at <= STATS_WINDOW_MS), { at: now, bytes }];
    const first = !this.frame;
    const moved = Boolean(cursor) && (cursor?.x !== this.cursor?.x || cursor?.y !== this.cursor?.y);
    this.frame = url;
    if (cursor) this.cursor = cursor;
    // A picture moved by hand stays there until the agent moves the cursor again.
    if (moved || first) void this.track(first);
  }

  /** @param {{ op: string, x?: number, y?: number, x2?: number, y2?: number, button?: string, double?: boolean, name?: string, box?: number[] }} action */
  onAction(action) {
    const kind = action.op !== 'click' ? action.op : action.double ? 'double' : action.button === 'right' ? 'right' : 'click';
    const known = ['click', 'double', 'right', 'move', 'drag', 'scroll', 'type', 'key'].includes(kind);
    this.markLabel = [known ? t(`desktopAction.${kind}`) : '', action.name].filter(Boolean).join(': ');
    const point = Number.isFinite(action.x) && Number.isFinite(action.y) ? { x: action.x, y: action.y } : null;
    const place = !point ? {} : kind === 'drag' ? { from: point, to: { x: action.x2, y: action.y2 } } : { point };
    const box = Array.isArray(action.box) ? { x: action.box[0], y: action.box[1], w: action.box[2], h: action.box[3] } : null;
    const event = { action: ++this.markId, kind: kind === 'click' ? 'tap' : kind, actor: 'agent', ...place, box };
    const now = performance.now();
    this.marks.apply([{ ...event, phase: 'start' }, { ...event, phase: 'end' }], now);
    this.requestUpdate();
  }

  /** What to draw now, and an update once it changes on its own. */
  markView() {
    const now = performance.now(), view = this.marks.view(now);
    clearTimeout(this.markTimer);
    if (Number.isFinite(view.next)) this.markTimer = setTimeout(() => this.requestUpdate(), Math.max(16, view.next - now));
    return { ...view, tone: this.paused ? 'waiting' : 'agent' };
  }

  /** The frame stays for the whole consent: green while the agent works, yellow while it is paused. */
  renderGlow(view) {
    return html`<div class="android-action-glow" aria-hidden="true" data-frame data-agent-glow data-tone=${view.tone} data-badge="bottom">
      ${view.label && this.markLabel ? html`<span class="android-action-badge">${this.markLabel}</span>` : nothing}
    </div>`;
  }

  /** Shows the monitor with the cursor and keeps the cursor near the middle of a zoomed picture. */
  async track(opening = false) {
    if (!this.follow || !this.cursor || this.gestures.points.size) return;
    const { x, y } = this.cursor;
    const under = this.monitors.find((m) => x >= m.x && x <= m.x + m.w && y >= m.y && y <= m.y + m.h);
    if (under && under.id !== this.monitor) this.monitor = under.id;
    // The bounds below belong to the picture of the new monitor.
    await this.updateComplete;
    if (!this.follow || !this.cursor || this.gestures.points.size || !this.querySelector('.desktop-viewport')) return;
    if (opening && this.gestures.scale === 1) this.gestures.zoom(FOLLOW_SCALE);
    const area = this.area;
    this.gestures.cursor = { x: (this.cursor.x - area.x) / area.w, y: (this.cursor.y - area.y) / area.h };
    if (this.gestures.centerCursor()) this.requestUpdate();
  }

  toggleFollow() {
    this.follow = !this.follow;
    saveSetting(FOLLOW_KEY, this.follow ? 'on' : 'off');
    if (this.follow && this.gestures.scale === 1) this.gestures.zoom(FOLLOW_SCALE);
    void this.track();
  }

  get area() { return this.monitors.find((m) => m.id === this.monitor) || WHOLE; }

  setMonitor(id) { this.monitor = id; this.gestures.fit(); }

  setFps(value) {
    this.fps = Number(value);
    saveSetting(FPS_KEY, this.fps);
    this.open();
  }

  setQuality(value) {
    if (!QUALITY_PRESETS[value]) return;
    this.quality = value;
    saveSetting(QUALITY_KEY, value);
    this.open();
  }

  updated(changed) {
    super.updated(changed);
    this.toggleAttribute('data-gliding', this.follow && !this.gestures.points.size);
    // Another picture size: the old offset may point outside it.
    if (changed.has('monitor') && this.observer && this.pictureSettings.maxSize !== this.requestedSize) this.open();
    if (changed.has('isFullscreen') || changed.has('monitor') || changed.has('ratio')) {
      this.gestures.constrain();
      this.requestUpdate();
      void this.track();
    }
  }

  pointer(event, action) {
    if (event.pointerType === 'touch') { super.pointer(event, action); return; }
    // There is no remote input, so the mouse drags the picture like a finger.
    if (this.toolsOpen && action === 'down') this.toolsOpen = false;
    event.preventDefault();
    if (action === 'down') event.currentTarget.setPointerCapture(event.pointerId);
    this.gestures[action]({ pointerType: 'touch', pointerId: event.pointerId, clientX: event.clientX, clientY: event.clientY });
  }

  /** @param {'takeover' | 'pause' | 'resume' | 'stop'} action */
  request(action) { this.dispatchEvent(new CustomEvent('agent-view-action', { detail: { action } })); }

  renderFollow() {
    return html`<cr-icon-button data-action="follow" ?data-active=${this.follow} aria-pressed=${String(this.follow)}
      aria-label=${t('desktop.agentFollowCursor')} title=${t('desktop.agentFollowCursor')} @click=${() => this.toggleFollow()}>
      <span class="mdi mdi-crosshairs-gps"></span>
    </cr-icon-button>`;
  }

  renderPicture() {
    const view = /** @type {any} */ (this);
    return html`${renderMonitorControl(view)}${renderFpsControl(view, VIEW_FPS)}${renderQualityControl(view)}`;
  }

  renderStatus() {
    const count = this.samples.length;
    const span = count > 1 ? Math.max(1, this.samples[count - 1].at - this.samples[0].at) / 1000 : 0;
    const kbps = span ? this.samples.slice(1).reduce((sum, sample) => sum + sample.bytes, 0) * 8 / 1000 / span : 0;
    return html`<div class="desktop-status" data-state=${this.state}>
      <span class="desktop-status-dot" aria-hidden="true"></span>
      <span>${t(this.state === 'locked' ? 'desktop.state_lockedLinux' : this.state === 'live' ? 'desktop.state_live' : 'desktop.state_connecting')}</span>
      ${this.state === 'live' && span ? html`<span class="desktop-status-stats">${t('desktop.agentViewStats', {
        fps: ((count - 1) / span).toFixed(1), rate: kbps >= 1000 ? `${(kbps / 1000).toFixed(1)} Mbit/s` : `${Math.round(kbps)} kbit/s`,
      })}</span>` : nothing}
    </div>`;
  }

  renderDock() {
    const button = (action, label, icon) => html`<cr-icon-button data-action=${action} ?disabled=${this.busy}
      aria-label=${t(label)} title=${t(label)} @click=${() => this.request(action)}><span class=${`mdi ${icon}`}></span></cr-icon-button>`;
    const { canPause, canResume, canStop } = this.actions;
    const tools = html`${this.renderFollow()}
      ${canPause ? button('pause', 'desktop.agentPause', 'mdi-pause') : nothing}
      ${canResume ? button('resume', 'desktop.agentResume', 'mdi-play') : nothing}
      ${canStop ? button('stop', 'desktop.agentStop', 'mdi-stop') : nothing}`;
    const popover = this.toolsOpen && !this.dockCollapsed ? html`<div class=${popoverClasses(this)}>
      <div class="desktop-fs-popover-row">${renderZoomControls(this)}</div>
      <div class="desktop-fs-popover-row">${this.renderPicture()}</div>
      ${this.renderStatus()}
    </div>` : nothing;
    return renderRemoteDock(this, tools, popover);
  }

  render() {
    const area = this.area, marks = this.markView();
    const whole = `width:${100 / area.w}%;height:${100 / area.h}%;left:${-100 * area.x / area.w}%;top:${-100 * area.y / area.h}%`;
    return html`<div class="remote-panel remote-card">
      <section class=${`desktop-session fill-screen${this.filled ? ' filled' : ''}`} popover=${this.filled ? 'manual' : nothing}>
        ${this.isFullscreen ? this.renderDock() : nothing}
        <div class="desktop-toolbar" role="group" aria-label=${t('desktop.navigation')}>
          ${renderZoomControls(this)}
          ${this.renderFollow()}
          <span class="desktop-divider" aria-hidden="true"></span>
          ${this.renderPicture()}
          <span class="desktop-spacer"></span>
          ${renderFullscreenButton(this)}
        </div>
        ${this.frame ? renderRemoteViewport(this, {
          label: t('desktop.agentObserveAlt'), aspect: this.ratio * area.w / area.h,
          overlay: this.renderGlow(marks),
          content: html`<img data-agent-observer draggable="false" src=${this.frame} alt=${t('desktop.agentObserveAlt')}
            style=${whole}
            @load=${(event) => { const { naturalWidth: w, naturalHeight: h } = event.target; if (w && h) this.ratio = w / h; }}><div class="desktop-agent-marks" style=${whole}>${renderActionMarks(marks, { aspect: this.ratio, demo: false })}</div>`,
        }) : html`<p class="cr-hint">${t(this.state === 'locked' ? 'desktop.state_lockedLinux' : 'desktop.agentObserveWaiting')}</p>`}
        ${this.isFullscreen ? nothing : this.renderStatus()}
      </section>
    </div>`;
  }
}

if (!customElements.get('cr-desktop-agent-view')) customElements.define('cr-desktop-agent-view', CrDesktopAgentView);
