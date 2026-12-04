import './operationsDialog.js';
import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-textarea.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/cr-checkbox.js';
import './serverSecurityList.js';
import { crConfirm } from '../../lib/crDialogs.js';

const headers = { 'Content-Type': 'application/json' };
const KNOWN_ERRORS = new Set([
  'serverAuditFromInvalid', 'auditKeyMissing', 'auditKeyGenerateFailed', 'auditKeyConfirmRequired', 'auditKeyIsCurrent',
  'auditKeyUnknown', 'auditKeyUnavailable', 'serverAuditStorageUnavailable',
]);

/**
 * Server audit settings: `serverAudit.fromAddresses` and the audit key
 * (create, rotate, delete a retired pair after the human confirms the new
 * key is installed everywhere).
 */
class CrAuditSettingsCard extends LitElement {
  static properties = {
    enabled: { state: true },
    fromText: { state: true }, key: { state: true }, error: { state: true }, status: { state: true }, busy: { state: true },
  };

  static styles = css`
    :host { display:block; color:var(--cr-text); font-family:var(--cr-font-ui); margin-top:var(--cr-space-4); }
    article { border:1px solid var(--cr-border); border-radius:var(--cr-radius-lg); background:var(--cr-surface); padding:var(--cr-space-3); display:grid; gap:var(--cr-space-2); }
    h2 { margin:0; font-size:var(--cr-font-size-xl); }
    h3 { margin:0; font-size:var(--cr-font-size-lg); }
    p { margin:0; overflow-wrap:anywhere; font-size:var(--cr-font-size-sm); }
    .muted { color:var(--cr-text-muted); }
    label { display:grid; gap:var(--cr-space-1); color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); }
    .hint { font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); overflow-wrap:anywhere; }
    .actions { display:flex; gap:var(--cr-space-2); justify-content:flex-end; flex-wrap:wrap; }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="warning"] { color:var(--cr-warn); }
    .message[data-tone="success"] { color:var(--cr-success); }
  `;

  constructor() {
    super();
    this.fromText = '';
    this.enabled = false;
    /** @type {any} */ this.key = null;
    this.error = '';
    this.status = '';
    this.busy = false;
  }

  connectedCallback() { super.connectedCallback(); this.load(); }

  /** @param {any} body */
  describeError(body) {
    const text = t(`servers.audit.errors.${KNOWN_ERRORS.has(body?.error) ? body.error : 'serverAuditStorageUnavailable'}`);
    return body?.field ? `${text} (${body.field})` : text;
  }

