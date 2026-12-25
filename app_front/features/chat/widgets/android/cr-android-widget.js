import { html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import '../../../../components/ui/index.js';
import { AndroidViewHost, renderAndroidButtons, renderAndroidSession } from '../../../devices/androidLiveView.js';

/** A reference card: viewing never reserves a device, every input needs explicit control. */
export class CrAndroidWidget extends AndroidViewHost {
  static properties = { serial: { type: String }, chatId: { type: String }, state: { type: String } };
  constructor() {
    super(); this.serial = ''; this.chatId = ''; this.state = 'live';
    // Resolve the workspace from the card's chat on every request, never from global selection.
    this.live.url = (path, chatId = this.chatId) => `/api/devices/android/${path}?chatId=${encodeURIComponent(chatId)}`;
    this.captureSequence = 0;
    this.onVisibility = () => { if (document.hidden) this.stop(); };
  }
  connectedCallback() {
    super.connectedCallback();
    // Loaded with the card, not with the module: the stylesheet belongs to the Devices panel.
    void import('../../../devices/desktop-panel.scss');
    void import('../../../devices/android-live-actions.scss');
    document.addEventListener('visibilitychange', this.onVisibility);
    this.visibility = new IntersectionObserver(entries => { if (!this.isFullscreen && !entries.at(-1)?.isIntersecting) this.stop(); });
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
  get busy() { return !this.active || super.busy; }
  pointer(event, action) { if (this.active) super.pointer(event, action); }
  toggleLive() { if (this.active) super.toggleLive(); }
  render() {
    const v = this.live, disabled = this.state !== 'live';
    return html`<section class="remote-panel remote-card">
      <div class="desktop-header"><strong class="remote-title">${t('android.liveTitle')} · ${this.serial}</strong>
        ${renderAndroidButtons(this, { disabled })}
        <cr-icon-button data-android-card-refresh ?disabled=${disabled || v.connected || v.connecting} aria-label=${t('android.screenshot')} title=${t('android.screenshot')} @click=${() => this.refresh()}><span class="mdi mdi-camera-outline"></span></cr-icon-button>
      </div>
      <p class="cr-hint">${t(v.control ? 'androidLiveCard.humanControl' : 'androidLiveCard.observation')}</p>
      ${v.error ? html`<p role="alert" class="cr-status" data-tone="error">${v.error === 'text-unsupported' ? t('android.textUnsupported') : t('android.error', { code: v.error })}</p>` : nothing}
      ${renderAndroidSession(this)}
    </section>`;
  }
}
if (!customElements.get('cr-android-widget')) customElements.define('cr-android-widget', CrAndroidWidget);
