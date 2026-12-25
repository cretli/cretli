import '../../components/ui/cr-form-field.js';
import { disclosureStyles } from '../../components/ui/cr-disclosure.js';
import './operationsDialog.js';
import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-bar-button.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { collectResultKey, collectTone, renderSnapshotSummary } from './serverSecurityView.js';
import { readCurrentWorkspaceScope } from '../tasks/state/workspaceScope.js';
import './auditPackageDialog.js';
import '../../components/ui/cr-dialog.js';
import '../../components/ui/cr-bar-textarea.js';
import { renderSecurityDetails, renderAcknowledgeDialog } from './securityFindingsView.js';

const headers = { 'Content-Type': 'application/json' };

/**
 * "Security" section of one host card: the newest stored snapshot, the
 * manual "Refresh" (one audit-key connection, human only) and "Prepare audit".
 * Values reported by the server are rendered as text and marked as server data.
 */
class CrServerSecurity extends LitElement {
  static properties = {
    security: { state: true }, selectedFinding: { state: true }, note: { state: true }, dialogError: { state: true },
    host: { attribute: false }, bastion: { attribute: false },
    operations: { state: true }, record: { state: true }, outcome: { state: true }, busy: { state: true }, open: { state: true }, error: { state: true }, agentLog: { state: true },
  };

  static styles = css`
    ${disclosureStyles}
    :host { display:block; font-size:var(--cr-font-size-sm); color:var(--cr-text); }
    details { border-top:1px dashed var(--cr-border); padding-top:var(--cr-space-1); }
    summary { cursor:pointer; color:var(--cr-text-muted); font-size:var(--cr-font-size-xs); text-transform:uppercase; }
    .body { display:grid; gap:var(--cr-space-1); margin-top:var(--cr-space-1); }
    .actions { display:flex; gap:var(--cr-space-1); flex-wrap:wrap; justify-content:flex-end; }
    p { margin:0; overflow-wrap:anywhere; }
    ul { margin:0; padding-left:var(--cr-space-4); }
    .muted { color:var(--cr-text-muted); }
    .warn { color:var(--cr-warn); }
    .section-title { text-transform:uppercase; font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); margin-top:var(--cr-space-1); }
    pre { white-space:pre-wrap; overflow-wrap:anywhere; }
    [data-severity=critical] > strong { color:var(--cr-error); }
    [data-severity=high] > strong { color:var(--cr-warn); }
    code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); }
    .server-data { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); background:var(--cr-field-bg); border:1px dotted var(--cr-border); border-radius:var(--cr-radius-sm); padding:0 var(--cr-space-1); overflow-wrap:anywhere; }
    .legend { font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    .message[data-tone="error"] { color:var(--cr-error); }
    .message[data-tone="warning"] { color:var(--cr-warn); }
    .message[data-tone="success"] { color:var(--cr-success); }
  `;

  constructor() {
    super();
    /** @type {any} */ this.host = null;
    /** @type {any} */ this.bastion = null;
    /** @type {any} */ this.record = null;
    /** @type {any} */ this.outcome = null;
    this.busy = false;
    this.open = false;
    this.error = '';
    this.agentLog = [];
    this.operations = [];
    this.security = null;
    this.selectedFinding = null;
    this.note = '';
    this.dialogError = '';
  }

