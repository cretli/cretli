import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-dialog.js';
import '../../components/ui/cr-bar-button.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

const headers = { 'Content-Type': 'application/json' };
export const BLOCK_REASONS = Object.freeze(['from-addresses-empty', 'bastion-egress-missing', 'target-hostname-unsupported']);
export const STALE_REASONS = Object.freeze(['bastion-targets-changed', 'from-changed', 'roles-changed', 'key-rotated', 'params-changed']);
const KNOWN_ERRORS = new Set(['auditKeyMissing', 'sshHostUnknown', 'serverAuditInstallerUnavailable', 'serverAuditStorageUnavailable']);

/**
 * File name for a downloaded package: identity with unsafe characters replaced.
 * @param {string} identity
 */
export function bundleFileName(identity) {
  return `cretli-audit-${String(identity).replace(/[^A-Za-z0-9.-]+/g, '_')}.sh`;
}

/**
 * "Prepare audit" dialog: installer packages for a host and its bastion.
 * Cretli never runs them; a human reviews and runs them as root.
 */
class CrAuditPackageDialog extends LitElement {
  static properties = {
    host: { state: true }, bastion: { state: true }, packages: { state: true }, keyReady: { state: true },
    withOps: { state: true }, error: { state: true }, busy: { state: true }, copied: { state: true },
  };

  static styles = css`
    :host { --cr-dialog-max-width:44rem; }
    .form { display:grid; gap:var(--cr-space-2); font-family:var(--cr-font-ui); color:var(--cr-text); font-size:var(--cr-font-size-sm); }
    p { margin:0; overflow-wrap:anywhere; }
    .muted { color:var(--cr-text-muted); }
    article { border:1px solid var(--cr-border); border-radius:var(--cr-radius-md); padding:var(--cr-space-2); display:grid; gap:var(--cr-space-1); }
    h4 { margin:0; font-size:var(--cr-font-size-md); overflow-wrap:anywhere; }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); overflow-wrap:anywhere; }
    .chip { border:1px solid var(--cr-border); border-radius:var(--cr-radius-sm); padding:0 var(--cr-space-1); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    .chip[data-state="stale"], .chip[data-state="blocked"] { color:var(--cr-warn); border-color:var(--cr-warn); }
    .chip[data-state="current"] { color:var(--cr-success); border-color:var(--cr-success); }
    .actions { display:flex; gap:var(--cr-space-1); flex-wrap:wrap; justify-content:flex-end; }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="warning"] { color:var(--cr-warn); }
  `;

  constructor() {
    super();
    /** @type {any} */ this.host = null;
    /** @type {any} */ this.bastion = null;
    /** @type {any[]} */ this.packages = [];
    this.keyReady = false;
    this.error = '';
    this.busy = false;
    this.copied = '';
  }

  /** @returns {any} */
  dialog() { return this.renderRoot.querySelector('cr-dialog'); }

  /** @param {any} body */
  describeError(body) {
    return t(`servers.audit.errors.${KNOWN_ERRORS.has(body?.error) ? body.error : 'serverAuditStorageUnavailable'}`);
  }

