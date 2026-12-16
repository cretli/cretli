import { LitElement, css, html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import { cretliApiFetch } from '../../../../lib/cretliApiRequest.js';
import { AndroidLiveState } from '../../../devices/androidLive.js';
import '../../../../components/ui/index.js';

/** A reference card: viewing never reserves a device, every input needs explicit control. */
export class CrAndroidWidget extends LitElement {
  static properties = { serial: { type: String }, chatId: { type: String }, state: { type: String }, expanded: { state: true } };
  static styles = css`
    :host { display: block; min-width: 0; color: var(--cr-text); }
    .toolbar { display: flex; flex-wrap: wrap; gap: var(--cr-space-2); margin-bottom: var(--cr-space-2); }
    .screen { display: flex; justify-content: center; max-height: 60vh; overflow: hidden; background: var(--cr-bg); }
    .viewport { position: relative; max-width: 100%; min-width: 0; }
    .viewport.control { touch-action: none; }
    img { display: block; max-width: 100%; max-height: 60vh; object-fit: contain; user-select: none; }
    .status { font-size: var(--cr-font-size-sm); overflow-wrap: anywhere; }
    cr-dialog img { max-height: 70vh; }
    :host(:fullscreen) { background: var(--cr-bg); padding: var(--cr-space-3); overflow: auto; }
    @media (max-width: 480px) { cr-bar-button::part(control) { min-height: 2.75rem; } }
  `;
  constructor() {
    super(); this.serial = ''; this.chatId = ''; this.state = 'live'; this.expanded = false;
    this.live = new AndroidLiveState({ request: cretliApiFetch, changed: () => this.requestUpdate() });
    // Resolve the workspace from the card's chat on every request, never from global selection.
    this.live.url = (path, chatId = this.chatId) => `/api/devices/android/${path}?chatId=${encodeURIComponent(chatId)}`;
    this.live.mode = 'observe';
    this.live.bounds = () => this.renderRoot.querySelector('.viewport')?.getBoundingClientRect() || { left: 0, top: 0, width: 1, height: 1 };
    this.still = ''; this.captureSequence = 0;
    this.onVisibility = () => { if (document.hidden) this.stop(); };
    this.onLanguage = () => this.requestUpdate();
  }
  connectedCallback() {
    super.connectedCallback();
    document.addEventListener('visibilitychange', this.onVisibility);
    window.addEventListener('cr-lang-changed', this.onLanguage);
    this.visibility = new IntersectionObserver(entries => { if (!entries[0]?.isIntersecting) this.stop(); });
    this.visibility.observe(this);
    // Observe composed ancestors too: chat tabs and widget hosts can hide without detaching.
    this.hiddenObserver = new MutationObserver(() => { if (!this.getClientRects().length || this.composedHidden()) this.stop(); });
    let node = /** @type {Node | null} */ (this);
    while (node) {
      if (node instanceof Element) this.hiddenObserver.observe(node, { attributes: true, attributeFilter: ['hidden', 'class', 'style', 'inert'] });
      node = node.parentNode || (node instanceof ShadowRoot ? node.host : null);
    }
  }
  composedHidden() {
    let node = /** @type {Node | null} */ (this);
    while (node) {
      if (node instanceof HTMLElement && (node.hidden || node.inert)) return true;
      node = node.parentNode || (node instanceof ShadowRoot ? node.host : null);
    }
    return false;
  }
  willUpdate(changed) {
    if (changed.has('serial') || changed.has('chatId') || (changed.has('state') && this.state !== 'live')) this.stop();
    this.live.serial = this.serial;
    this.live.workspace = this.chatId;
  }
  disconnectedCallback() {
    this.stop(); this.visibility?.disconnect(); this.hiddenObserver?.disconnect();
    document.removeEventListener('visibilitychange', this.onVisibility);
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    super.disconnectedCallback();
  }
  stop() {
    this.captureSequence++;
    this.captureAbort?.abort();
    void this.live.stopLive(); this.live.mode = 'observe';
    if (this.still) URL.revokeObjectURL(this.still);
    this.still = ''; this.requestUpdate();
  }
  get active() { return this.state === 'live' && !document.hidden && !this.composedHidden(); }
  async refresh() {
    if (!this.active) return;
    const seq = ++this.captureSequence;
    this.captureAbort?.abort(); this.captureAbort = new AbortController();
    try {
      const response = await this.live.call('screenshot', { serial: this.serial }, { signal: this.captureAbort.signal });
      const blob = await response.blob();
      if (seq !== this.captureSequence || !this.active) return;
      if (this.still) URL.revokeObjectURL(this.still);
      this.still = URL.createObjectURL(blob); this.live.error = ''; this.requestUpdate();
    } catch (error) { if (seq === this.captureSequence) { this.live.error = error.message; this.requestUpdate(); } }
  }
  pointer(event, action) {
    if (!this.active || !this.live.control) return;
    event.preventDefault();
    if (action === 'down') event.currentTarget.setPointerCapture(event.pointerId);
    this.live.gestures[action](event);
  }
  fullscreen() {
    if (document.fullscreenEnabled) void this.requestFullscreen().catch(() => { this.expanded = true; });
    else this.expanded = true;
  }
  renderScreen() {
    const v = this.live, image = v.image || this.still;
    return html`<div class="screen"><div class="viewport ${v.control ? 'control' : ''}"
      @pointerdown=${e => this.pointer(e, 'down')} @pointermove=${e => this.pointer(e, 'move')} @pointerup=${e => this.pointer(e, 'up')} @pointercancel=${() => v.gestures.cancel()}>
      ${image ? html`<img src=${image} draggable="false" alt=${t('android.screenAlt', { serial: this.serial })}>` : nothing}</div></div>`;
  }
  renderControls() {
    const v = this.live;
    return v.control ? html`<div class="toolbar" data-android-card-navigation>
      ${[4, 3, 187].map((code, index) => html`<cr-bar-button @click=${() => v.sendInput({ type: 'key', code })}>${t(['android.back', 'android.home', 'android.recent'][index])}</cr-bar-button>`)}
      <cr-bar-input aria-label=${t('android.text')} maxlength="512" @keydown=${e => { if (e.key === 'Enter') { v.sendText(e.target.value); e.target.value = ''; } }}></cr-bar-input>
    </div>` : nothing;
  }
  render() {
    const v = this.live, disabled = this.state !== 'live';
    return html`<strong>${t('android.liveTitle')} · ${this.serial}</strong>
      <p class="status" role="status">${t(v.control ? 'androidLiveCard.humanControl' : 'androidLiveCard.observation')}</p>
      <div class="toolbar">
        <cr-bar-button data-android-card-refresh ?disabled=${disabled} @click=${() => this.refresh()}>${t(this.still ? 'devices.refresh' : 'android.screenshot')}</cr-bar-button>
        <cr-bar-button data-android-card-live ?disabled=${disabled} @click=${() => { if (!this.active) return; if (v.connected || v.connecting) this.stop(); else { v.mode = 'observe'; void v.connect(); } }}>${t(v.connected || v.connecting ? 'android.disconnect' : 'android.connect')}</cr-bar-button>
        <cr-bar-button data-android-card-control ?disabled=${disabled || v.connecting} @click=${() => { if (!this.active) return; if (v.control) this.stop(); else void v.requestControl(); }}>${t(v.control ? 'android.controlOff' : 'androidLiveCard.takeControl')}</cr-bar-button>
        <cr-bar-button data-android-card-exit-fullscreen @click=${() => { if (document.fullscreenElement) void document.exitFullscreen(); else this.expanded = false; }}>${t('desktop.exitFullscreen')}</cr-bar-button>
        <cr-bar-button data-android-card-fullscreen ?disabled=${disabled} @click=${() => this.fullscreen()}>${t('desktop.fullscreen')}</cr-bar-button>
      </div>
      ${v.error ? html`<p role="alert" class="status">${t('android.error', { code: v.error })}</p>` : nothing}
      ${v.connecting ? html`<p role="status">${t('android.connecting')}</p>` : nothing}
      ${this.expanded ? nothing : this.renderScreen()}
      ${this.expanded ? nothing : this.renderControls()}
      <cr-dialog ?open=${this.expanded} .heading=${t('android.liveTitle')} @cr-dialog-close=${() => { this.expanded = false; }}>${this.expanded ? html`${this.renderScreen()}${this.renderControls()}` : nothing}</cr-dialog>`;
  }
}
if (!customElements.get('cr-android-widget')) customElements.define('cr-android-widget', CrAndroidWidget);
export function renderAndroidWidget(item) {
  return html`<cr-android-widget .serial=${item.props.serial} .chatId=${item.chatId} .state=${item.state}></cr-android-widget>`;
}