  async load() {
    if (!this.host) return;
    try {
      const res = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(this.host.id)}/snapshots`);
      if (!res.ok) throw new Error();
      this.record = (await res.json()).latest || null;
      const securityRes = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(this.host.id)}/security`);
      if (!securityRes.ok) throw new Error();
      this.security = await securityRes.json();
      const operations = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(this.host.id)}/operations`);
      if (operations.ok) this.operations = (await operations.json()).operations || [];
      this.error = '';
    } catch { this.error = t('servers.security.loadError'); }
  }

  async loadAgentLog() {
    if (!this.host) return;
    const scope = readCurrentWorkspaceScope();
    try {
      const url = `/api/servers/hosts/${encodeURIComponent(this.host.id)}/agent-access?workspaceFolder=${encodeURIComponent(scope.workspaceFolder)}`;
      const res = await cretliApiFetch(url);
      if (res.ok) this.agentLog = (await res.json()).entries || [];
    } catch { this.agentLog = []; }
  }

  /** @param {any} e */
  onToggle(e) {
    this.open = Boolean(e.target.open);
    if (this.open) { this.load(); this.loadAgentLog(); }
  }

  async refresh() {
    if (this.busy || !this.host) return;
    this.busy = true;
    this.outcome = null;
    try {
      const res = await cretliApiFetch(`/api/servers/hosts/${encodeURIComponent(this.host.id)}/refresh`, { method: 'POST', headers, body: '{}' });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.outcome = { result: 'error', detail: body?.error || '' }; return; }
      this.outcome = body;
      if (body?.result === 'ok') {
        await this.load();
        this.dispatchEvent(new CustomEvent('cr-findings-change', { bubbles: true, composed: true }));
      }
    } catch { this.outcome = { result: 'error' }; } finally { this.busy = false; }
  }

  selectFinding(finding) {
    this.selectedFinding = finding;
    this.note = '';
    this.dialogError = '';
  }

  async acknowledge() {
    if (this.busy || !this.selectedFinding) return;
    if (!this.note.trim() || this.note.length > 2000) {
      this.dialogError = t('servers.findings.noteHint');
      return;
    }
    this.busy = true;
    try {
      const url = `/api/servers/hosts/${encodeURIComponent(this.host.id)}/findings/${encodeURIComponent(this.selectedFinding.id)}/acknowledge`;
      const res = await cretliApiFetch(url, { method: 'POST', headers, body: JSON.stringify({ note: this.note }) });
      if (!res.ok) throw new Error();
      this.selectedFinding = null;
      await this.load();
      this.dispatchEvent(new CustomEvent('cr-findings-change', { bubbles: true, composed: true }));
    } catch { this.dialogError = t('servers.security.loadError'); }
    finally { this.busy = false; }
  }

  async propose(verb, arg = '') {
    try {
      const res = await cretliApiFetch('/api/servers/operations', { method: 'POST', headers, body: JSON.stringify({ hostId: this.host.id, verb, arg }) });
      const body = await res.json();
      if (!res.ok) throw Error(body.error);
      (/** @type {any} */ (this.renderRoot.querySelector('cr-server-operations-dialog'))).openFor(body.operation.id);
    } catch (error) { this.error = `${t('servers.ops.error')}: ${error.message}`; }
  }

  prepare() {
    /** @type {any} */ (this.renderRoot.querySelector('cr-audit-package-dialog'))?.openFor(this.host, this.bastion);
  }

  renderOutcome() {
    const o = this.outcome;
    if (!o) return '';
    const key = collectResultKey(o.result);
    const hop = o.hop === 'bastion' ? (this.bastion?.alias || t('servers.security.bastion')) : (this.host?.alias || '');
    return html`<p class="message" data-tone=${collectTone(o.result)} role="status">${t(`servers.security.result.${key}`, { hop, endpoint: o.endpoint || '' })}${o.detail ? html` <code>${o.detail}</code>` : ''}</p>`;
  }

  render() {
    return html`<details class="cr-disclosure" @toggle=${(/** @type {any} */ e) => this.onToggle(e)}>
      <summary>${t('servers.security.title')}</summary>
      ${this.open ? html`<div class="body">
        ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
        ${renderSnapshotSummary(this.record, t)}
        ${renderSecurityDetails(this.security, t, (finding) => this.selectFinding(finding))}
        ${this.record ? html`<p class="legend">${t('servers.security.serverDataLegend')} <span class="server-data">abc</span></p>` : ''}
        <p class="section-title">${t('servers.agentAccessLog')}</p>
        ${this.agentLog.length ? html`<ul>${this.agentLog.map((entry) => html`<li>${entry.at} · ${entry.tool} · ${entry.result} · ${entry.size} bytes</li>`)}</ul>` : html`<p class="muted">—</p>`}
        ${this.renderOutcome()}
        ${this.operations.map((op) => html`<p>${op.createdAt} · ${op.verb} ${op.arg} · ${op.state}
          ${['pending', 'unknown', 'running'].includes(op.state) ? html`<cr-bar-button @click=${() => (/** @type {any} */ (this.renderRoot.querySelector('cr-server-operations-dialog'))).openFor(op.id)}>${t('servers.ops.review')}</cr-bar-button>` : ''}</p>`)}
        ${this.record?.snapshot?.ops?.installed ? html`<div class="actions">
          <cr-bar-button @click=${() => this.propose('security-upgrade')}>${t('servers.ops.upgrade')}</cr-bar-button>
          ${(this.record.snapshot.ops.restartUnits || []).map((unit) => html`<cr-bar-button @click=${() => this.propose('restart', unit)}>${t('servers.ops.restart')} ${unit}</cr-bar-button>`)}
        </div>` : ''}
        <div class="actions">
          <cr-bar-button @click=${() => this.prepare()}>${t('servers.audit.prepare')}</cr-bar-button>
          <cr-bar-button variant="primary" title=${t('servers.security.refreshHint')} ?disabled=${this.busy} @click=${() => this.refresh()}>
            ${this.busy ? t('servers.security.refreshing') : t('servers.security.refresh')}</cr-bar-button>
        </div>
      </div>` : ''}
    </details>
    <cr-audit-package-dialog></cr-audit-package-dialog><cr-server-operations-dialog @cr-server-operation-change=${() => this.load()}></cr-server-operations-dialog>
    ${renderAcknowledgeDialog(this.selectedFinding, this.note, this.dialogError, this.busy, t,
      (e) => { this.note = e.target.value; }, () => this.acknowledge(), () => { if (!this.busy) this.selectedFinding = null; })}`;
  }
}

if (!customElements.get('cr-server-security')) customElements.define('cr-server-security', CrServerSecurity);

export { CrServerSecurity };
