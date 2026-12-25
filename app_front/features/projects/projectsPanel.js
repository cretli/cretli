import '../../components/ui/cr-form-field.js';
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
import { onWebPreviewReleased, openWebPreview, releaseWebPreview, runWebTask } from './services/webProjectActions.js';
import { renderWebProjectFields } from './views/webProjectFields.js';
import { renderWebProjectCard } from './views/webProjectCard.js';
import { SKIPPED_REASONS, hostStatusMap, sshConfigErrorKey } from './sshConfig.js';
import { crConfirm } from '../../lib/crDialogs.js';
import {
  ACCESS_VIA, ENVIRONMENT_KINDS, bastionCandidates, emptyAccess, emptyEnvironment, emptyHost, fromDraft, toDraft, linesToScreens,
} from './projectDraft.js';
import { allHosts } from './sshKeys.js';
import { WORKSPACE_COLOR_KEYS, folderErrorKey, patchWorkspaceEntry, setFolderRole } from './projectWorkspace.js';
import {
  MODULE_CAPABILITIES, RUN_PROFILE_KINDS, acceptProjectModuleCandidate, candidateToModuleDraft,
  discoverProjectModulesApi, dismissProjectModuleCandidate, draftToModulePayload, emptyModuleDraft,
  emptyRunProfileDraft, fetchProjectModules, moduleErrorKey, moduleToDraft, restoreProjectModuleCandidate,
  saveProjectModules,
} from './projectModules.js';

const headers = { 'Content-Type': 'application/json' };
const KNOWN_ERRORS = new Set([
  'projectInvalid', 'projectSecretRejected', 'projectNotFound', 'projectSlugTaken', 'projectEnvironmentUnknown',
  'projectBastionSelf', 'projectBastionUnknown', 'projectBastionChain', 'projectBastionInUse', 'projectStorageUnavailable',
  'modulePathOutsideRepo', 'modulePathMissing', 'moduleIdTaken', 'moduleNotFound',
]);

/** Tabs of the project editor (the unified Projects panel). */
const EDIT_TABS = Object.freeze(['folders', 'modules', 'appearance', 'environments', 'triggers', 'related']);

/**
 * Projects panel: the one place for projects, their workspace folders (with the
 * repo/context role), sidebar appearance, environments and hosts, triggers and
 * related projects. SSH keys stay global (the Keys tab).
 * Metadata only — the editor never asks for key contents or passwords.
 */
