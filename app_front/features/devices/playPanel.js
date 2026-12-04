import { LitElement, html, nothing } from 'lit';
import '../../components/ui/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { t } from '../../i18n/index.js';
import { PlayState } from './playState.js';

export class CrPlayPanel extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() { super(); this.workspace = ''; this.s = new PlayState({ request: cretliApiFetch, changed: () => this.requestUpdate() }); }
  createRenderRoot() { return this; }
  willUpdate(changes) { if (changes.has('workspace')) { for (const field of this.querySelectorAll('cr-bar-input, cr-bar-textarea, input')) /** @type {any} */ (field).value = ''; void this.s.setWorkspace(this.workspace); } }
  value(name) { return /** @type {any} */ (this.querySelector(`[name="${name}"]`))?.value || ''; }
  field(name, label, type = 'text') { return html`<label class="cr-field"><span class="cr-field-label">${label}</span><cr-bar-input name=${name} type=${type} autocomplete="off"></cr-bar-input></label>`; }
  async action(name, body) {
    const workspace = this.workspace;
    const result = await this.s.call(name, body);
    if (workspace !== this.workspace) return;
    for (const field of this.querySelectorAll('[type=password]')) /** @type {any} */ (field).value = '';
    if (result?.authorizationUrl) window.location.assign(result.authorizationUrl);
    else if (result && !['prepare', 'submit', 'catalog'].includes(name)) await this.s.call('status');
  }
  async signing() {
    const file = /** @type {HTMLInputElement} */ (this.querySelector('[name=keystore]'))?.files?.[0];
    if (!file || file.size > 1048576) { this.s.error = t('devices.play.keystoreRequired'); this.requestUpdate(); return; }
    const workspace = this.workspace;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (workspace !== this.workspace) return;
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
    const body = { keystore: btoa(binary), alias: this.value('alias'), storePassword: this.value('storePassword'), keyPassword: this.value('keyPassword') };
    /** @type {HTMLInputElement} */ (this.querySelector('[name=keystore]')).value = '';
    await this.action('signing', body);
  }
  render() {
    const s = this.s, r = s.status.release, disabled = s.busy || !this.workspace;
    return html`<section class="cr-card cr-form" aria-label=${t('devices.play.aria')} aria-busy=${s.busy}>
      <h3 class="cr-section-title">${t('devices.play.title')}</h3>
      <p class="cr-hint">${t('devices.play.intro')}</p>
      <p role="status">${s.status.state || t(s.status.connected ? 'devices.play.stateConnected' : s.status.configured ? 'devices.play.stateConfigured' : 'devices.play.stateNone')} · ${t('devices.play.signing', { state: t(s.status.signingConfigured ? 'devices.play.signingConfigured' : 'devices.play.signingMissing') })}</p>
      ${s.status.fingerprint ? html`<p>${t('devices.play.fingerprint', { value: s.status.fingerprint })}</p>` : nothing}
      <cr-bar-button ?disabled=${disabled} @click=${() => s.call('status')}>${t('devices.play.refresh')}</cr-bar-button>
      <cr-collapsible><span slot="heading">${t('devices.play.oauthHeading')}</span>
        ${this.field('clientId', t('devices.play.clientId'))}${this.field('clientSecret', t('devices.play.clientSecret'), 'password')}${this.field('redirectUri', t('devices.play.redirectUri'))}
        <cr-bar-button ?disabled=${disabled} @click=${() => this.action('oauth/configure', { clientId: this.value('clientId'), clientSecret: this.value('clientSecret'), redirectUri: this.value('redirectUri') })}>${t('devices.play.oauthSave')}</cr-bar-button>
      </cr-collapsible>
      <cr-bar-button ?disabled=${disabled || !s.status.configured} @click=${() => this.action('oauth/connect', {})}>${t('devices.play.connect')}</cr-bar-button>
      <cr-bar-button ?disabled=${disabled || !s.status.connected} @click=${() => this.action('oauth/disconnect', {})}>${t('devices.play.disconnect')}</cr-bar-button>
      <cr-collapsible><span slot="heading">${t('devices.play.keyHeading')}</span>
        <label class="cr-field">${t('devices.play.keystore')}<input name="keystore" type="file" accept=".jks,.keystore,.p12"></label>
        ${this.field('alias', t('devices.play.alias'))}${this.field('storePassword', t('devices.play.storePassword'), 'password')}${this.field('keyPassword', t('devices.play.keyPassword'), 'password')}
        <cr-bar-button ?disabled=${disabled} @click=${() => this.signing()}>${t('devices.play.keySave')}</cr-bar-button>
      </cr-collapsible>
      ${this.field('packageName', t('devices.play.packageName'))}<cr-bar-button ?disabled=${disabled || !s.status.connected} @click=${() => this.action('catalog', { packageName: this.value('packageName') })}>${t('devices.play.catalog')}</cr-bar-button>
      ${s.status.catalog ? html`<pre>${JSON.stringify(s.status.catalog, null, 2)}</pre>` : nothing}
      ${this.field('versionCode', t('devices.play.versionCode'), 'number')}${this.field('versionName', t('devices.play.versionName'))}${this.field('uploadCertificate', t('devices.play.uploadCertificate'))}
      <label class="cr-field">${t('devices.play.notesPl')}<cr-bar-textarea name="pl"></cr-bar-textarea></label>
      <label class="cr-field">${t('devices.play.notesEn')}<cr-bar-textarea name="en"></cr-bar-textarea></label>
      <cr-bar-button ?disabled=${disabled || !s.status.connected || !s.status.signingConfigured} @click=${() => this.action('prepare', { packageName: this.value('packageName'), versionCode: Number(this.value('versionCode')), versionName: this.value('versionName'), uploadCertificate: this.value('uploadCertificate'), notes: { 'pl-PL': this.value('pl'), 'en-US': this.value('en') } })}>${t('devices.play.prepare')}</cr-bar-button>
      ${s.busy ? html`<p role="status">${t('devices.play.working')}</p>` : nothing}
      ${s.error ? html`<p role="alert" data-tone="error">${s.error}</p>` : nothing}
      ${r ? html`<div class="cr-card" data-play-review><h4>${t('devices.play.reviewTitle')}</h4><dl>
        <dt>${t('devices.play.colState')}</dt><dd>${r.state}</dd><dt>${t('devices.play.colPackage')}</dt><dd>${r.packageName}</dd><dt>${t('devices.play.colVersion')}</dt><dd>${r.versionName} (${r.versionCode})</dd><dt>${t('devices.play.colHash')}</dt><dd>${r.hash}</dd><dt>${t('devices.play.colCertificate')}</dt><dd>${r.fingerprint}</dd><dt>${t('devices.play.colCompared')}</dt><dd>${t(r.certificateCompared ? 'devices.play.comparedYes' : 'devices.play.comparedNo')}</dd><dt>${t('devices.play.colTrack')}</dt><dd>${t('devices.play.trackValue')}</dd></dl>
        <p>${t('devices.play.notesLinePl', { text: r.notes?.['pl-PL'] || '' })}</p><p>${t('devices.play.notesLineEn', { text: r.notes?.['en-US'] || '' })}</p>
        <p class="cr-hint">${t('devices.play.commitHint')}</p>
        <cr-bar-button ?disabled=${disabled} @click=${() => this.action('reconcile', { id: r.id, confirmation: this.value('confirmation') })}>${t('devices.play.reconcile')}</cr-bar-button>
        ${this.field('confirmation', t('devices.play.confirmation'))}
        <cr-bar-button variant="primary" ?disabled=${disabled || r.state !== 'ready'} @click=${() => this.action('submit', { id: r.id, hash: r.hash, packageName: r.packageName, versionCode: r.versionCode, target: 'production', confirm: this.value('confirmation') })}>${t('devices.play.submit')}</cr-bar-button>
      </div>` : nothing}
    </section>`;
  }
}
if (!customElements.get('cr-play-panel')) customElements.define('cr-play-panel', CrPlayPanel);
