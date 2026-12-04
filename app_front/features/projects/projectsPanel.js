import { LitElement, css, html } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/cr-dialog.js';
import '../../components/ui/cr-bar-input.js';
import '../../components/ui/cr-bar-textarea.js';
import '../../components/ui/cr-bar-select.js';
import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-segmented-control.js';
import './sshKeysTab.js';
import './keyTestDialog.js';
import './sshConfigCard.js';
import '../servers/serverSecuritySection.js';
import '../servers/auditSettingsCard.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { readCurrentWorkspaceScope } from '../tasks/state/workspaceScope.js';
import { SKIPPED_REASONS, hostStatusMap, sshConfigErrorKey } from './sshConfig.js';
import { crConfirm } from '../../lib/crDialogs.js';
import {
  ACCESS_VIA, ENVIRONMENT_KINDS, bastionCandidates, emptyAccess, emptyEnvironment, emptyHost, fromDraft, toDraft,
} from './projectDraft.js';
import { allHosts } from './sshKeys.js';

const headers = { 'Content-Type': 'application/json' };
const KNOWN_ERRORS = new Set([
  'projectInvalid', 'projectSecretRejected', 'projectNotFound', 'projectSlugTaken', 'projectEnvironmentUnknown',
  'projectBastionSelf', 'projectBastionUnknown', 'projectBastionChain', 'projectBastionInUse', 'projectStorageUnavailable',
]);

/**
 * Projects panel: the global registry of projects, environments and hosts.
 * Metadata only — the editor never asks for key contents or passwords.
 */
class CrProjectsPanel extends LitElement {
  static properties = {
    tab: { state: true }, rows: { state: true }, error: { state: true }, dialogError: { state: true }, draft: { state: true }, saving: { state: true },
    sshStatus: { state: true }, sshError: { state: true }, sshBusy: { state: true }, connecting: { state: true }, hostErrors: { state: true },
  };

  static styles = css`
    :host { display:block; height:100%; overflow:auto; color:var(--cr-text); font-family:var(--cr-font-ui); --cr-dialog-max-width:46rem; }
    .wrap { padding:var(--cr-space-3); }
    .toolbar { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); margin-bottom:var(--cr-space-2); }
    h2 { margin:0; font-size:var(--cr-font-size-xl); }
    .intro { color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); margin:0 0 var(--cr-space-3); }
    .grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(18rem,1fr)); gap:var(--cr-space-3); }
    article { border:1px solid var(--cr-border); border-radius:var(--cr-radius-lg); background:var(--cr-surface); padding:var(--cr-space-3); display:grid; gap:var(--cr-space-2); }
    article h3 { margin:0; font-size:var(--cr-font-size-lg); overflow-wrap:anywhere; }
    .muted { color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); overflow-wrap:anywhere; margin:0; }
    .chips { display:flex; flex-wrap:wrap; gap:var(--cr-space-1); }
    .chip { border:1px solid var(--cr-border); border-radius:var(--cr-radius-sm); padding:0 var(--cr-space-1); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    .actions { display:flex; gap:var(--cr-space-2); justify-content:flex-end; }
    .message { color:var(--cr-error); font-size:var(--cr-font-size-sm); }
    .form { display:grid; gap:var(--cr-space-2); }
    .row { display:grid; grid-template-columns:repeat(auto-fit,minmax(9rem,1fr)); gap:var(--cr-space-2); }
    label { display:grid; gap:var(--cr-space-1); color:var(--cr-text-muted); font-size:var(--cr-font-size-sm); }
    .hint { font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    fieldset { border:1px solid var(--cr-border); border-radius:var(--cr-radius-md); padding:var(--cr-space-2); margin:0; display:grid; gap:var(--cr-space-2); min-width:0; }
    legend { padding:0 var(--cr-space-1); color:var(--cr-text); font-size:var(--cr-font-size-sm); }
    .section-title { text-transform:uppercase; font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); margin:var(--cr-space-1) 0 0; }
    .tabs { margin-bottom:var(--cr-space-3); }
    .host-row { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); font-size:var(--cr-font-size-sm); }
    .host-row span { overflow-wrap:anywhere; min-width:0; }
    .host-block { display:grid; gap:var(--cr-space-1); border-top:1px solid var(--cr-border); padding-top:var(--cr-space-2); }
    .host-actions { display:flex; gap:var(--cr-space-1); flex-wrap:wrap; justify-content:flex-end; }
    .manual { display:flex; align-items:center; gap:var(--cr-space-1); flex-wrap:wrap; font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    .manual code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text); overflow-wrap:anywhere; }
    .chip[data-tone="warning"] { color:var(--cr-warn); border-color:var(--cr-warn); }
    .host-error { color:var(--cr-error); font-size:var(--cr-font-size-xs); margin:0; }
  `;

