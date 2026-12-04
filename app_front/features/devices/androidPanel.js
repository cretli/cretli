import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/index.js';
import { AndroidState } from './androidState.js';
import './android-panel.scss';
import './playPanel.js';

class CrAndroidPanel extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() {
    super(); this.workspace = '';
    this.state = new AndroidState({ request: cretliApiFetch, changed: () => this.requestUpdate() });
    this.onLanguage = () => this.requestUpdate();
  }
  createRenderRoot() { return this; }
  connectedCallback() { super.connectedCallback(); window.addEventListener('cr-lang-changed', this.onLanguage); }
  disconnectedCallback() { super.disconnectedCallback(); this.state.dispose(); window.removeEventListener('cr-lang-changed', this.onLanguage); }
  willUpdate(changed) { if (changed.has('workspace')) void this.state.setWorkspace(this.workspace); }
  render() {
    const s = this.state;
    return html`<section class="android-panel" aria-label=${t('android.title')} aria-busy=${s.busy ? 'true' : 'false'}>
      <div class="devices-header"><h3 class="cr-section-title">${t('android.title')}</h3><span class="devices-spacer"></span>
        <cr-bar-button data-android-refresh ?disabled=${s.busy || !this.workspace} @click=${() => s.refresh()}>${t('devices.refresh')}</cr-bar-button></div>
      <p class="cr-hint">${t('android.intro')}</p>
      <p class="cr-hint">${t('android.project')}: <span class="android-project">${this.workspace || t('android.noWorkspace')}</span></p>
      ${s.error ? html`<p role="alert" class="cr-status" data-tone="error">${t('android.error', { code: s.error })}</p>` : nothing}
      ${this.workspace && !s.loaded ? html`<p role="status" class="cr-hint">${t('devices.loading')}</p>` : nothing}
      ${s.loaded && !s.devices.length && !s.error ? html`<p role="status" class="cr-hint" data-android-empty>${t('android.empty')}</p>` : nothing}
      <div class="cr-field"><label class="cr-field-label" for="android-device">${t('android.device')}</label>
        <cr-bar-select id="android-device" aria-label=${t('android.device')} .value=${s.serial}
          .options=${s.devices.map((d) => ({ value: d.serial, label: `${d.model} · ${d.serial}` }))}
          ?disabled=${s.busy || !s.devices.length} @cr-change=${(event) => s.select(event.detail.value)}></cr-bar-select></div>
      <div class="devices-actions"><cr-bar-button data-android-screenshot variant="primary" ?disabled=${s.busy || !s.serial} @click=${() => s.screenshot()}>${t('android.screenshot')}</cr-bar-button></div>
      ${s.busy ? html`<p role="status" class="cr-status">${t('android.working')}</p>` : nothing}
      ${s.image ? html`<figure class="android-capture"><figcaption>${t('android.captured', { time: s.capturedAt, serial: s.serial })}</figcaption>
        <img src=${s.image} alt=${t('android.screenAlt', { serial: s.serial })}></figure>` : nothing}
      <p class="cr-hint">${t('android.tasksHint')}</p>
      <cr-play-panel .workspace=${this.workspace}></cr-play-panel>
    </section>`;
  }
}
if (!customElements.get('cr-android-panel')) customElements.define('cr-android-panel', CrAndroidPanel);
export { CrAndroidPanel };
