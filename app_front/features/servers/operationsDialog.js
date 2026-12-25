import '../../components/ui/cr-form-field.js';
import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import '../../components/ui/cr-dialog.js';
import '../../components/ui/cr-bar-button.js';

const headers = { 'Content-Type': 'application/json' };
export class CrServerOperationsDialog extends LitElement {
  static properties = { preview: { state: true }, open: { state: true }, busy: { state: true }, error: { state: true }, result: { state: true }, keyMode: { state: true } };
  static styles = css`
    :host { color:var(--cr-text); font-size:var(--cr-font-size-sm); }
    .body { display:grid; gap:var(--cr-space-2); }
    pre { white-space:pre-wrap; overflow-wrap:anywhere; max-height:20rem; overflow:auto; font-size:var(--cr-font-size-xs); }
    input { font: var(--cr-dialog-field-size) var(--cr-font-ui); background:var(--cr-field-bg); color:var(--cr-text); border:1px solid var(--cr-field-border); border-radius:var(--cr-radius-sm); padding:var(--cr-space-2); }
    .error { color:var(--cr-error); }
  `;
  constructor() { super(); this.open = false; this.busy = false; this.preview = null; this.error = ''; this.result = null; this.keyMode = ''; }
  async request(url, payload = {}) {
    const response = await cretliApiFetch(url, { method: 'POST', headers, body: JSON.stringify(payload) });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || 'error');
    return data;
  }
  async openFor(id) {
    this.clearPassword(); this.open = true; this.preview = null; this.result = null; this.error = ''; this.keyMode = ''; this.busy = true;
    try { this.preview = await this.request(`/api/servers/operations/${encodeURIComponent(id)}/preview`); }
    catch (error) { this.error = error.message; } finally { this.busy = false; }
  }
  openKey(rotate = false) { this.clearPassword(); this.preview = null; this.result = null; this.error = ''; this.keyMode = rotate ? 'rotate' : 'create'; this.open = true; }
  clearPassword() { const field = this.renderRoot?.querySelector('input'); if (field) field.value = ''; }
  close() { this.clearPassword(); this.open = false; this.preview = null; }
  disconnectedCallback() { this.clearPassword(); super.disconnectedCallback(); }
  async approve() {
    if (this.busy || (!this.preview && !this.keyMode)) return;
    const field = this.renderRoot.querySelector('input');
    const passphrase = field?.value || ''; this.clearPassword(); this.busy = true;
    try {
      if (this.keyMode) {
        this.result = await this.request('/api/servers/ops/key', { passphrase, rotate: this.keyMode === 'rotate' });
      } else {
        const { id, hostId, verb, arg, expiresAt } = this.preview.operation;
        this.result = await this.request(`/api/servers/operations/${encodeURIComponent(id)}/approve`, { hostId, verb, arg, expiresAt, passphrase });
      }
      this.preview = null; this.keyMode = '';
      this.dispatchEvent(new CustomEvent('cr-server-operation-change', { bubbles: true, composed: true }));
    } catch (error) { this.error = error.message; } finally { this.busy = false; this.clearPassword(); }
  }
  render() {
    const operation = this.preview?.operation;
    const op = this.preview?.snapshot && ['pending', 'unknown', 'running'].includes(operation?.state) ? operation : null;
    const snapshot = this.preview?.snapshot;
    return html`<cr-dialog .open=${this.open} .heading=${t('servers.ops.title')} @cr-dialog-close=${() => this.close()}>
      <div class="body">
        ${this.busy ? html`<p>${t('servers.ops.loading')}</p>` : ''}
        ${this.error ? html`<p class="error" role="alert">${t('servers.ops.error')}: ${this.error}</p>` : ''}
        ${op ? html`<p>${this.preview.host} · ${this.preview.environment}</p><p>${op.verb} ${op.arg} · ${op.requestedBy} · ${op.expiresAt}</p>
          <p>${t('servers.ops.previewAt')}: ${snapshot.at}</p>
          <p>${t('servers.ops.listsAge')}: ${snapshot.snapshot.updates?.listsAgeSeconds ?? t('servers.ops.unknown')}</p>
          <pre data-source="server">${JSON.stringify(op.verb === 'restart' ? { unit: op.arg, allowed: snapshot.snapshot.ops.restartUnits.includes(op.arg), state: snapshot.snapshot.ops.unitStates?.[op.arg] ?? t('servers.ops.unknown') } : snapshot.snapshot.updates, null, 2)}</pre>` : ''}
        ${this.keyMode ? html`<p>${t(this.keyMode === 'rotate' ? 'servers.ops.rotateHint' : 'servers.ops.keyHint')}</p>` : ''}
        ${op || this.keyMode ? html`<cr-form-field><label slot="label" for="ops-passphrase">${t('servers.ops.passphrase')}</label><input id="ops-passphrase" type="password" autocomplete="off" minlength="12" aria-label=${t('servers.ops.passphrase')}></cr-form-field>` : ''}
        ${operation && !op ? html`<pre data-source="server">${JSON.stringify(operation, null, 2)}</pre>` : ''}
        ${this.result ? html`<pre data-source="server">${JSON.stringify(this.result.operation || this.result.key, null, 2)}</pre>` : ''}
      </div>
      <cr-bar-button slot="actions" ?disabled=${this.busy} @click=${() => this.close()}>${t('servers.ops.close')}</cr-bar-button>
      ${op || this.keyMode ? html`<cr-bar-button slot="actions" variant="primary" ?disabled=${this.busy || (!op && !this.keyMode)} @click=${() => this.approve()}>${t(op && op.state !== 'pending' ? 'servers.ops.retry' : 'servers.ops.approve')}</cr-bar-button>` : ''}
    </cr-dialog>`;
  }
}
if (!customElements.get('cr-server-operations-dialog')) customElements.define('cr-server-operations-dialog', CrServerOperationsDialog);

/** Open operation notifications directly; no route change can discard the operation id. */
export async function openOperationNotification(url, ownerDocument = document) {
  let id;
  try { id = new URL(url, 'https://cretli.invalid').searchParams.get('serverOperation'); } catch { return false; }
  if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) return false;
  let dialog = /** @type {any} */ (ownerDocument.querySelector('cr-server-operations-dialog[data-notification]'));
  if (!dialog) {
    dialog = ownerDocument.createElement('cr-server-operations-dialog');
    dialog.setAttribute('data-notification', '');
    ownerDocument.body.append(dialog);
  }
  await dialog.openFor(id);
  return true;
}