  constructor() {
    super();
    this.tab = 'projects';
    this.rows = [];
    this.error = '';
    this.dialogError = '';
    this.draft = null;
    this.saving = false;
    /** @type {any} */
    this.sshStatus = null;
    this.sshError = '';
    this.sshBusy = false;
    this.connecting = '';
    /** @type {Record<string, string>} */
    this.hostErrors = {};
    this.onLanguage = () => this.requestUpdate();
  }

  connectedCallback() { super.connectedCallback(); this.refresh(); window.addEventListener('cr-lang-changed', this.onLanguage); }
  disconnectedCallback() { window.removeEventListener('cr-lang-changed', this.onLanguage); super.disconnectedCallback(); }

  async refresh() {
    try {
      const res = await cretliApiFetch('/api/projects');
      if (!res.ok) throw new Error();
      this.rows = (await res.json()).projects || [];
      this.error = '';
    } catch { this.error = t('projects.loadError'); }
    // Without hosts there is nothing to generate; skip the write.
    if (this.rows.length) await this.refreshSshConfig();
  }

  /** Regenerate the per-instance ssh config and read Include/conflict status. */
  async refreshSshConfig() {
    if (this.sshBusy) return;
    this.sshBusy = true;
    try {
      const res = await cretliApiFetch('/api/projects/ssh/config/refresh', { method: 'POST', headers, body: '{}' });
      const body = await res.json().catch(() => null);
      if (!res.ok) { this.sshError = t(sshConfigErrorKey(body)); return; }
      this.sshStatus = body;
      this.sshError = '';
    } catch { this.sshError = t('projects.ssh.loadError'); } finally { this.sshBusy = false; }
  }