  async load() {
    try {
      const res = await cretliApiFetch('/api/servers/audit');
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return; }
      this.fromText = (body.settings?.fromAddresses || []).join('\n');
      this.key = body.key;
      this.enabled = body.serverAudit?.enabled === true;
      this.error = '';
    } catch { this.error = t('servers.audit.errors.serverAuditStorageUnavailable'); }
  }

  /**
   * @param {string} url
   * @param {any} [payload]
   * @param {string} [method]
   */
  async send(url, payload = {}, method = 'POST') {
    if (this.busy) return null;
    this.busy = true;
    this.status = '';
    try {
      const res = await cretliApiFetch(url, { method, headers, body: JSON.stringify(payload) });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return null; }
      this.error = '';
      return body;
    } catch { this.error = t('servers.audit.errors.serverAuditStorageUnavailable'); return null; } finally { this.busy = false; }
  }

  async saveEnabled(enabled) {
    const body = await this.send('/api/settings', { serverAudit: { enabled } }, 'PATCH');
    if (body) { this.enabled = enabled; this.status = t('servers.audit.saved'); }
    const checkbox = /** @type {import('../../components/ui/cr-checkbox.js').CrCheckbox} */ (this.renderRoot.querySelector('cr-checkbox'));
    if (checkbox) checkbox.checked = this.enabled;
    this.requestUpdate();
  }

  async saveFrom() {
    const fromAddresses = this.fromText.split('\n').map((l) => l.trim()).filter(Boolean);
    const body = await this.send('/api/servers/audit/settings', { fromAddresses }, 'PUT');
    if (body) { this.fromText = body.settings.fromAddresses.join('\n'); this.status = t('servers.audit.saved'); }
  }

  async createKey() {
    const body = await this.send('/api/servers/audit/key');
    if (body) this.key = body.key;
  }

  async rotateKey() {
    if (!(await crConfirm(t('servers.audit.rotateConfirm')))) return;
    const body = await this.send('/api/servers/audit/key/rotate');
    if (body) this.key = body.key;
  }

  /** @param {any} old */
  async retireKey(old) {
    if (!(await crConfirm(t('servers.audit.retireConfirm', { name: old.name }), { danger: true }))) return;
    const body = await this.send('/api/servers/audit/key/retire', { fingerprint: old.fingerprint, confirmInstalled: true });
    if (body) this.key = body.key;
  }

  render() {
    const current = this.key?.current;
    return html`<article>
      <h2>${t('servers.audit.title')}</h2>
      <p class="muted">${t('servers.audit.settingsIntro')}</p>
      ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
      <cr-checkbox .checked=${this.enabled} ?disabled=${this.busy} @change=${(e) => this.saveEnabled(e.target.checked)}>${t('servers.audit.enabled')}</cr-checkbox>
      <p class="hint">${t('servers.audit.enabledHint')}</p>
      <label>${t('servers.audit.fromAddresses')}
        <cr-bar-textarea rows="3" .value=${this.fromText} placeholder="198.51.100.7" @input=${(/** @type {any} */ e) => { this.fromText = e.target.value ?? ''; }}></cr-bar-textarea>
        <span class="hint">${t('servers.audit.fromAddressesHint')}</span>
      </label>
      <div class="actions">
        ${this.status ? html`<span class="message" data-tone="success" role="status">${this.status}</span>` : ''}
        <cr-bar-button variant="primary" ?disabled=${this.busy} @click=${() => this.saveFrom()}>${t('servers.audit.saveFrom')}</cr-bar-button>
      </div>
      <h3>${t('servers.audit.keyTitle')}</h3>
      <p class="muted">${t('servers.audit.keyIntro')}</p>
      ${current ? html`<p><code>${current.name}</code> · <code>${current.fingerprint}</code>${current.present ? '' : html` · <span class="message" data-tone="warning">${t('servers.audit.keyMissingOnDisk')}</span>`}</p>`
        : html`<p class="muted">${t('servers.audit.noKey')}</p>`}
      ${(this.key?.previous || []).map((old) => html`<p class="message" data-tone="warning">${t('servers.audit.retiredPending', { name: old.name })}
        <cr-bar-button variant="danger" ?disabled=${this.busy} @click=${() => this.retireKey(old)}>${t('servers.audit.retire')}</cr-bar-button></p>`)}
      <div class="actions">
        ${current
          ? html`<cr-bar-button ?disabled=${this.busy} @click=${() => this.rotateKey()}>${t('servers.audit.rotate')}</cr-bar-button>`
          : html`<cr-bar-button variant="primary" ?disabled=${this.busy} @click=${() => this.createKey()}>${t('servers.audit.createKey')}</cr-bar-button>`}
      </div>
      <div class="actions"><cr-bar-button @click=${() => (/** @type {any} */ (this.renderRoot.querySelector('cr-server-operations-dialog'))).openKey()}>${t('servers.ops.createKey')}</cr-bar-button>
      <cr-bar-button @click=${() => (/** @type {any} */ (this.renderRoot.querySelector('cr-server-operations-dialog'))).openKey(true)}>${t('servers.ops.rotateKey')}</cr-bar-button></div>
      <cr-server-operations-dialog></cr-server-operations-dialog>
    </article><cr-server-security-list></cr-server-security-list>`;
  }
}

if (!customElements.get('cr-audit-settings-card')) customElements.define('cr-audit-settings-card', CrAuditSettingsCard);

export { CrAuditSettingsCard };
