import '../../components/ui/cr-form-field.js';
import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-dialog.js';
import '../../components/ui/cr-bar-select.js';
import '../../components/ui/cr-bar-button.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { keyOptions, resultTone, sshErrorMessage } from './sshKeys.js';

const headers = { 'Content-Type': 'application/json' };

/**
 * "Check key" dialog: the human picks one key for the host and, when the host
 * sits behind a bastion, one key for the bastion. A fetched host key is shown
 * by fingerprint and written to `cretli-known_hosts` only after the human
 * confirms it; a changed host key has no override here.
 */
class CrKeyTestDialog extends LitElement {
  static properties = {
    host: { state: true }, bastion: { state: true }, keys: { state: true }, candidates: { state: true },
    targetKey: { state: true }, bastionKey: { state: true }, outcome: { state: true }, error: { state: true }, busy: { state: true },
  };

  static styles = css`
    :host { --cr-dialog-max-width:40rem; }
    .form { display:grid; gap:var(--cr-space-2); font-family:var(--cr-font-ui); color:var(--cr-text); }
    .muted { color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); margin:0; overflow-wrap:anywhere; }
    .message { font-size:var(--cr-font-size-sm); margin:0; }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="warning"] { color:var(--cr-warn); }
    .message[data-tone="success"] { color:var(--cr-success); }
    .fp { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); border:1px solid var(--cr-border); border-radius:var(--cr-radius-md); padding:var(--cr-space-2); }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); overflow-wrap:anywhere; }
  `;

  constructor() {
    super();
    this.host = null;
    this.bastion = null;
    this.keys = [];
    this.candidates = { target: [], bastion: [] };
    this.targetKey = '';
    this.bastionKey = '';
    this.outcome = null;
    this.error = '';
    this.busy = false;
  }

  /** @returns {any} */
  dialog() { return this.renderRoot.querySelector('cr-dialog'); }

  /**
   * @param {any} host
   * @param {any} bastion - resolved bastion host or null
   */
  async open(host, bastion) {
    this.host = host;
    this.bastion = bastion;
    this.outcome = null;
    this.error = '';
    this.targetKey = '';
    this.bastionKey = '';
    await this.updateComplete;
    this.dialog()?.show();
    try {
      const [keysRes, candRes] = await Promise.all([
        cretliApiFetch('/api/projects/ssh/keys'),
        cretliApiFetch(`/api/projects/hosts/${encodeURIComponent(host.id)}/key-candidates`),
      ]);
      const body = keysRes.ok ? await keysRes.json() : { keys: [] };
      this.keys = (body.keys || []).filter((k) => k.location?.instance === body.instance);
      this.candidates = candRes.ok ? await candRes.json() : { target: [], bastion: [] };
      this.targetKey = this.candidates.target?.[0] || '';
      this.bastionKey = this.candidates.bastion?.[0] || '';
    } catch { this.error = t('projects.keys.loadError'); }
  }

  /** @param {any} body */
  describeError(body) {
    const { key, vars } = sshErrorMessage(body?.error);
    return `${t(key, vars)}${body?.field ? ` (${body.field})` : ''}`;
  }