class CrProjectsPanel extends LitElement {
  static properties = {
    tab: { state: true }, rows: { state: true }, error: { state: true }, dialogError: { state: true }, draft: { state: true }, saving: { state: true },
    sshStatus: { state: true }, sshError: { state: true }, sshBusy: { state: true }, connecting: { state: true }, hostErrors: { state: true },
    workspaceModel: { state: true }, editTab: { state: true }, folderBusy: { state: true }, folderError: { state: true },
    newFolder: { state: true }, appearance: { state: true },
    moduleManifest: { state: true }, moduleRepoFolders: { state: true }, moduleCandidates: { state: true },
    moduleScanStats: { state: true }, moduleScanTruncated: { state: true }, moduleBusy: { state: true },
    moduleError: { state: true }, moduleEditor: { state: true },
    webLeases: { state: true }, webRoutes: { state: true }, webError: { state: true },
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
    .section-label { margin:var(--cr-space-2) 0 0; color:var(--cr-text-muted); font-size:var(--cr-font-size-xs); font-weight:600; text-transform:uppercase; letter-spacing:.04em; }
    .chips { display:flex; flex-wrap:wrap; gap:var(--cr-space-1); }
    .actions { display:flex; gap:var(--cr-space-2); justify-content:flex-end; }
    .message { color:var(--cr-error); font-size:var(--cr-font-size-sm); }
    .form { display:grid; gap:var(--cr-space-2); }
    .row { display:grid; grid-template-columns:repeat(auto-fit,minmax(9rem,1fr)); gap:var(--cr-space-2); }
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
    .host-error { color:var(--cr-error); font-size:var(--cr-font-size-xs); margin:0; }
    .folder-list { display:grid; gap:var(--cr-space-1); }
    .folder-row { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); flex-wrap:wrap; border:1px solid var(--cr-border); border-radius:var(--cr-radius-md); padding:var(--cr-space-1) var(--cr-space-2); }
    .folder-path { display:grid; min-width:0; font-size:var(--cr-font-size-sm); }
    .folder-path code { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); overflow-wrap:anywhere; }
    .folder-actions { display:flex; align-items:center; gap:var(--cr-space-1); flex-wrap:wrap; }
    .add-folder { display:flex; gap:var(--cr-space-2); align-items:flex-end; }
    .add-folder cr-bar-input { flex:1; }
    .check { display:flex; align-items:center; gap:var(--cr-space-2); color:var(--cr-text); }
    .module-toolbar { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); flex-wrap:wrap; }
    .module-list { display:grid; gap:var(--cr-space-2); }
    .module-card { border:1px solid var(--cr-border); border-radius:var(--cr-radius-md); padding:var(--cr-space-2); display:grid; gap:var(--cr-space-1); background:var(--cr-bg); }
    .module-card-head { display:flex; align-items:center; justify-content:space-between; gap:var(--cr-space-2); flex-wrap:wrap; }
    .module-title { display:flex; align-items:center; gap:var(--cr-space-1); flex-wrap:wrap; font-size:var(--cr-font-size-md); font-weight:600; }
    .module-id { font-family:var(--cr-font-mono); font-size:var(--cr-font-size-xs); color:var(--cr-text-muted); }
    .module-evidence { margin:0; padding-left:1.1rem; color:var(--cr-text-muted); font-size:var(--cr-font-size-xs); display:grid; gap:0.15rem; }
    .module-caps { display:flex; flex-wrap:wrap; gap:var(--cr-space-2); }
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
    /** `'v2'` once the unified project model is active (folders come from the registry). */
    this.workspaceModel = '';
    this.editTab = 'folders';
    this.folderBusy = false;
    this.folderError = '';
    this.newFolder = '';
    /** @type {{ label: string, color: string, icon: string, dirty: boolean }} */
    this.appearance = { label: '', color: '', icon: '', dirty: false };
    /** @type {any} */
    this.moduleManifest = null;
    /** @type {string[]} */
    this.moduleRepoFolders = [];
    /** @type {any[]} */
    this.moduleCandidates = [];
    /** @type {any} */
    this.moduleScanStats = null;
    this.moduleScanTruncated = false;
    this.moduleBusy = false;
    this.moduleError = '';
    /** @type {any} */
    this.moduleEditor = null;
    this.webLeases = {};
    this.webRoutes = {};
    this.webError = '';
    this.onWebPreviewReleased = (event) => onWebPreviewReleased(this, event);
    this.onLanguage = () => this.requestUpdate();
  }

  connectedCallback() { super.connectedCallback(); this.refresh(); window.addEventListener('cr-lang-changed', this.onLanguage); window.addEventListener('cretli-web-preview-released', this.onWebPreviewReleased); }
  disconnectedCallback() { window.removeEventListener('cr-lang-changed', this.onLanguage); window.removeEventListener('cretli-web-preview-released', this.onWebPreviewReleased); super.disconnectedCallback(); }

  async openWebPreview(mod) {
    return openWebPreview(this, mod);
  }

  async releaseWebPreview(mod) {
    return releaseWebPreview(this, mod);
  }

  async runWebTask(mod, kind) {
    return runWebTask(this, mod, kind);
  }

  async refresh() {
    try {
      const res = await cretliApiFetch('/api/projects');
      if (!res.ok) throw new Error();
      const body = await res.json();
      this.rows = body.projects || [];
      this.workspaceModel = body.workspaceModel === 'v2' ? 'v2' : '';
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
    this.folderError = '';
    this.newFolder = '';
    this.editTab = row ? 'folders' : (this.workspaceModel === 'v2' ? 'folders' : 'environments');
    const ws = row?.workspace;
    this.appearance = { label: ws?.label || '', color: ws?.color || '', icon: ws?.icon || '', dirty: false };
    this.moduleManifest = row?.moduleManifest || { version: 1, defaultModuleId: '', modules: [], dismissedCandidates: [] };
    this.moduleRepoFolders = ws
      ? (ws.folders || []).filter((f) => f.role === 'repo').map((f) => f.path)
      : (row?.workspaceFolders || []);
    this.moduleCandidates = [];
    this.moduleScanStats = null;
    this.moduleScanTruncated = false;
    this.moduleError = '';
    this.moduleEditor = null;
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
    if (body?.code && folderErrorKey(body) !== 'projects.unified.errors.generic') return t(folderErrorKey(body));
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
      if (!id && this.workspaceModel === 'v2' && !String(this.draft.folder || '').trim().startsWith('/')) {
        this.dialogError = t('projects.unified.errors.folderRequired');
        this.editTab = 'folders';
        return;
      }
      const res = await cretliApiFetch(id ? `/api/projects/${encodeURIComponent(id)}` : '/api/projects', {
        method: id ? 'PATCH' : 'POST', headers, body: JSON.stringify(fromDraft(this.draft)),
      });
      if (!res.ok) {
        this.dialogError = this.describeError(await res.json().catch(() => null));
        return;
      }
      const workspaceId = previous?.workspace?.id;
      if (workspaceId && this.appearance.dirty) {
        const out = await patchWorkspaceEntry(workspaceId, { type: 'appearance', ...this.appearance });
        if (!out.ok) { this.dialogError = t(folderErrorKey(out.body)); await this.refresh(); return; }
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
      ? html`<cr-bar-textarea rows="3" aria-label=${label} .value=${target[key] || ''} placeholder=${opts.placeholder || ''} @input=${this.bind(target, key)}></cr-bar-textarea>`
      : html`<cr-bar-input aria-label=${label} .value=${target[key] || ''} placeholder=${opts.placeholder || ''} @input=${this.bind(target, key)}></cr-bar-input>`;
    return html`<cr-form-field><label slot="label">${label}</label>${control}${opts.hint ? html`<span slot="hint">${opts.hint}</span>` : ''}</cr-form-field>`;
  }

  /**
   * @param {any} target
   * @param {string} key
   * @param {string} label
   * @param {Array<{ value: string, label: string }>} options
   */
  select(target, key, label, options) {
    return html`<cr-form-field><label slot="label">${label}</label><cr-bar-select aria-label=${label} .options=${options} .value=${target[key] || ''}
      @change=${(/** @type {any} */ e) => { target[key] = e.target.value; this.touch(); }}></cr-bar-select></cr-form-field>`;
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

  /** Saved row of the project being edited (with its `workspace` view in v2). */
  editedRow() { return this.draft?.id ? this.rows.find((row) => row.id === this.draft.id) || null : null; }

  /**
   * Run one registry-side change (folder list, default folder, role) immediately and reload.
   * @param {() => Promise<{ ok: boolean, body: any }>} action
   */
  async runFolderAction(action) {
    if (this.folderBusy) return;
    this.folderBusy = true;
    this.folderError = '';
    try {
      const out = await action();
      if (!out.ok) this.folderError = t(folderErrorKey(out.body));
      await this.refresh();
    } catch {
      this.folderError = t('projects.unified.errors.generic');
    } finally {
      this.folderBusy = false;
    }
  }

  /**
   * @param {any} ws workspace view of the row
   * @param {any} folder
   */
  renderFolderRow(ws, folder) {
    const isDefault = folder.path === ws.defaultFolder;
    const roleLabel = t('projects.unified.roleLabel', { folder: folder.name });
    return html`<div class="folder-row" data-folder=${folder.path}>
      <span class="folder-path"><span>${folder.name}
        ${isDefault ? html`<cr-badge outlined>${t('projects.unified.defaultChip')}</cr-badge>` : ''}
        ${folder.enabled ? '' : html`<cr-badge outlined>${t('projects.unified.disabledChip')}</cr-badge>`}</span>
        <code>${folder.path}</code></span>
      <span class="folder-actions">
        <cr-segmented-control class="role-toggle" aria-label=${roleLabel} .value=${folder.role}
          @click=${(/** @type {any} */ e) => {
            const value = e.target?.closest?.('button')?.value;
            if (value && value !== folder.role) this.runFolderAction(() => setFolderRole(ws.id, folder.path, value));
          }}>
          <button type="button" value="repo" aria-pressed=${folder.role === 'repo' ? 'true' : 'false'}>${t('projects.unified.roleRepo')}</button>
          <button type="button" value="context" aria-pressed=${folder.role === 'context' ? 'true' : 'false'}>${t('projects.unified.roleContext')}</button>
        </cr-segmented-control>
        ${isDefault || folder.role !== 'repo' ? '' : html`<cr-bar-button ?disabled=${this.folderBusy}
          @click=${() => this.runFolderAction(() => patchWorkspaceEntry(ws.id, { type: 'default', path: folder.path }))}>${t('projects.unified.setDefault')}</cr-bar-button>`}
        ${isDefault ? '' : html`<cr-bar-button variant="danger" ?disabled=${this.folderBusy}
          @click=${() => this.runFolderAction(() => patchWorkspaceEntry(ws.id, { type: 'remove', path: folder.path }))}>${t('projects.unified.removeFolder')}</cr-bar-button>`}
      </span>
    </div>`;
  }

  renderFoldersTab() {
    const d = this.draft;
    if (this.workspaceModel !== 'v2') {
      const saved = this.editedRow()?.workspaceFolders || [];
      return html`<p class="hint">${t('projects.unified.legacyFolders')}</p>
        ${saved.map((folder) => html`<p class="muted">${folder}</p>`)}`;
    }
    if (!d.id) {
      return this.field(d, 'folder', t('projects.unified.folder'), { hint: t('projects.unified.folderHint'), placeholder: t('projects.unified.addFolderPlaceholder') });
    }
    const ws = this.editedRow()?.workspace;
    if (!ws) return html`<p class="muted">${t('projects.unified.noWorkspace')}</p>`;
    return html`<p class="hint">${t('projects.unified.foldersHint')}</p>
      ${this.folderError ? html`<p class="message" data-tone="error" role="alert">${this.folderError}</p>` : ''}
      <div class="folder-list">${ws.folders.map((folder) => this.renderFolderRow(ws, folder))}</div>
      <div class="add-folder">
        <cr-bar-input class="add-folder-input" .value=${this.newFolder} placeholder=${t('projects.unified.addFolderPlaceholder')}
          aria-label=${t('projects.unified.addFolder')} @input=${(/** @type {any} */ e) => { this.newFolder = e.target.value ?? ''; }}></cr-bar-input>
        <cr-bar-button ?disabled=${this.folderBusy || !this.newFolder.trim().startsWith('/')}
          @click=${() => { const folderPath = this.newFolder.trim(); this.newFolder = ''; this.runFolderAction(() => patchWorkspaceEntry(ws.id, { type: 'add', path: folderPath })); }}>${t('projects.unified.addFolder')}</cr-bar-button>
      </div>`;
  }

  async loadProjectModules(projectId) {
    if (!projectId) return;
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await fetchProjectModules(projectId);
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      this.moduleRepoFolders = out.body.repoFolders || [];
    } catch {
      this.moduleError = t('projects.modules.loadError');
    } finally {
      this.moduleBusy = false;
    }
  }

  async discoverModules() {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await discoverProjectModulesApi(projectId);
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      this.moduleRepoFolders = out.body.repoFolders || [];
      this.moduleCandidates = out.body.candidates || [];
      this.moduleScanStats = out.body.stats || null;
      this.moduleScanTruncated = Boolean(out.body.truncated);
    } catch {
      this.moduleError = t('projects.modules.discoverError');
    } finally {
      this.moduleBusy = false;
    }
  }

  /** @param {any} candidate */
  async acceptCandidateDirect(candidate) {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const payload = draftToModulePayload(candidateToModuleDraft(candidate));
      const out = await acceptProjectModuleCandidate(projectId, payload);
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      this.moduleCandidates = this.moduleCandidates.filter((c) => c.key !== candidate.key);
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  /** @param {any} candidate */
  async dismissCandidate(candidate) {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await dismissProjectModuleCandidate(projectId, candidate);
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      this.moduleCandidates = this.moduleCandidates.filter((c) => c.key !== candidate.key);
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  /** @param {string} key */
  async restoreDismissedCandidate(key) {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await restoreProjectModuleCandidate(projectId, key);
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  /** @param {string} moduleId */
  async setDefaultModule(moduleId) {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    const current = this.moduleManifest || { version: 1, defaultModuleId: '', modules: [], dismissedCandidates: [] };
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await saveProjectModules(projectId, {
        version: current.version || 1,
        defaultModuleId: moduleId || '',
        modules: current.modules || [],
        dismissedCandidates: current.dismissedCandidates || [],
        ...(current.scenarios ? { scenarios: current.scenarios } : {}),
      });
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  /** @param {string} moduleId */
  async removeModule(moduleId) {
    const projectId = this.draft?.id;
    if (!projectId || this.moduleBusy) return;
    const current = this.moduleManifest || { version: 1, defaultModuleId: '', modules: [], dismissedCandidates: [] };
    const nextModules = (current.modules || []).filter((m) => m.id !== moduleId);
    const nextDefault = current.defaultModuleId === moduleId ? '' : (current.defaultModuleId || '');
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      const out = await saveProjectModules(projectId, {
        version: current.version || 1,
        defaultModuleId: nextDefault,
        modules: nextModules,
        dismissedCandidates: current.dismissedCandidates || [],
        ...(current.scenarios ? { scenarios: current.scenarios } : {}),
      });
      if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
      this.moduleManifest = out.body.manifest;
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  async saveModuleEditor() {
    const projectId = this.draft?.id;
    const ed = this.moduleEditor;
    if (!projectId || !ed || this.moduleBusy) return;
    const payload = draftToModulePayload(ed);
    this.moduleBusy = true;
    this.moduleError = '';
    try {
      if (ed.mode === 'candidate') {
        const out = await acceptProjectModuleCandidate(projectId, payload);
        if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
        this.moduleManifest = out.body.manifest;
        this.moduleCandidates = this.moduleCandidates.filter(
          (c) => !(c.repoFolder === payload.repoFolder && c.relativePath === payload.relativePath && payload.capabilities.includes(c.capability)),
        );
      } else {
        const current = this.moduleManifest || { version: 1, defaultModuleId: '', modules: [], dismissedCandidates: [] };
        const existing = [...(current.modules || [])];
        if (ed.mode === 'edit') {
          const idx = existing.findIndex((m) => m.id === ed.originalId);
          if (idx >= 0) existing[idx] = payload;
          else existing.push(payload);
        } else {
          existing.push(payload);
        }
        const nextDefault = current.defaultModuleId === ed.originalId ? payload.id : (current.defaultModuleId || '');
        const out = await saveProjectModules(projectId, {
          version: current.version || 1,
          defaultModuleId: nextDefault,
          modules: existing,
          dismissedCandidates: current.dismissedCandidates || [],
          ...(current.scenarios ? { scenarios: current.scenarios } : {}),
        });
        if (!out.ok) { this.moduleError = t(moduleErrorKey(out.body)); return; }
        this.moduleManifest = out.body.manifest;
      }
      this.moduleEditor = null;
      await this.refresh();
    } catch {
      this.moduleError = t('projects.modules.saveError');
    } finally {
      this.moduleBusy = false;
    }
  }

  renderModuleEditor() {
    const ed = this.moduleEditor;
    if (!ed) return '';
    const touchEd = () => { this.moduleEditor = { ...this.moduleEditor }; };
    const repoOptions = this.moduleRepoFolders.map((folder) => ({ value: folder, label: folder }));
    const toggleCap = (/** @type {string} */ cap, /** @type {boolean} */ on) => {
      const set = new Set(ed.capabilities || []);
      if (on) set.add(cap); else set.delete(cap);
      ed.capabilities = [...set];
      touchEd();
    };
    const kinds = RUN_PROFILE_KINDS.map((kind) => ({ value: kind, label: t(`projects.modules.profileKind.${kind}`) }));
    return html`<fieldset>
      <legend>${ed.mode === 'edit' ? t('projects.modules.editModule') : t('projects.modules.addModule')}</legend>
      <div class="row">
        <cr-form-field><label slot="label">${t('projects.modules.id')}</label><cr-bar-input aria-label=${t('projects.modules.id')} .value=${ed.id} placeholder="android-app"
          @input=${(/** @type {any} */ e) => { ed.id = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>
        <cr-form-field><label slot="label">${t('projects.modules.name')}</label><cr-bar-input aria-label=${t('projects.modules.name')} .value=${ed.name} placeholder="Mobile App"
          @input=${(/** @type {any} */ e) => { ed.name = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>
      </div>
      <div class="row">
        ${repoOptions.length
          ? html`<cr-form-field><label slot="label">${t('projects.modules.repoFolder')}</label><cr-bar-select aria-label=${t('projects.modules.repoFolder')} .options=${repoOptions} .value=${ed.repoFolder}
            @change=${(/** @type {any} */ e) => { ed.repoFolder = e.target.value ?? ''; touchEd(); }}></cr-bar-select></cr-form-field>`
          : html`<cr-form-field><label slot="label">${t('projects.modules.repoFolder')}</label><cr-bar-input aria-label=${t('projects.modules.repoFolder')} .value=${ed.repoFolder}
            @input=${(/** @type {any} */ e) => { ed.repoFolder = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>`}
        <cr-form-field><label slot="label">${t('projects.modules.relativePath')}</label><cr-bar-input aria-label=${t('projects.modules.relativePath')} .value=${ed.relativePath} placeholder="."
          @input=${(/** @type {any} */ e) => { ed.relativePath = e.target.value ?? ''; touchEd(); }}></cr-bar-input>
          <span slot="hint">${t('projects.modules.relativePathHint')}</span></cr-form-field>
      </div>
      <p class="section-title">${t('projects.modules.capabilities')}</p>
      <div class="module-caps">
        ${MODULE_CAPABILITIES.map((cap) => html`<label class="check"><input type="checkbox" .checked=${(ed.capabilities || []).includes(cap)}
          @change=${(/** @type {any} */ e) => toggleCap(cap, e.target.checked)}>${t(`projects.modules.cap.${cap}`)}</label>`)}
      </div>
      <p class="section-title">${t('projects.modules.runProfiles')}</p>
      ${(ed.runProfiles || []).map((profile, idx) => html`<div class="row">
        <cr-form-field><label slot="label">${t('projects.modules.profileId')}</label><cr-bar-input aria-label=${t('projects.modules.profileId')} .value=${profile.id}
          @input=${(/** @type {any} */ e) => { profile.id = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>
        <cr-form-field><label slot="label">${t('projects.modules.profileLabel')}</label><cr-bar-input aria-label=${t('projects.modules.profileLabel')} .value=${profile.label}
          @input=${(/** @type {any} */ e) => { profile.label = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>
        <cr-form-field><label slot="label">${t('projects.modules.profileKindLabel')}</label><cr-bar-select aria-label=${t('projects.modules.profileKindLabel')} .options=${kinds} .value=${profile.kind || 'run'}
          @change=${(/** @type {any} */ e) => { profile.kind = e.target.value ?? 'run'; touchEd(); }}></cr-bar-select></cr-form-field>
        <cr-form-field><label slot="label">${t('projects.modules.profileCommand')}</label><cr-bar-input aria-label=${t('projects.modules.profileCommand')} .value=${profile.command || ''}
          @input=${(/** @type {any} */ e) => { profile.command = e.target.value ?? ''; touchEd(); }}></cr-bar-input></cr-form-field>
        <div class="actions"><cr-bar-button variant="danger" @click=${() => { ed.runProfiles.splice(idx, 1); touchEd(); }}>${t('projects.modules.removeProfile')}</cr-bar-button></div>
      </div>`)}
      <div class="actions">
        <cr-bar-button @click=${() => { ed.runProfiles.push(emptyRunProfileDraft()); touchEd(); }}>${t('projects.modules.addProfile')}</cr-bar-button>
      </div>
      ${renderWebProjectFields(ed, touchEd)}
      <cr-form-field><label slot="label">${t('projects.notes')}</label><cr-bar-textarea aria-label=${t('projects.notes')} rows="2" .value=${ed.notes || ''}
        @input=${(/** @type {any} */ e) => { ed.notes = e.target.value ?? ''; touchEd(); }}></cr-bar-textarea></cr-form-field>
      <div class="actions">
        <cr-bar-button @click=${() => { this.moduleEditor = null; }}>${t('projects.cancel')}</cr-bar-button>
        <cr-bar-button variant="primary" ?disabled=${this.moduleBusy} @click=${() => this.saveModuleEditor()}>${t('projects.modules.saveModule')}</cr-bar-button>
      </div>
    </fieldset>`;
  }

  renderModulesTab() {
    const d = this.draft;
    if (!d?.id) return html`<p class="hint">${t('projects.modules.saveProjectFirst')}</p>`;
    const manifest = this.moduleManifest || { version: 1, defaultModuleId: '', modules: [], dismissedCandidates: [] };
    const modules = manifest.modules || [];
    const dismissed = manifest.dismissedCandidates || [];
    return html`<p class="hint">${t('projects.modules.intro')}</p>
      <div class="module-toolbar">
        <span class="hint">${t('projects.modules.manifestVersion', { version: manifest.version || 1 })}</span>
        <div class="actions">
          <cr-bar-button ?disabled=${this.moduleBusy} @click=${() => this.discoverModules()}>${t('projects.modules.discover')}</cr-bar-button>
          <cr-bar-button variant="primary" ?disabled=${this.moduleBusy}
            @click=${() => { this.moduleEditor = emptyModuleDraft(this.moduleRepoFolders[0] || ''); }}>${t('projects.modules.addModule')}</cr-bar-button>
        </div>
      </div>
      ${this.moduleError ? html`<p class="message" data-tone="error" role="alert">${this.moduleError}</p>` : ''}
      ${this.webError ? html`<p class="message" data-tone="error" role="alert">${this.webError}</p>` : ''}
      ${this.renderModuleEditor()}
      ${modules.length
        ? html`<div class="module-list">${modules.map((mod) => {
          const isDefault = manifest.defaultModuleId === mod.id;
          return html`<div class="module-card" data-module-id=${mod.id}>
            <div class="module-card-head">
              <span class="module-title">${mod.name} <code class="module-id">${mod.id}</code>
                ${isDefault ? html`<cr-badge tone="info">${t('projects.modules.defaultChip')}</cr-badge>` : ''}</span>
              <span class="folder-actions">
                ${isDefault
                  ? html`<cr-bar-button ?disabled=${this.moduleBusy} @click=${() => this.setDefaultModule('')}>${t('projects.modules.clearDefault')}</cr-bar-button>`
                  : html`<cr-bar-button ?disabled=${this.moduleBusy} @click=${() => this.setDefaultModule(mod.id)}>${t('projects.modules.setDefault')}</cr-bar-button>`}
                <cr-bar-button ?disabled=${this.moduleBusy} @click=${() => { this.moduleEditor = moduleToDraft(mod); }}>${t('projects.edit')}</cr-bar-button>
                <cr-bar-button variant="danger" ?disabled=${this.moduleBusy} @click=${() => this.removeModule(mod.id)}>${t('projects.remove')}</cr-bar-button>
              </span>
            </div>
            <p class="muted"><code>${mod.repoFolder}</code> · <code>${mod.relativePath}</code></p>
            <div class="chips">
              ${(mod.capabilities || []).map((cap) => html`<cr-badge outlined>${t(`projects.modules.cap.${cap}`)}</cr-badge>`)}
              ${(mod.runProfiles || []).map((p) => html`<cr-badge outlined>${p.label}</cr-badge>`)}
            </div>
            ${renderWebProjectCard(this, mod)}
          </div>`;
        })}</div>`
        : html`<p class="muted">${t('projects.modules.empty')}</p>`}
      ${this.moduleScanStats ? html`<p class="section-title">${t('projects.modules.discoveredTitle')}</p>
        <p class="hint">${t('projects.modules.scanSummary', {
          dirs: this.moduleScanStats.scannedDirs,
          files: this.moduleScanStats.scannedFiles,
          skipped: this.moduleScanStats.skippedDirs,
        })}${this.moduleScanTruncated ? ` · ${t('projects.modules.scanTruncated')}` : ''}</p>
        ${this.moduleCandidates.length
          ? html`<div class="module-list">${this.moduleCandidates.map((cand) => html`<div class="module-card" data-candidate-key=${cand.key}>
            <div class="module-card-head">
              <span class="module-title">${cand.suggestedName} <code class="module-id">${cand.suggestedId}</code></span>
              <span class="folder-actions">
                <cr-bar-button variant="primary" ?disabled=${this.moduleBusy} @click=${() => this.acceptCandidateDirect(cand)}>${t('projects.modules.acceptCandidate')}</cr-bar-button>
                <cr-bar-button ?disabled=${this.moduleBusy} @click=${() => { this.moduleEditor = candidateToModuleDraft(cand); }}>${t('projects.modules.editCandidate')}</cr-bar-button>
                <cr-bar-button variant="danger" ?disabled=${this.moduleBusy} @click=${() => this.dismissCandidate(cand)}>${t('projects.modules.dismissCandidate')}</cr-bar-button>
              </span>
            </div>
            <p class="muted"><code>${cand.repoFolder}</code> · <code>${cand.relativePath}</code></p>
            <div class="chips">${(cand.capabilities || []).map((cap) => html`<cr-badge outlined>${t(`projects.modules.cap.${cap}`)}</cr-badge>`)}</div>
            ${(cand.evidence || []).length ? html`<ul class="module-evidence">${cand.evidence.map((ev) => html`<li>${ev}</li>`)}</ul>` : ''}
          </div>`)}</div>`
          : html`<p class="muted">${t('projects.modules.noCandidates')}</p>`}` : ''}
      ${dismissed.length ? html`<p class="section-title">${t('projects.modules.dismissedTitle', { count: dismissed.length })}</p>
        <div class="folder-list">${dismissed.map((item) => html`<div class="folder-row">
          <span class="folder-path"><span>${item.relativePath} (${t(`projects.modules.cap.${item.capability}`)})</span><code>${item.repoFolder}</code></span>
          <cr-bar-button ?disabled=${this.moduleBusy} @click=${() => this.restoreDismissedCandidate(item.key)}>${t('projects.modules.restoreCandidate')}</cr-bar-button>
        </div>`)}</div>` : ''}`;
  }

  renderAppearanceTab() {
    if (this.workspaceModel !== 'v2' || !this.editedRow()?.workspace) return html`<p class="muted">${t('projects.unified.noWorkspace')}</p>`;
    const a = this.appearance;
    const set = (/** @type {string} */ key) => (/** @type {any} */ e) => { this.appearance = { ...this.appearance, [key]: e.target.value ?? '', dirty: true }; };
    const colors = WORKSPACE_COLOR_KEYS.map((key) => ({ value: key, label: key ? t(`workspace.color.${key}`) : t('workspace.colorNone') }));
    return html`<p class="hint">${t('projects.unified.appearanceHint')}</p>
      <cr-form-field><label slot="label">${t('projects.unified.sidebarLabel')}</label><cr-bar-input aria-label=${t('projects.unified.sidebarLabel')} class="appearance-label" .value=${a.label} @input=${set('label')}></cr-bar-input></cr-form-field>
      <div class="row">
        <cr-form-field><label slot="label">${t('projects.unified.color')}</label><cr-bar-select aria-label=${t('projects.unified.color')} .options=${colors} .value=${a.color} @change=${set('color')}></cr-bar-select></cr-form-field>
        <cr-form-field><label slot="label">${t('projects.unified.icon')}</label><cr-bar-input aria-label=${t('projects.unified.icon')} .value=${a.icon} maxlength="8" @input=${set('icon')}></cr-bar-input></cr-form-field>
      </div>`;
  }

  renderEnvironmentsTab() {
    const d = this.draft;
    return html`${d.environments.map((env, i) => this.renderEnvironment(env, i))}
      <div class="actions"><cr-bar-button @click=${() => { d.environments.push(emptyEnvironment()); this.touch(); }}>${t('projects.addEnvironment')}</cr-bar-button></div>`;
  }

  renderTriggersTab() {
    const d = this.draft;
    return html`<span class="hint">${t('projects.triggersHint')}</span>
      ${this.field(d, 'triggerPackages', t('projects.triggerPackages'), { textarea: true, placeholder: 'com.acme.app', hint: t('projects.triggerPackagesHint') })}
      ${this.field(d, 'triggerUrls', t('projects.triggerUrls'), { textarea: true, placeholder: 'example.com\n*.example.com/admin*', hint: t('projects.triggerUrlsHint') })}
      ${this.field(d, 'triggerScreens', t('projects.triggerScreens'), { textarea: true, placeholder: '/cart* => src/cart/', hint: t('projects.triggerScreensHint') })}
      ${linesToScreens(d.triggerScreens).some((entry) => !entry.pattern)
        ? html`<p class="message" data-tone="error" role="alert">${t('projects.triggerScreensEmptyPattern')}</p>` : ''}`;
  }

  renderRelatedTab() {
    const d = this.draft;
    const others = this.rows.filter((row) => row.id !== d.id);
    if (!others.length) return html`<p class="muted">${t('projects.unified.relatedEmpty')}</p>`;
    const toggle = (/** @type {string} */ id, /** @type {boolean} */ on) => {
      const set = new Set(d.relatedProjectIds || []);
      if (on) set.add(id); else set.delete(id);
      d.relatedProjectIds = [...set];
      this.touch();
    };
    return html`<p class="hint">${t('projects.unified.relatedHint')}</p>
      ${others.map((row) => html`<label class="check"><input type="checkbox" .checked=${(d.relatedProjectIds || []).includes(row.id)}
        @change=${(/** @type {any} */ e) => toggle(row.id, e.target.checked)}>${row.name}</label>`)}`;
  }

  renderEditTabs() {
    const tab = (/** @type {string} */ id) => html`<button type="button" value=${id} role="tab"
      aria-selected=${this.editTab === id ? 'true' : 'false'} aria-pressed=${this.editTab === id ? 'true' : 'false'}>${t(`projects.unified.tab${id[0].toUpperCase()}${id.slice(1)}`)}</button>`;
    return html`<cr-segmented-control class="tabs edit-tabs" role="tablist" .value=${this.editTab}
      @cr-segmented-change=${(/** @type {any} */ e) => { this.editTab = e.detail.value; }}
      @click=${(/** @type {any} */ e) => { const v = e.target?.closest?.('button')?.value; if (v && EDIT_TABS.includes(v)) this.editTab = v; }}>
      ${EDIT_TABS.map(tab)}
    </cr-segmented-control>`;
  }

  renderForm() {
    const d = this.draft;
    const body = {
      folders: () => this.renderFoldersTab(),
      modules: () => this.renderModulesTab(),
      appearance: () => this.renderAppearanceTab(),
      environments: () => this.renderEnvironmentsTab(),
      triggers: () => this.renderTriggersTab(),
      related: () => this.renderRelatedTab(),
    }[this.editTab] || (() => '');
    return html`<div class="form">
      ${this.dialogError ? html`<p class="message" data-tone="error" role="alert">${this.dialogError}</p>` : ''}
      <div class="row">${this.field(d, 'name', t('projects.name'))}${this.field(d, 'slug', t('projects.slug'), { hint: t('projects.slugHint') })}</div>
      ${this.field(d, 'notes', t('projects.notes'), { textarea: true, hint: t('projects.notesHint') })}
      ${this.renderEditTabs()}
      <div class="tab-body" data-tab=${this.editTab}>${body()}</div>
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
        <span>${host.alias} · ${host.hostname}${host.keyMatches?.length ? html` · <cr-badge outlined>${t('projects.keys.matchedChip')}</cr-badge>` : ''}${st?.conflict
          ? html` · <cr-badge tone="warn" title=${t('projects.ssh.conflictHint', { keys: (st.conflictKeys || []).join(', ') })}>${t('projects.ssh.conflictChip')}</cr-badge>` : ''}</span>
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
      ${(row.environments || []).length ? html`<h4 class="section-label">${t('projects.sectionEnvironments')}</h4>` : ''}
      <div class="chips">${(row.environments || []).map((env) => html`<cr-badge outlined>${env.label} · ${t(`projects.kind.${env.kind}`)}</cr-badge>`)}</div>
      ${(row.moduleManifest?.modules || []).length ? html`<h4 class="section-label">${t('projects.sectionModules')}</h4>
        <div class="chips">${row.moduleManifest.modules.map((mod) => html`<cr-badge tone=${row.moduleManifest.defaultModuleId === mod.id ? 'info' : ''}>${mod.name} · ${(mod.capabilities || []).join('/')}</cr-badge>`)}</div>` : ''}
      ${(row.workspace?.folders || row.workspaceFolders || []).length ? html`<h4 class="section-label">${t('projects.sectionFolders')}</h4>` : ''}
      ${row.workspace
        ? row.workspace.folders.map((folder) => html`<p class="muted">${folder.path} <cr-badge tone=${folder.role === 'repo' ? 'info' : 'neutral'} data-role=${folder.role}>${folder.role === 'repo' ? t('projects.unified.roleRepo') : t('projects.unified.roleContext')}</cr-badge></p>`)
        : (row.workspaceFolders || []).map((folder) => html`<p class="muted">${folder}</p>`)}
      ${hosts ? html`<h4 class="section-label">${t('projects.sectionHosts')}</h4>` : ''}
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