  /**
   * @param {any} host
   * @param {any} bastion
   */
  async openFor(host, bastion) {
    this.host = host;
    this.bastion = bastion;
    this.packages = [];
    this.error = '';
    this.copied = '';
    await this.updateComplete;
    this.dialog()?.show();
    try {
      const res = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(host.id)}/audit-packages`);
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return; }
      this.packages = body.packages || [];
      this.keyReady = Boolean(body.keyReady);
    } catch { this.error = t('servers.audit.errors.serverAuditStorageUnavailable'); }
  }

  async generate() {
    if (this.busy || !this.host) return;
    this.busy = true;
    try {
      const res = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(this.host.id)}/audit-packages`, { method: 'POST', headers, body: JSON.stringify({ withOps: this.withOps === true }) });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.error = this.describeError(body); return; }
      this.packages = body.packages || [];
      this.error = '';
    } catch { this.error = t('servers.audit.errors.serverAuditStorageUnavailable'); } finally { this.busy = false; }
  }

  /** @param {any} pkg */
  download(pkg) {
    const url = URL.createObjectURL(new Blob([pkg.bundle], { type: 'text/x-shellscript' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = bundleFileName(pkg.identity);
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** @param {any} pkg */
  async copy(pkg) {
    try { await navigator.clipboard.writeText(pkg.bundle); this.copied = pkg.identity; } catch { this.error = t('servers.audit.copyFailed'); }
  }

  /** @param {any} pkg */
  renderPackage(pkg) {
    const bastionOnly = !pkg.target && pkg.bastionFor?.length;
    const roles = [pkg.target ? t('servers.audit.roleTarget') : '', pkg.bastionFor?.length ? t('servers.audit.roleBastion') : ''].filter(Boolean).join(' + ');
    return html`<article>
      <h4>${pkg.identity} <span class="chip" data-state=${pkg.state}>${t(`servers.audit.state.${pkg.state}`)}</span>
        ${pkg.bastionFor?.length ? html`<span class="chip">${pkg.jumpReady ? t('servers.audit.jumpReady') : t('servers.audit.jumpNotReady')}</span>` : ''}</h4>
      <p class="muted">${roles}${pkg.bastionFor?.length ? ` · ${t('servers.audit.bastionFor')}: ${pkg.bastionFor.join(', ')}` : ''}</p>
      <p class="muted">from=: ${pkg.from?.length ? pkg.from.join(', ') : '—'}</p>
      ${(pkg.blocked || []).map((b) => html`<p class="message" data-tone="warning">${t(`servers.audit.blocked.${BLOCK_REASONS.includes(b.reason) ? b.reason : 'from-addresses-empty'}`)}</p>`)}
      ${pkg.state === 'stale' ? html`<p class="message" data-tone="warning">${bastionOnly || pkg.bastionFor?.length ? t('servers.audit.updateOnBastion') : t('servers.audit.updateOnServer')}
        (${(pkg.staleReasons || []).map((r) => t(`servers.audit.stale.${STALE_REASONS.includes(r) ? r : 'params-changed'}`)).join(', ')})</p>` : ''}
      ${pkg.state !== 'blocked' ? html`<p><code>${pkg.command}</code></p>` : ''}
      ${pkg.bundle ? html`<div class="actions">
        <cr-bar-button @click=${() => this.copy(pkg)}>${this.copied === pkg.identity ? t('servers.audit.copied') : t('servers.audit.copy')}</cr-bar-button>
        <cr-bar-button variant="primary" @click=${() => this.download(pkg)}>${t('servers.audit.download')}</cr-bar-button>
      </div>` : ''}
    </article>`;
  }

  render() {
    const host = this.host;
    const anyReady = this.packages.some((p) => p.state !== 'blocked');
    return html`<cr-dialog .heading=${host ? t('servers.audit.heading', { alias: host.alias }) : ''} @cr-dialog-close=${() => { this.host = null; }}>
      ${host ? html`<div class="form">
        <p class="muted">${t('servers.audit.intro')}</p><label><input type="checkbox" .checked=${this.withOps === true} @change=${(e) => { this.withOps = e.target.checked; }}>${t('servers.ops.withOps')}</label>
        <p class="muted">${this.bastion ? t('servers.audit.fromBehindBastion', { bastion: this.bastion.alias }) : t('servers.audit.fromDirect')}</p>
        ${this.keyReady ? '' : html`<p class="message" data-tone="warning">${t('servers.audit.errors.auditKeyMissing')}</p>`}
        ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
        ${this.packages.map((pkg) => this.renderPackage(pkg))}
      </div>
      <div slot="actions">
        <cr-bar-button @click=${() => this.dialog()?.hide()}>${t('projects.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" ?disabled=${this.busy || !this.keyReady || !anyReady}
          title=${!anyReady ? t('servers.audit.generateBlocked') : ''} @click=${() => this.generate()}>${t('servers.audit.generate')}</cr-bar-button>
      </div>` : ''}
    </cr-dialog>`;
  }
}

if (!customElements.get('cr-audit-package-dialog')) customElements.define('cr-audit-package-dialog', CrAuditPackageDialog);

export { CrAuditPackageDialog };
