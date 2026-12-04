import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { renderCounts } from './securityFindingsView.js';
import './serverSecuritySection.js';

class CrServerSecurityList extends LitElement {
  static properties = { hosts: { state: true }, projectId: { state: true }, error: { state: true } };
  static styles = css`
    :host { display:block; color:var(--cr-text); font-size:var(--cr-font-size-sm); }
    article { border:1px solid var(--cr-border); border-radius:var(--cr-radius-sm); padding:var(--cr-space-2); margin-top:var(--cr-space-2); }
    h3 { font-size:var(--cr-font-size-md); overflow-wrap:anywhere; }
    .muted { color:var(--cr-text-muted); }
    select { color:var(--cr-text); background:var(--cr-field-bg); border:1px solid var(--cr-field-border); font:inherit; }
    [data-severity=critical] { color:var(--cr-error); }
    [data-severity=high] { color:var(--cr-warn); }
    [role=alert] { color:var(--cr-error); }
  `;
  constructor() { super(); this.hosts = []; this.projectId = ''; this.error = ''; }
  connectedCallback() { super.connectedCallback(); this.load(); }
  async load() {
    try {
      const res = await cretliApiFetch('/api/servers/security');
      if (!res.ok) throw new Error();
      this.hosts = (await res.json()).hosts;
      this.error = '';
    } catch { this.error = t('servers.security.loadError'); }
  }
  render() {
    const projects = [...new Map(this.hosts.map((host) => [host.projectId, host.projectName])).entries()];
    return html`<h2>${t('servers.findings.securityTitle')}</h2>
      ${this.error ? html`<p role="alert">${this.error}</p>` : ''}
      <label>${t('servers.findings.project')} <select .value=${this.projectId} @change=${(e) => { this.projectId = e.target.value; }}>
        <option value="">${t('servers.findings.allProjects')}</option>
        ${projects.map(([id, name]) => html`<option value=${id}>${name}</option>`)}
      </select></label>
      ${this.hosts.filter((host) => !this.projectId || host.projectId === this.projectId).map((host) => html`<article>
        <h3>${host.projectName} · ${host.alias} (${host.hostname})</h3>
        ${renderCounts(host.counts, t)}
        <p class="muted">${t('servers.findings.lastAudit')}: ${host.lastAudit || t('servers.findings.never')}</p>
        <cr-server-security .host=${host} .bastion=${this.hosts.find((h) => h.id === host.jumpHostId)} @cr-findings-change=${() => this.load()}></cr-server-security>
      </article>`)}`;
  }
}
if (!customElements.get('cr-server-security-list')) customElements.define('cr-server-security-list', CrServerSecurityList);
export { CrServerSecurityList };