  /**
   * Start `ssh -F <generated file> -- <alias>` as a task run and open it.
   * @param {any} host
   */
  async connectHost(host) {
    if (this.connecting) return;
    this.connecting = host.id;
    this.hostErrors = { ...this.hostErrors, [host.id]: '' };
    try {
      const scope = readCurrentWorkspaceScope();
      const res = await cretliApiFetch('/api/projects/ssh/connect', {
        method: 'POST', headers, body: JSON.stringify({ alias: host.alias, workspaceFolder: scope.workspaceFolder, workspaceFile: scope.workspaceFile }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.runId) { this.hostErrors = { ...this.hostErrors, [host.id]: t(sshConfigErrorKey(body)) }; return; }
      navigateSpa({ panel: 'tasks', query: { run: body.runId } }, { explicit: true });
    } catch {
      this.hostErrors = { ...this.hostErrors, [host.id]: t('projects.ssh.errors.connectUnavailable') };
    } finally { this.connecting = ''; }
  }

  /** @returns {any} */
  dialog() { return this.renderRoot.querySelector('cr-dialog'); }

  /**
   * Open the "Check key" dialog for one saved host (and its bastion).
   * @param {any} host
   */
  checkKey(host) {
    const bastion = host.jumpHostId ? allHosts(this.rows).find((h) => h.id === host.jumpHostId) || null : null;
    /** @type {any} */ (this.renderRoot.querySelector('cr-key-test-dialog'))?.open(host, bastion);
  }

  /** @param {any} [row] */
  open(row = null) {
    this.draft = toDraft(row);
    this.dialogError = '';
    this.updateComplete.then(() => this.dialog()?.show());
  }

  /** Mutate the draft in place and re-render. */
  touch() { this.draft = { ...this.draft }; }

  /**
   * @param {any} target
   * @param {string} key
   */
  bind(target, key) {
    return (/** @type {any} */ e) => { target[key] = e.target.value ?? ''; this.touch(); };
  }

  /** @param {any} body */
  describeError(body) {
    const code = KNOWN_ERRORS.has(body?.error) ? body.error : 'projectStorageUnavailable';
    const text = t(`projects.errors.${code}`);
    return body?.field ? `${text} (${body.field})` : text;
  }

  async save() {
    if (this.saving) return;
    this.saving = true;
    try {
      const id = this.draft.id;
      const previous = this.rows.find((row) => row.id === id);
      const needsConfirm = this.draft.environments.some((env) => env.kind === 'production' && env.agentOps === 'propose'
        && !previous?.environments?.some((old) => old.id === env.id && old.agentOps === 'propose' && old.kind === 'production'));
      if (needsConfirm && !(await crConfirm(t('servers.ops.productionConfirm'), { danger: true }))) return;
      const res = await cretliApiFetch(id ? `/api/projects/${encodeURIComponent(id)}` : '/api/projects', {
        method: id ? 'PATCH' : 'POST', headers, body: JSON.stringify(fromDraft(this.draft)),
      });
      if (!res.ok) {
        this.dialogError = this.describeError(await res.json().catch(() => null));
        return;
      }
      this.dialog()?.hide();
      this.draft = null;
      await this.refresh();
    } catch {
      this.dialogError = t('projects.saveError');
    } finally {
      this.saving = false;
    }
  }

  /** @param {any} row */
  async removeProject(row) {
    if (!(await crConfirm(t('projects.removeConfirm', { name: row.name }), { danger: true }))) return;
    const res = await cretliApiFetch(`/api/projects/${encodeURIComponent(row.id)}`, { method: 'DELETE' });
    if (!res.ok) this.error = this.describeError(await res.json().catch(() => null));
    else this.error = '';
    await this.refresh();
  }

  /**
   * @param {any} target
   * @param {string} key
   * @param {string} label
   * @param {{ hint?: string, textarea?: boolean, placeholder?: string }} [opts]
   */
  field(target, key, label, opts = {}) {
    const control = opts.textarea
      ? html`<cr-bar-textarea rows="3" .value=${target[key] || ''} placeholder=${opts.placeholder || ''} @input=${this.bind(target, key)}></cr-bar-textarea>`
      : html`<cr-bar-input .value=${target[key] || ''} placeholder=${opts.placeholder || ''} @input=${this.bind(target, key)}></cr-bar-input>`;
    return html`<label>${label}${control}${opts.hint ? html`<span class="hint">${opts.hint}</span>` : ''}</label>`;
  }

  /**
   * @param {any} target
   * @param {string} key
   * @param {string} label
   * @param {Array<{ value: string, label: string }>} options
   */
  select(target, key, label, options) {
    return html`<label>${label}<cr-bar-select .options=${options} .value=${target[key] || ''}
      @change=${(/** @type {any} */ e) => { target[key] = e.target.value; this.touch(); }}></cr-bar-select></label>`;
  }

  /**
   * @param {any[]} list
   * @param {number} index
   */
  dropAt(list, index) { list.splice(index, 1); this.touch(); }

  /** @param {any} env */
  renderHost(env, host, index) {
    const bastions = [{ value: '', label: t('projects.jumpHostNone') }, ...bastionCandidates(this.draft, this.rows, host.id)];
    return html`<fieldset><legend>${host.alias || t('projects.host')}</legend>
      <div class="row">
        ${this.field(host, 'alias', t('projects.alias'), { placeholder: 'web-1' })}
        ${this.field(host, 'hostname', t('projects.hostname'), { placeholder: 'web1.example.com' })}
        ${this.field(host, 'port', t('projects.port'))}
        ${this.field(host, 'user', t('projects.user'))}
      </div>
      ${this.select(host, 'jumpHostId', t('projects.jumpHost'), bastions)}
      ${this.field(host, 'egressAddress', t('projects.egressAddress'), { hint: t('projects.egressAddressHint'), placeholder: '10.0.0.1' })}
      ${this.field(host, 'keyRefs', t('projects.keyRefs'), { textarea: true, hint: t('projects.keyRefsHint') })}
      ${this.field(host, 'hostKeyFingerprints', t('projects.hostKeyFingerprints'), { textarea: true, hint: t('projects.fingerprintsHint') })}
      ${this.field(host, 'notes', t('projects.notes'), { textarea: true })}
      <div class="actions"><cr-bar-button variant="danger" @click=${() => this.dropAt(env.hosts, index)}>${t('projects.removeHost')}</cr-bar-button></div>
    </fieldset>`;
  }

  renderAccess(env, entry, index) {
    const vias = ACCESS_VIA.map((via) => ({ value: via, label: t(`projects.via.${via}`) }));
    return html`<fieldset><legend>${entry.person || t('projects.accessEntry')}</legend>
      <div class="row">
        ${this.field(entry, 'person', t('projects.person'))}
        ${this.select(entry, 'via', t('projects.viaLabel'), vias)}
        ${this.field(entry, 'keyRef', t('projects.keyRef'))}
        ${this.field(entry, 'since', t('projects.since'), { placeholder: 'YYYY-MM-DD' })}
        ${this.field(entry, 'revokedAt', t('projects.revokedAt'), { placeholder: 'YYYY-MM-DD' })}
      </div>
      ${this.field(entry, 'note', t('projects.note'))}
      <div class="actions"><cr-bar-button variant="danger" @click=${() => this.dropAt(env.access, index)}>${t('projects.removeAccess')}</cr-bar-button></div>
    </fieldset>`;
  }

  renderEnvironment(env, index) {
    const kinds = ENVIRONMENT_KINDS.map((kind) => ({ value: kind, label: t(`projects.kind.${kind}`) }));
    return html`<fieldset><legend>${env.label || t('projects.environment')}</legend>
      <div class="row">
        ${this.select(env, 'kind', t('projects.kindLabel'), kinds)}
        ${this.field(env, 'label', t('projects.label'))}
      </div>
      <div class="row">${this.select(env, 'agentOps', t('servers.ops.agentPolicy'), [{ value: 'off', label: t('servers.ops.off') }, { value: 'propose', label: t('servers.ops.propose') }])}</div>
      <div class="row">${this.select(env, 'agentRead', t('servers.agentRead'), [
        { value: 'off', label: t('servers.agentReadOff') },
        { value: 'audit', label: t('servers.agentReadAudit') },
        { value: 'audit+logs', label: t('servers.agentReadLogs') },
      ])}</div><p class="muted">${t('servers.agentReadHint')}</p>
      <div class="row">
        ${this.field(env, 'appWorkspaceFolder', t('projects.appWorkspaceFolder'))}
        ${this.field(env, 'appId', t('projects.appId'))}
      </div>
      <p class="section-title">${t('projects.hosts')}</p>
      ${env.hosts.map((host, i) => this.renderHost(env, host, i))}
      <div class="actions"><cr-bar-button @click=${() => { env.hosts.push(emptyHost()); this.touch(); }}>${t('projects.addHost')}</cr-bar-button></div>
      <p class="section-title">${t('projects.access')}</p>
      ${env.access.map((entry, i) => this.renderAccess(env, entry, i))}
      <div class="actions">
        <cr-bar-button @click=${() => { env.access.push(emptyAccess()); this.touch(); }}>${t('projects.addAccess')}</cr-bar-button>
        <cr-bar-button variant="danger" @click=${() => this.dropAt(this.draft.environments, index)}>${t('projects.removeEnvironment')}</cr-bar-button>
      </div>
    </fieldset>`;
  }

  renderForm() {
    const d = this.draft;
    return html`<div class="form">
      ${this.dialogError ? html`<p class="message" data-tone="error" role="alert">${this.dialogError}</p>` : ''}
      <div class="row">${this.field(d, 'name', t('projects.name'))}${this.field(d, 'slug', t('projects.slug'), { hint: t('projects.slugHint') })}</div>
      ${this.field(d, 'workspaceFolders', t('projects.workspaceFolders'), { textarea: true, hint: t('projects.workspaceFoldersHint') })}
      ${this.field(d, 'notes', t('projects.notes'), { textarea: true, hint: t('projects.notesHint') })}
      <p class="section-title">${t('projects.triggers')}</p>
      <span class="hint">${t('projects.triggersHint')}</span>
      ${this.field(d, 'triggerPackages', t('projects.triggerPackages'), { textarea: true, placeholder: 'com.acme.app', hint: t('projects.triggerPackagesHint') })}
      ${this.field(d, 'triggerUrls', t('projects.triggerUrls'), { textarea: true, placeholder: 'example.com\n*.example.com/admin*', hint: t('projects.triggerUrlsHint') })}
      ${this.field(d, 'triggerScreens', t('projects.triggerScreens'), { textarea: true, placeholder: '/cart* => src/cart/', hint: t('projects.triggerScreensHint') })}
      <p class="section-title">${t('projects.environments')}</p>
      ${d.environments.map((env, i) => this.renderEnvironment(env, i))}
      <div class="actions"><cr-bar-button @click=${() => { d.environments.push(emptyEnvironment()); this.touch(); }}>${t('projects.addEnvironment')}</cr-bar-button></div>
    </div>`;
  }

  /**
   * One saved host: key check, Connect, the manual command and the conflict warning.
   * @param {any} host
   * @param {Map<string, any>} statusOf
   */
  renderHostRow(host, statusOf) {
    const st = statusOf.get(host.id);
    const skipped = st?.skippedReason && SKIPPED_REASONS.includes(st.skippedReason) ? t(`projects.ssh.skipped.${st.skippedReason}`) : '';
    const error = this.hostErrors[host.id];
    return html`<div class="host-block">
      <div class="host-row">
        <span>${host.alias} · ${host.hostname}${host.keyMatches?.length ? html` · <span class="chip">${t('projects.keys.matchedChip')}</span>` : ''}${st?.conflict
          ? html` · <span class="chip" data-tone="warning" title=${t('projects.ssh.conflictHint', { keys: (st.conflictKeys || []).join(', ') })}>${t('projects.ssh.conflictChip')}</span>` : ''}</span>
        <span class="host-actions">
          <cr-bar-button @click=${() => this.checkKey(host)}>${t('projects.keys.checkKey')}</cr-bar-button>
          <cr-bar-button variant="primary" title=${t('projects.ssh.connectHint')} ?disabled=${!!this.connecting || (st && !st.inFile)}
            @click=${() => this.connectHost(host)}>${this.connecting === host.id ? t('projects.ssh.connecting') : t('projects.ssh.connect')}</cr-bar-button>
        </span>
      </div>
      ${st && !st.inFile
        ? html`<p class="manual">${t('projects.ssh.notInFile')}${skipped ? html` (${skipped})` : ''}</p>`
        : st?.manualCommand ? html`<p class="manual">${t('projects.ssh.manual')}: <code>${st.manualCommand}</code></p>` : ''}
      ${error ? html`<p class="host-error" role="alert">${error}</p>` : ''}
      <cr-server-security .host=${host} .bastion=${host.jumpHostId ? allHosts(this.rows).find((h) => h.id === host.jumpHostId) || null : null}></cr-server-security>
    </div>`;
  }

  /** @param {any} row */
  renderCard(row) {
    const hosts = (row.environments || []).reduce((n, env) => n + (env.hosts || []).length, 0);
    const statusOf = hostStatusMap(this.sshStatus);
    return html`<article>
      <h3>${row.name}</h3>
      <p class="muted">${row.slug} · ${t('projects.hostCount', { count: hosts })}</p>
      <div class="chips">${(row.environments || []).map((env) => html`<span class="chip">${env.label} · ${t(`projects.kind.${env.kind}`)}</span>`)}</div>
      ${(row.workspaceFolders || []).map((folder) => html`<p class="muted">${folder}</p>`)}
      ${(row.environments || []).flatMap((env) => (env.hosts || []).map((host) => this.renderHostRow(host, statusOf)))}
      <div class="actions">
        <cr-bar-button @click=${() => this.open(row)}>${t('projects.edit')}</cr-bar-button>
        <cr-bar-button variant="danger" @click=${() => this.removeProject(row)}>${t('projects.remove')}</cr-bar-button>
      </div>
    </article>`;
  }

  renderTabs() {
    const tab = (/** @type {string} */ id, /** @type {string} */ label) => html`<button type="button" value=${id} role="tab"
      aria-selected=${this.tab === id ? 'true' : 'false'} aria-pressed=${this.tab === id ? 'true' : 'false'}>${label}</button>`;
    return html`<cr-segmented-control class="tabs" role="tablist" .value=${this.tab}
      @cr-segmented-change=${(/** @type {any} */ e) => { this.tab = e.detail.value; }}
      @click=${(/** @type {any} */ e) => { const v = e.target?.closest?.('button')?.value; if (v) this.tab = v; }}>
      ${tab('projects', t('projects.tabProjects'))}${tab('keys', t('projects.tabKeys'))}
    </cr-segmented-control>`;
  }

  render() {
    const d = this.draft;
    if (this.tab === 'keys') {
      return html`<div class="wrap">${this.renderTabs()}<cr-ssh-keys-tab></cr-ssh-keys-tab><cr-audit-settings-card></cr-audit-settings-card></div>`;
    }
    return html`<div class="wrap">
      ${this.renderTabs()}
      <header class="toolbar"><h2>${t('projects.title')}</h2><cr-bar-button variant="primary" @click=${() => this.open()}>${t('projects.add')}</cr-bar-button></header>
      <p class="intro">${t('projects.intro')}</p>
      ${this.error ? html`<p class="message" data-tone="error" role="alert">${this.error}</p>` : ''}
      ${this.rows.length ? html`<cr-ssh-config-card .status=${this.sshStatus} .error=${this.sshError} ?busy=${this.sshBusy}
        @cr-ssh-config-refresh=${() => this.refreshSshConfig()}></cr-ssh-config-card>` : ''}
      ${this.rows.length ? html`<div class="grid">${this.rows.map((row) => this.renderCard(row))}</div>` : html`<p class="muted">${t('projects.empty')}</p>`}
      <cr-dialog .heading=${d?.id ? t('projects.edit') : t('projects.add')} @cr-dialog-close=${() => { this.draft = null; }}>
        ${d ? html`${this.renderForm()}<div slot="actions">
          <cr-bar-button @click=${() => this.dialog()?.hide()}>${t('projects.cancel')}</cr-bar-button>
          <cr-bar-button variant="primary" ?disabled=${this.saving} @click=${() => this.save()}>${t('projects.save')}</cr-bar-button>
        </div>` : ''}
      </cr-dialog>
      <cr-key-test-dialog @cr-key-matched=${() => this.refresh()}></cr-key-test-dialog>
    </div>`;
  }
}

if (!customElements.get('cr-projects-panel')) customElements.define('cr-projects-panel', CrProjectsPanel);

export { CrProjectsPanel };
export function initProjectsPanel() { /** @type {any} */ (document.querySelector('cr-projects-panel'))?.refresh(); }