  async run() {
    if (this.busy || !this.host) return;
    if (!this.targetKey) { this.error = t('projects.keys.chooseKey'); return; }
    this.busy = true;
    this.error = '';
    this.outcome = null;
    try {
      const res = await cretliApiFetch(`/api/projects/hosts/${encodeURIComponent(this.host.id)}/key-test`, {
        method: 'POST', headers,
        body: JSON.stringify({ keyFingerprint: this.targetKey, ...(this.bastion && this.bastionKey ? { bastionKeyFingerprint: this.bastionKey } : {}) }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return; }
      this.outcome = body;
      if (body.result === 'matched') this.dispatchEvent(new CustomEvent('cr-key-matched', { bubbles: true, composed: true }));
    } catch { this.error = t('projects.keys.testFailed'); } finally { this.busy = false; }
  }

  /** @param {string} fingerprint */
  async confirm(fingerprint) {
    const res = await cretliApiFetch(`/api/projects/hosts/${encodeURIComponent(this.host.id)}/host-key/confirm`, {
      method: 'POST', headers, body: JSON.stringify({ hop: this.outcome?.hop || 'target', fingerprint }),
    });
    if (!res.ok) { this.error = this.describeError(await res.json().catch(() => null)); return; }
    this.outcome = { result: 'host-key-confirmed', hop: this.outcome?.hop };
  }

  renderOutcome() {
    const o = this.outcome;
    if (!o) return '';
    if (o.result === 'host-key-confirmed') return html`<p class="message" data-tone="success" role="status">${t('projects.keys.hostKeyConfirmed')}</p>`;
    const hopName = o.hop === 'bastion' ? (this.bastion?.alias || t('projects.keys.hop.bastion')) : (o.hop === 'target' ? this.host.alias : '—');
    const text = t(`projects.keys.result.${o.result}`, { hop: hopName, endpoint: o.endpoint || '' });
    return html`<p class="message" data-tone=${resultTone(o.result)} role="status">${text}${o.detail ? html` <code>${o.detail}</code>` : ''}</p>
      ${o.result === 'host-key-unknown' ? html`<p class="muted">${t('projects.keys.compareFingerprint')}</p>
        ${(o.fingerprints || []).map((fp) => html`<div class="fp"><code>${fp}</code>
          <cr-bar-button variant="primary" @click=${() => this.confirm(fp)}>${t('projects.keys.confirmHostKey')}</cr-bar-button></div>`)}` : ''}`;
  }

  render() {
    const host = this.host;
    return html`<cr-dialog .heading=${host ? t('projects.keys.testHeading', { alias: host.alias }) : ''} @cr-dialog-close=${() => { this.host = null; }}>
      ${host ? html`<div class="form">
        <p class="muted">${host.user ? `${host.user}@` : ''}${host.hostname}:${host.port}${this.bastion ? ` · ${t('projects.jumpHost')}: ${this.bastion.alias}` : ''}</p>
        <p class="muted">${t('projects.keys.testIntro')}</p>
        ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
        <cr-form-field>
          <label slot="label" for="ssh-target-key">${t('projects.keys.targetKey')}</label>
          <cr-bar-select id="ssh-target-key" aria-label=${t('projects.keys.targetKey')} .options=${keyOptions(this.keys, this.candidates.target, t)} .value=${this.targetKey}
            @change=${(/** @type {any} */ e) => { this.targetKey = e.target.value; }}></cr-bar-select>
        </cr-form-field>
        ${this.bastion ? html`<cr-form-field>
          <label slot="label" for="ssh-bastion-key">${t('projects.keys.bastionKey', { alias: this.bastion.alias })}</label>
          <cr-bar-select id="ssh-bastion-key" aria-label=${t('projects.keys.bastionKey', { alias: this.bastion.alias })} .options=${keyOptions(this.keys, this.candidates.bastion, t)} .value=${this.bastionKey}
            @change=${(/** @type {any} */ e) => { this.bastionKey = e.target.value; }}></cr-bar-select>
        </cr-form-field>` : ''}
        ${this.keys.length ? '' : html`<p class="muted">${t('projects.keys.emptyForTest')}</p>`}
        ${this.renderOutcome()}
      </div>
      <div slot="actions">
        <cr-bar-button @click=${() => this.dialog()?.hide()}>${t('projects.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" ?disabled=${this.busy} @click=${() => this.run()}>${this.busy ? t('projects.keys.testing') : t('projects.keys.runTest')}</cr-bar-button>
      </div>` : ''}
    </cr-dialog>`;
  }
}

if (!customElements.get('cr-key-test-dialog')) customElements.define('cr-key-test-dialog', CrKeyTestDialog);

export { CrKeyTestDialog };
