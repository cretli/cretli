import { LitElement, html, css, nothing } from 'lit';
import { navigateSpa } from '../../../../app/appShell/spaNavigationBridge.js';
import { t } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { buildDesktopWidgetModel, FULL_DESKTOP_REGION, desktopCropPoint, desktopSelection } from '../../../../../lib/chat-widgets/types/desktop.js';
import { DesktopWidgetSession } from './desktopWidgetSession.js';

export class CrDesktopWidget extends LitElement {
  static properties = { props: { attribute: false }, live: { type: Boolean }, region: { state: true }, selecting: { state: true } };
  static styles = css`
    :host { display: block; min-width: 0; }
    .actions { display: flex; flex-wrap: wrap; gap: .5rem; margin: .5rem 0; }
    button, a { font: inherit; }
    button { min-height: 2.75rem; cursor: pointer; }
    canvas { display: block; width: 100%; touch-action: none; background: #111; }
    .preview { position: relative; }
    .selection { position: absolute; border: 2px solid #fff; background: #2489cf44; pointer-events: none; box-sizing: border-box; }
    p { margin: .5rem 0; }
  `;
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
      confirm: () => window.confirm(t('desktop.widgetConfirm')),
      changed: () => this.requestUpdate(),
      clear: () => { this.frame?.close(); this.frame = null; this.selecting = false; this.cancelGesture(); this.requestUpdate(); },
      paint: async (blob, current) => {
        const frame = await createImageBitmap(blob);
        if (!current()) { frame.close(); return; }
        this.frame?.close(); this.frame = frame;
        await this.updateComplete; this.draw();
      },
    });
    this.onVisibility = () => this.session.visibility(!document.hidden);
    this.onPageHide = () => this.session.visibility(false);
  }
  connectedCallback() {
    super.connectedCallback();
    this.session.setActive(this.live); this.session.visibility(!document.hidden);
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('pagehide', this.onPageHide);
    this.observer = new IntersectionObserver(([entry]) => this.session.intersection(entry.isIntersecting));
    this.observer.observe(this);
    void this.session.load();
  }
  disconnectedCallback() {
    this.observer?.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('pagehide', this.onPageHide);
    this.session.dispose(); super.disconnectedCallback();
  }
  updated(changed) {
    if (changed.has('live')) this.session.setActive(this.live);
    if (changed.has('props')) {
      const key = JSON.stringify(buildDesktopWidgetModel(this.props));
      if (key !== this.propsKey) { this.propsKey = key; this.restore(); }
    }
    if (this.drag && this.gesture && this.gesture.epoch !== this.session.frameEpoch) this.cancelGesture();
    this.draw();
  }
  cancelGesture() { this.drag = null; this.pointerId = null; this.selection = null; this.gesture = null; }
  setCrop(region, selecting = false) { this.cancelGesture(); this.region = region; this.selecting = selecting; }
  restore() { this.setCrop(buildDesktopWidgetModel(this.props).region); }
  draw() {
    const canvas = this.shadowRoot?.querySelector('canvas'), f = this.frame;
    if (!canvas || !f) return;
    const r = this.selecting ? FULL_DESKTOP_REGION : this.region || FULL_DESKTOP_REGION;
    canvas.width = Math.max(1, Math.round(f.width * r.w)); canvas.height = Math.max(1, Math.round(f.height * r.h));
    canvas.getContext('2d').drawImage(f, f.width * r.x, f.height * r.y, f.width * r.w, f.height * r.h, 0, 0, canvas.width, canvas.height);
  }
  point(event) {
    const b = event.currentTarget.getBoundingClientRect();
    return { x: Math.max(0, Math.min(1, (event.clientX - b.left) / b.width)), y: Math.max(0, Math.min(1, (event.clientY - b.top) / b.height)) };
  }
  pointerDown(event) {
    if (event.button !== 0 || !event.isPrimary || !this.session.canInteract) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    this.drag = this.point(event); this.pointerId = event.pointerId; this.gesture = this.session.beginGesture();
    if (this.selecting) { this.selection = desktopSelection(this.drag, this.drag); this.requestUpdate(); }
  }
  pointerMove(event) {
    if (this.selecting && this.drag && event.pointerId === this.pointerId) { this.selection = desktopSelection(this.drag, this.point(event)); this.requestUpdate(); }
  }
  pointerUp(event) {
    if (!this.drag || event.pointerId !== this.pointerId) return;
    const end = this.point(event);
    if (this.selecting) { this.setCrop(desktopSelection(this.drag, end)); }
    else if (Math.hypot(end.x - this.drag.x, end.y - this.drag.y) < .03) this.session.tap(desktopCropPoint(this.region || FULL_DESKTOP_REGION, end.x, end.y), this.gesture);
    this.drag = null; this.gesture = null;
  }
  render() {
    const s = this.session, r = this.selection;
    const blocked = ['widgetDisabled', 'widgetWindows', 'widgetOwner', 'widgetOther'].includes(s.message);
    return html`<strong>${this.props.title}</strong>
      <p role="status">${s.message ? t(`desktop.${s.message}`) : nothing}</p>
      ${s.message === 'widgetDisabled' ? html`<a href="https://github.com/cretli/cretli/blob/next/2026-10-25/docs/desktop-preview.md" target="_blank" rel="noopener">${t('desktop.widgetDocs')}</a>` : nothing}
      <div class="actions">
        ${!s.id ? !blocked && this.live ? html`<button ?disabled=${s.busy} @click=${() => s.connect()}>${t('desktop.widgetConnect')}</button>` : nothing
          : html`<button @click=${() => s.stop()}>${t('desktop.widgetDisconnect')}</button>
          <button ?disabled=${s.control || !s.canInteract} @click=${() => s.enableControl()}>${t('desktop.widgetControl')}</button>`}
        <a href="/devices" @click=${(event) => { event.preventDefault(); s.stop(); navigateSpa({ panel: 'devices' }, { explicit: true }); }}>${t('desktop.widgetDevices')}</a>
      </div>
      ${s.id ? html`<div class="actions">
        <button @click=${() => { this.setCrop({ ...FULL_DESKTOP_REGION }); }}>${t('desktop.widgetFull')}</button>
        <button @click=${() => { this.setCrop(this.region, true); }}>${t('desktop.widgetSelect')}</button>
        <button @click=${() => this.restore()}>${t('desktop.widgetRestore')}</button>
      </div>${this.selecting ? html`<p>${t('desktop.widgetSelecting')}</p>` : nothing}
      <div class="preview"><canvas aria-label=${t('desktop.widgetPreview')}
        @pointerdown=${this.pointerDown} @pointermove=${this.pointerMove} @pointerup=${this.pointerUp}
        @pointercancel=${() => { this.cancelGesture(); this.requestUpdate(); }}></canvas>
        ${this.selecting && r ? html`<div class="selection" style=${`left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%`}></div>` : nothing}</div>` : nothing}`;
  }
}
if (!customElements.get('cr-desktop-widget')) customElements.define('cr-desktop-widget', CrDesktopWidget);
