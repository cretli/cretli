import { html, nothing } from 'lit';
import { navigateSpa } from '../../../../app/appShell/spaNavigationBridge.js';
import { t } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import '../../../../components/ui/index.js';
import { crConfirm } from '../../../../lib/crDialogs.js';
import { buildDesktopWidgetModel, FULL_DESKTOP_REGION, desktopCropPoint, desktopSelection } from '../../../../../lib/chat-widgets/types/desktop.js';
import { DesktopViewHost } from '../../../devices/desktopViewHost.js';
import { POINTER_STORAGE_KEY, QUALITY_PRESETS, saveSetting } from '../../../devices/desktopPanelConstants.js';
import { desktopErrorText, renderDesktopSession, renderQualityControl } from '../../../devices/desktopPanelView.js';
import { renderSessionButtons } from '../../../devices/remoteDock.js';
import { DesktopWidgetSession } from './desktopWidgetSession.js';

const BLOCKED = new Set(['widgetDisabled', 'widgetWindows', 'widgetOwner', 'widgetOther']);
/** Already said by the status line under the picture. */
const QUIET = new Set(['', 'widgetLive', 'widgetControlling']);

/** The Desktop tab's controls on a chat card, plus a crop. Connects and controls only on request. */
export class CrDesktopWidget extends DesktopViewHost {
  static properties = { props: { attribute: false }, live: { type: Boolean }, region: { state: true }, selecting: { state: true } };
  constructor() {
    super(); this.props = { title: '' }; this.live = true;
    this.region = null; this.selecting = false; this.frame = null; this.drag = null; this.selection = null;
    this.session = new DesktopWidgetSession({
      request: async (action, body) => {
        const response = await cretliApiFetch(`/api/desktop/${action}`, body === undefined ? { cache: 'no-store' }
          : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), keepalive: action === 'stop' });
        const data = await response.json();
        if (!response.ok) throw new Error(response.status === 403 ? 'forbidden' : data.error || 'network');
        return data;
      },
      openSocket: () => { const url = new URL('ws-desktop', document.baseURI); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; return new WebSocket(url); },
      confirm: () => crConfirm(t('desktop.widgetConfirm')),
      changed: () => this.requestUpdate(),
      gate: () => this.cancelGesture(),
      clear: () => {
        this.frame?.close(); this.frame = null; this.hasPicture = false; this.selecting = false; this.keyboard = false;
        this.stats = null; this.frameTimes = []; this.cancelGesture(); this.requestUpdate();
      },
      paint: async (blob, current) => {
        const frame = await createImageBitmap(blob);
        if (!current()) { frame.close(); return; }
        this.frame?.close(); this.frame = frame; this.hasPicture = true;
        this.latency = this.session.latency; this.serverStats = this.session.serverStats;
        this.noteArrival(); this.recordStats(0, blob.size);
        await this.updateComplete; this.draw();
      },
    });
    this.restartFrames();
    this.onVisibility = () => this.session.visibility(!document.hidden);
    this.onPageHide = () => this.session.visibility(false);
  }
  connectedCallback() {
    super.connectedCallback();
    // Loaded with the card, not with the module: the stylesheet belongs to the Devices panel.
    void import('../../../devices/desktop-panel.scss');
    this.session.setActive(this.live); this.session.visibility(!document.hidden);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pagehide', this.onPageHide);
    // Full screen may move the card itself out of the viewport; it is in use all the same.
    this.observer = new IntersectionObserver((entries) => { this.onScreen = Boolean(entries.at(-1)?.isIntersecting); this.session.intersection(this.onScreen || this.isFullscreen); });
    this.observer.observe(this);
    this.statsTimer = setInterval(() => { if (this.session.id) this.refreshStats(); }, 1000);
    void this.session.load();
  }
  disconnectedCallback() {
    this.observer?.disconnect(); clearInterval(this.statsTimer); clearTimeout(this.moveTimer); this.moveTimer = null;
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('pagehide', this.onPageHide);
    this.session.dispose(); super.disconnectedCallback();
  }
  updated(changed) {
    super.updated(changed);
    if (changed.has('live')) this.session.setActive(this.live);
    if (changed.has('isFullscreen') && this.onScreen === false) this.session.intersection(this.isFullscreen);
    if (changed.has('props')) {
      const key = JSON.stringify(buildDesktopWidgetModel(this.props));
      if (key !== this.propsKey) { this.propsKey = key; this.setCrop(buildDesktopWidgetModel(this.props).region); }
    }
    this.draw();
  }

  /* ---------- What the shared Desktop view reads ---------- */

  get sessionId() { return this.session.id; }
  get epoch() { return this.session.epoch; }
  get status() { return this.session.status; }
  get control() { return this.session.control; }
  get busy() { return this.session.busy || this.session.switching || (!this.session.control && !this.session.canInteract); }
  get connState() { return this.session.blocked ? 'locked' : this.session.frameAvailable ? 'live' : 'connecting'; }
  get secureDesktop() { return this.session.secureDesktop; }
  get monitors() { return this.session.monitors; }
  get monitor() { return this.session.monitor; }
  get displayBusy() { return this.session.switching; }
  get streamReady() { return this.session.ready; }
  get stream() { return this.session.ws; }
  effectiveFormat() { return 'jpeg'; }
  enqueue(action, payload) { this.session.touch(); return this.session.request(action, payload); }
  sendNow(event) { this.session.input(event.type === 'pointer' ? { ...event, ...desktopCropPoint(this.region || FULL_DESKTOP_REGION, event.x, event.y) } : event); }
  restartFrames() { this.session.setSettings({ fps: this.fps === 'auto' ? 0 : Number(this.fps), ...QUALITY_PRESETS[this.quality] }); }
  handleInputError(code) {
    if (code === 'clipboard-failed' || code === 'desktop-unavailable') { this.error = code; return; }
    this.session.stop(this.session.errorMessage(new Error(code)));
  }
  async toggleControl() {
    if (this.control) { this.keyboard = false; await this.session.disableControl(); }
    else await this.session.enableControl();
    this.gestures.enabled = this.control; this.requestUpdate();
  }
  async toggleCursor() {
    this.hideCursor = !this.hideCursor;
    saveSetting(POINTER_STORAGE_KEY, this.hideCursor ? 'hidden' : 'shown');
    this.session.hideCursor = this.hideCursor;
    if (this.session.id) await this.session.restart();
  }
  async setMonitor(monitor) {
    if (await this.session.setMonitor(monitor)) { this.gestures.fit(); this.setCrop({ ...FULL_DESKTOP_REGION }); }
  }

  /* ---------- Crop ---------- */

  cancelGesture() {
    this.drag = null; this.pointerId = null; this.selection = null;
    clearTimeout(this.moveTimer); this.moveTimer = null; this.nextMove = null;
    if (!this.gestures) return;
    this.releaseInput(); this.gestures.enabled = this.session.control;
  }
  setCrop(region, selecting = false) { this.cancelGesture(); if (selecting) this.gestures.fit(); this.region = region; this.selecting = selecting; }
  /** The agent's region is a part of the whole desktop, so a picked monitor is left first. */
  async restore() {
    if (this.monitor && !await this.session.setMonitor('')) return;
    this.gestures.fit(); this.setCrop(buildDesktopWidgetModel(this.props).region);
  }
  draw() {
    const canvas = /** @type {HTMLCanvasElement | null} */ (this.querySelector('canvas')), f = this.frame;
    if (!canvas || !f) return;
    const r = this.selecting ? FULL_DESKTOP_REGION : this.region || FULL_DESKTOP_REGION;
    const width = Math.max(1, Math.round(f.width * r.w)), height = Math.max(1, Math.round(f.height * r.h));
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; this.aspect = width / height; }
    canvas.getContext('2d').drawImage(f, f.width * r.x, f.height * r.y, f.width * r.w, f.height * r.h, 0, 0, width, height);
  }
  get scrollsPage() { return !this.selecting && super.scrollsPage; }
  pointer(event, action) {
    this.session.touch();
    if (!this.selecting) { super.pointer(event, action); return; }
    event.preventDefault();
    const point = this.gestures.normalize(event.clientX, event.clientY);
    if (action === 'down') {
      if (event.button !== 0 || !event.isPrimary || !this.session.canInteract) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      this.drag = point; this.pointerId = event.pointerId; this.selection = desktopSelection(point, point);
    } else if (this.drag && event.pointerId === this.pointerId) {
      if (action === 'move') this.selection = desktopSelection(this.drag, point);
      else this.setCrop(desktopSelection(this.drag, point));
    }
    this.requestUpdate();
  }
  renderCropTools() {
    const button = (label, icon, action, active = false) => html`<cr-icon-button ?data-active=${active} aria-label=${t(label)} title=${t(label)} @click=${action}><span class=${`mdi ${icon}`}></span></cr-icon-button>`;
    return html`${renderQualityControl(/** @type {any} */ (this))}
      <span class="desktop-divider" aria-hidden="true"></span>
      <div class="desktop-toolbar-group" role="group" aria-label=${t('desktop.widgetSelect')}>
        ${button('desktop.widgetSelect', 'mdi-crop', () => this.setCrop(this.region, !this.selecting), this.selecting)}
        ${button('desktop.widgetFull', 'mdi-monitor', () => this.setCrop({ ...FULL_DESKTOP_REGION }))}
        ${button('desktop.widgetRestore', 'mdi-restore', () => void this.restore())}
      </div>`;
  }
  render() {
    const s = this.session, r = this.selection, view = /** @type {any} */ (this);
    const offer = Boolean(s.id) || (this.live && !BLOCKED.has(s.message));
    return html`<section class="remote-panel remote-card">
      <div class="desktop-header"><strong class="remote-title">${this.props.title}</strong>
        ${offer ? renderSessionButtons({
          connected: Boolean(s.id), control: s.control, connectLabel: t(s.id ? 'desktop.stop' : 'desktop.widgetConnect'),
          connectDisabled: s.busy && !s.id, onConnect: () => (s.id ? s.stop() : s.connect()),
          controlDisabled: this.busy, onControl: () => this.toggleControl(),
        }) : nothing}
        <cr-icon-button aria-label=${t('desktop.widgetDevices')} title=${t('desktop.widgetDevices')} @click=${() => { s.stop(); navigateSpa({ panel: 'desktop' }, { explicit: true }); }}><span class="mdi mdi-open-in-new"></span></cr-icon-button>
      </div>
      ${QUIET.has(s.message) ? nothing : html`<p role="status" class="cr-status">${t(`desktop.${s.message}`)}</p>`}
      ${this.error ? html`<p role="alert" class="cr-status" data-tone="error">${desktopErrorText(this.error)}</p>` : nothing}
      ${this.notice ? html`<p role="status" class="cr-status" data-tone="success">${this.notice}</p>` : nothing}
      ${s.message === 'widgetDisabled' ? html`<a href="https://github.com/cretli/cretli/blob/next/2026-10-25/docs/desktop-preview.md" target="_blank" rel="noopener">${t('desktop.widgetDocs')}</a>` : nothing}
      ${this.selecting ? html`<p class="cr-hint">${t('desktop.widgetSelecting')}</p>` : nothing}
      ${s.id ? renderDesktopSession(view, {
        tools: this.renderCropTools(),
        marks: this.selecting && r ? html`<div class="remote-selection" style=${`left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`}></div>` : nothing,
      }) : nothing}
    </section>`;
  }
}
if (!customElements.get('cr-desktop-widget')) customElements.define('cr-desktop-widget', CrDesktopWidget);
