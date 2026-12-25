import { CrWorkspaceMenu } from '../sidebar/cr-workspace-menu.js';
import { projectPickerIndex, withProjectActivity } from '../sidebar/projectPickerLookup.js';
import { createWorkspaceMarkerElement } from '../sidebar/sidebarWorkspaceMarker.js';
import { normalizePath } from '../../app/appShell/workspaceHelpers.js';
import { LitElement, html, nothing } from 'lit';
import '../../components/ui/index.js';
import './play-panel.scss';
import './playStats.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { t } from '../../i18n/index.js';
import { PlayState } from './playState.js';

export class CrPlayPanel extends LitElement {
  static properties = { view: { type: String }, mode: { type: String }, workspace: { type: String }, oauthOverrideOpen: { type: Boolean, state: true } };
  constructor() { super(); /** @type {string | undefined} */ this.initialFolder = undefined; this.mode = ''; this.workspace = ''; this.oauthOverrideOpen = false; this.errorTarget = 'folder'; this.s = new PlayState({ request: cretliApiFetch, changed: () => this.requestUpdate() }); }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    if (this.mode === 'settings') {
      this.view ||= this.workspace ? 'project' : 'global';
      void this.loadProjects();
    }
    // Redraws the visible countdown of a timed auto-approval; nothing is fetched here.
    this.countdown = setInterval(() => {
      const a = this.s.auto;
      if (!a?.expiresAt) return;
      this.requestUpdate();
      // At the time boundary the stored state is stale: fetch the real one instead of showing an enabled 00:00.
      const now = Date.now();
      if (a.active && now + this.s.autoClockSkew >= a.expiresAt && now - (this.lastExpiryRefresh || 0) > 2000) {
        this.lastExpiryRefresh = now;
        void this.s.loadAuto(a.packageName);
      }
    }, 1000);
  }
  disconnectedCallback() { this.projectMenu?.remove(); clearInterval(this.countdown); super.disconnectedCallback(); }
  async loadProjects() {
    try {
      const response = await this.s.request('/api/devices/android/play/projects', { cache: 'no-store' });
      if (!response.ok) return;
      const { projects } = await response.json();
      if (!Array.isArray(projects)) return;
      this.projects = projects;
      this.requestUpdate();
    } catch { /* The current folder and manual package entry remain available. */ }
  }
  projectPicker() {
    if (!this.projects?.length) return nothing;
    const folders = [...this.projects];
    if (!folders.some(row => row.folder === this.initialFolder)) {
      folders.unshift({ folder: this.initialFolder, packageName: '' });
    }
    const index = projectPickerIndex();
    const items = folders.map(({ folder, packageName }) => {
      const project = index.get(normalizePath(folder));
      return {
        value: folder, packageName, sidebarKey: project?.sidebarKey, icon: project?.icon, color: project?.color,
        label: project?.name || normalizePath(folder).split('/').pop() || t('settings.scopeNoFolder'),
        description: [packageName, folder].filter(Boolean).join(' · '),
      };
    });
    const current = items.find(row => row.value === this.workspace);
    return html`<label class="cr-field">
      <span class="cr-field-label">${t('devices.play.projectPicker')}</span>
      <button type="button" class="cr-picker-trigger" name="playProject" ?disabled=${this.s.busy}
        aria-haspopup="listbox" @click=${event => {
          event.stopPropagation();
          this.openProjectMenu(event.currentTarget, items);
        }}>
        ${createWorkspaceMarkerElement(current)}
        <span class="cr-picker-label">${current?.label || t('settings.scopeNoFolder')}</span>
        <span class="mdi mdi-chevron-down" aria-hidden="true"></span>
      </button>
    </label>`;
  }
  openProjectMenu(trigger, items) {
    if (!this.projectMenu) {
      const menu = new CrWorkspaceMenu();
      menu.density = 'comfortable';
      menu.classList.add('cr-uniform-controls');
      menu.packageFilter = true;
      menu.matchTriggerWidth = true;
      menu.ariaLabel = t('devices.play.projectPicker');
      menu.maxHeightPx = 420;
      menu.addEventListener('cr-workspace-change', event => {
        if (!this.s.busy && this.view === 'project') this.workspace = /** @type {CustomEvent} */ (event).detail.value;
      });
      this.projectMenu = menu;
    }
    const menu = this.projectMenu;
    if (!menu.isConnected) document.body.append(menu);
    menu.items = withProjectActivity(items);
    menu.value = this.workspace;
    menu.toggle(trigger);
  }
  updated(changes) {
    if (changes.has('view') || changes.has('workspace') || this.s.busy) this.projectMenu?.close();
    if (this.mode === 'settings' && (changes.has('view') || changes.has('workspace'))) {
      this.dispatchEvent(new CustomEvent('play-scope-change', {
        detail: { scope: this.view === 'project' ? 'folder' : 'global', folder: this.workspace },
      }));
    }
  }
  choice(name, labelKey, value, options, onChange = () => {}) {
    return html`<cr-bar-select name=${name} aria-label=${t(labelKey)}
      .value=${value} .options=${options.map(([id, key]) => ({ value: id, label: t(key) }))}
      @cr-change=${onChange}></cr-bar-select>`;
  }
  willUpdate(changes) {
    if (!changes.has('workspace')) return;
    if (this.initialFolder !== undefined && this.mode === 'settings') this.view = 'project';
    this.initialFolder ??= this.workspace;
    this.oauthOverrideOpen = false;
    for (const field of this.querySelectorAll('cr-bar-input, cr-bar-textarea, input')) /** @type {any} */ (field).value = '';
    // A project switch must not carry a broader approval mode or worktree grant across folders.
    const mode = /** @type {any} */ (this.querySelector('[name=autoMode]'));
    if (mode) mode.value = 'prepare5s';
    const trust = this.querySelector('input[name=trustWorktrees]');
    if (trust instanceof HTMLInputElement) trust.checked = false;
    const workspace = this.workspace;
    void this.s.setWorkspace(workspace).then(async () => {
      if (workspace !== this.workspace || !this.isConnected) return;
      if (!workspace) {
        if (this.mode === 'settings') await this.s.call('installation-status');
        return;
      }
      if (!this.s.status.ok) return;
      await this.s.call('release-defaults');
      if (workspace !== this.workspace || !this.isConnected) return;
      this.applyDefaults();
      void this.loadAuto();
      if (this.mode === 'settings') void this.s.loadTrust();
      if (this.mode !== 'release') await this.s.call('import/sources');
    });
  }
  value(name) { return /** @type {any} */ (this.querySelector(`[name="${name}"]`))?.value || ''; }
  field(name, label, type = 'text') { return html`<label class="cr-field"><span class="cr-field-label">${label}</span><cr-bar-input name=${name} type=${type} autocomplete="off"></cr-bar-input></label>`; }
  beginOverride() {
    this.oauthOverrideOpen = true;
    const idField = /** @type {any} */ (this.querySelector('[name=clientId]'));
    const uriField = /** @type {any} */ (this.querySelector('[name=redirectUri]'));
    if (idField && !idField.value && this.s.status.clientId) idField.value = this.s.status.clientId;
    if (uriField && !uriField.value && this.s.status.redirectUri) uriField.value = this.s.status.redirectUri;
    this.requestUpdate();
  }
  previewImport() {
    const oauth = !!this.querySelector('input[name=importOauth]:checked');
    return this.action('import/preview', {
      slug: this.value('importSlug') || undefined,
      oauth,
      ...(oauth ? { oauthTarget: this.value('importOauthTarget') || 'installation' } : {}),
    });
  }
  oauthChangeLabel(change) {
    if (change === 'same') return t('devices.play.importOauthChangeSame');
    if (change === 'replace') return t('devices.play.importOauthChangeReplace');
    return t('devices.play.importOauthChangeNew');
  }
  partLabel(status) {
    if (status === 'imported') return t('devices.play.importPartImported');
    if (status === 'write-unconfirmed') return t('devices.play.importPartWriteUnconfirmed');
    return t('devices.play.importPartFailed');
  }
  async action(name, body) {
    const workspace = this.workspace;
    // Remember which section started the call so its OAuth-URL error is shown there.
    this.errorTarget = body?.target === 'installation' ? 'installation' : 'folder';
    // Open during the click so mobile browsers can keep the settings tab available.
    const tab = name === 'oauth/connect' ? window.open('about:blank', '_blank') : null;
    if (tab) tab.opener = null;
    const result = await this.s.call(name, body);
    if (workspace !== this.workspace || !this.isConnected) { tab?.close(); return; }
    for (const field of this.querySelectorAll('[type=password]')) /** @type {any} */ (field).value = '';
    if (name === 'oauth/connect') {
      if (!result?.authorizationUrl) tab?.close();
      else if (tab && !tab.closed) tab.location.replace(result.authorizationUrl);
      else window.location.assign(result.authorizationUrl);
      return;
    }
    if (name === 'oauth/configure' && result) this.oauthOverrideOpen = false;
    if (result && !['prepare', 'submit', 'catalog', 'import/preview', 'import/apply', 'release-defaults', 'import/sources'].includes(name)) {
      await this.s.call(workspace ? 'status' : 'installation-status');
    }
    if (name === 'import/apply' && result) await this.s.call('status');
    if (name === 'import/apply' && this.s.error === 'secret-store-write-unconfirmed') { await this.s.call('status'); this.s.error = 'secret-store-write-unconfirmed'; this.requestUpdate(); }
    if (name === 'catalog' && result?.catalog) { const codes = [...(result.catalog.tracks || []).flatMap(track => (track.releases || []).flatMap(release => release.versionCodes || [])), ...(result.catalog.bundles || []).map(bundle => bundle.versionCode)].map(Number).filter(Number.isSafeInteger); const field = /** @type {any} */ (this.querySelector('[name=versionCode]')); if (field && !field.value) field.value = String(Math.max(0, ...codes) + 1); }
  }
  applyDefaults() {
    const defaults = this.s.defaults || {};
    const autoPackage = defaults.packageName || this.s.status.release?.packageName;
    for (const [name, value] of [['autoPackage', autoPackage], ['packageName', defaults.packageName], ['pl', defaults.notes?.['pl-PL']], ['en', defaults.notes?.['en-US']]]) { const field = /** @type {any} */ (this.querySelector(`[name="${name}"]`)); if (field && !field.value && value) field.value = value; }
  }
  autoPackageName() { return this.value('autoPackage').trim(); }
  loadAuto() { return this.s.loadAuto(this.autoPackageName()); }
  async enableAuto() { await this.s.setAuto(this.autoPackageName(), this.value('autoMode') || 'prepare5s'); }
  /** Turns off the setting that is currently SHOWN (not whatever is typed in the package field). */
  async disableAutoNow() { await this.s.disableAuto(this.s.autoUnconfirmedPackage || this.s.auto?.packageName || this.s.autoPackage || this.autoPackageName()); }
  async addTrust() {
    const result = await this.s.addTrust(this.value('trustPath').trim(), !!this.querySelector('input[name=trustWorktrees]:checked'));
    if (result) { const field = /** @type {any} */ (this.querySelector('[name=trustPath]')); if (field) field.value = ''; }
  }
  /** Maps a server error code of the auto-approval endpoints to a message; unknown codes are shown as-is. */
  autoErrorText(code) {
    const known = { 'trust-list-full': 'devices.play.autoErrFull', 'vault-link-unsupported': 'devices.play.autoErrLink', 'trust-path-too-broad': 'devices.play.autoErrBroad', 'trust-path-not-gradle': 'devices.play.autoErrNotGradle', 'trust-path-not-found': 'devices.play.autoErrNotFound', 'trust-path-not-directory': 'devices.play.autoErrNotDirectory', 'invalid-trust-path': 'devices.play.autoErrInvalidPath', 'owner-session-required': 'devices.play.autoErrOwner' };
    if (code === 'secret-store-write-unconfirmed') return t('devices.play.autoUnconfirmed');
    return Object.hasOwn(known, code) ? t(known[code]) : code;
  }
  /** Errors of the trusted-folder list; an unconfirmed slot write has its own state, not the package message. */
  trustErrorText(code) {
    if (code === 'trust-slot-unreadable') return t('devices.play.autoErrSlotUnreadable');
    return this.autoErrorText(code);
  }
  formatRemaining(ms) {
    const total = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
    const two = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
  }
  autoSection() {
    const s = this.s, a = s.auto, settings = this.mode === 'settings';
    const remaining = a?.expiresAt ? a.expiresAt - (Date.now() + s.autoClockSkew) : 0;
    const expired = !!a?.expiresAt && remaining <= 0;
    // The state always belongs to the package it was loaded for, whatever is typed in the field now.
    const shownPackage = a?.packageName || s.autoShownPackage || s.autoPackage || '';
    const state = s.autoUnconfirmedPackage === shownPackage && shownPackage ? 'unconfirmed' : a?.active && !expired ? a.mode : a ? 'off' : 'unknown';
    const typedPackage = this.autoPackageName();
    const time = a?.expiresAt ? new Date(a.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
    const trust = [...(s.trust?.folders || []), ...(s.trust?.repairSlots || [])];
    return html`
      <div class="play-oauth-box" data-auto-approve data-auto-state=${state}>
        <h4 class="cr-section-title">${t('devices.play.autoTitle')}</h4>
        <p class="cr-hint">${t('devices.play.autoHint')}</p>
        <div class="play-package-row"><label class="cr-field"><span class="cr-field-label">${t('devices.play.autoPackage')}</span><cr-bar-input name="autoPackage" type="text" autocomplete="off" @input=${() => this.requestUpdate()}></cr-bar-input></label><cr-bar-button ?disabled=${!this.workspace} @click=${() => this.s.loadAuto(this.autoPackageName(), false)}>${t('devices.play.autoLoad')}</cr-bar-button></div>
        ${shownPackage ? html`<p class="cr-meta-text" data-auto-package=${shownPackage}>${t('devices.play.autoShownFor', { package: shownPackage })}${typedPackage && typedPackage !== shownPackage ? html` ${t('devices.play.autoLoadHint')}` : nothing}</p>` : nothing}
        ${state === 'unconfirmed' ? html`<p class="cr-alert" role="status" data-tone="warn" data-auto-unconfirmed>${t('devices.play.autoUnconfirmed')}</p>` : nothing}
        ${state === 'timed' ? html`<p class="cr-status-bar" role="status" data-status-tone="warn" data-auto-counter>${t('devices.play.autoStateTimed', { time, remaining: this.formatRemaining(remaining) })}</p>` : nothing}
        ${state === 'prepare5s' ? html`<p class="cr-status-bar" role="status" data-status-tone="warn">${t('devices.play.autoPrepareActive')}</p>` : nothing}
        ${state === 'permanent' ? html`<p class="cr-status-bar" role="status" data-status-tone="warn" data-auto-counter>${t('devices.play.autoStatePermanent')}</p><p class="cr-alert" role="status" data-auto-permanent-warning>${t('devices.play.autoPermanentWarning')}</p>` : nothing}
        ${state === 'off' ? html`<p class="cr-meta-text" data-auto-off>${t('devices.play.autoStateOff')}</p>` : nothing}
        ${a?.packageName ? html`<p class="cr-meta-text" data-auto-used>${t('devices.play.autoUsed', { used: a.used, limit: a.limit })}</p>` : nothing}
        <div class="play-actions">
          ${settings ? html`
            <label class="cr-field"><span class="cr-field-label">${t('devices.play.autoModeLabel')}</span>
              ${this.choice('autoMode', 'devices.play.autoModeLabel', 'prepare5s', [
                ['prepare5s', 'devices.play.autoModePrepare'], ['30m', 'devices.play.autoMode30m'], ['1h', 'devices.play.autoMode1h'],
                ['4h', 'devices.play.autoMode4h'], ['eod', 'devices.play.autoModeEod'], ['permanent', 'devices.play.autoModePermanent'],
              ])}</label>
            <cr-bar-button variant="primary" ?disabled=${!this.workspace || !this.autoPackageName()} @click=${() => this.enableAuto()}>${t('devices.play.autoEnable')}</cr-bar-button>` : nothing}
          <cr-bar-button variant="danger" data-auto-disable ?disabled=${!this.workspace || !shownPackage || state === 'off' || state === 'unknown'} @click=${() => this.disableAutoNow()}>${t('devices.play.autoDisableNow')}</cr-bar-button>
        </div>
        ${s.autoError ? html`<p class="cr-alert" role="alert" data-tone="error" data-auto-error>${this.autoErrorText(s.autoError)}</p>` : nothing}
        <p class="cr-hint" data-auto-scope>${t('devices.play.autoScopeNote')}</p>
        <h4 class="cr-section-title">${t('devices.play.autoLogHeading')}</h4>
        ${a?.log?.length ? html`<ul class="play-auto-log" data-auto-log>${a.log.map((entry) => html`<li data-auto-log-entry>${t('devices.play.autoLogEntry', { time: new Date(entry.at).toLocaleTimeString(), action: entry.action, version: entry.version || '', state: entry.state || '' })}<br><span class="cr-meta-text">${entry.packageName || ''}${entry.folder ? ` · ${entry.folder}` : ''}${entry.buildFolder ? ` · ${entry.buildFolder}` : ''}</span>${entry.hash ? html`<br><code data-auto-log-hash>${entry.hash}</code>` : nothing}</li>`)}</ul>` : html`<p class="cr-meta-text">${t('devices.play.autoNoLog')}</p>`}
        ${settings ? html`
        <div data-auto-trust>
          <h4 class="cr-section-title">${t('devices.play.autoTrustTitle')}</h4>
          <p class="cr-hint">${t('devices.play.autoTrustHint')}</p>
          ${s.trustUnconfirmed ? html`<p class="cr-alert" role="status" data-tone="warn" data-trust-unconfirmed>${t('devices.play.autoTrustUnconfirmed')}</p>` : nothing}
          ${trust.length ? html`<ul class="play-auto-log">${trust.map((slot) => {
            const repair = slot.corrupt || slot.empty || slot.unconfirmed;
            const remove = html`<cr-bar-button @click=${() => this.s.removeTrust(repair ? { slot: slot.slot } : { path: slot.path })}>${t(slot.unconfirmed ? 'devices.play.autoTrustRetryRemove' : 'devices.play.autoTrustRemove')}</cr-bar-button>`;
            if (slot.empty) return html`<li data-trust-slot=${slot.slot} data-unconfirmed data-empty>${t('devices.play.autoTrustEmptyUnconfirmed', { slot: slot.slot })} ${remove}</li>`;
            if (slot.corrupt) return html`<li data-trust-slot=${slot.slot} data-corrupt>${t('devices.play.autoTrustCorrupt', { slot: slot.slot })}${slot.unconfirmed ? html` <span data-unconfirmed>${t('devices.play.autoTrustSlotUnconfirmed')}</span>` : nothing} ${remove}</li>`;
            return html`<li data-trust-slot=${slot.slot} data-trust-path=${slot.path} ?data-unconfirmed=${!!slot.unconfirmed}><span>${slot.path}</span> ${slot.worktrees ? html`<span class="cr-meta-text">${t('devices.play.autoTrustWorktreesOn')}</span>` : nothing} ${slot.duplicate ? html`<span class="cr-meta-text" data-duplicate>${t('devices.play.autoTrustDuplicate')}</span>` : nothing} ${slot.unconfirmed ? html`<span class="cr-meta-text" data-unconfirmed>${t('devices.play.autoTrustSlotUnconfirmed')}</span>` : nothing} <span class="cr-meta-text">${slot.addedAt ? new Date(slot.addedAt).toLocaleDateString() : ''}</span> ${remove}</li>`;
          })}</ul>` : html`<p class="cr-meta-text">${t('devices.play.autoTrustEmpty')}</p>`}
          ${s.trust?.blockedFolders?.length ? html`<div class="play-trust-blocked" data-trust-blocked>
            <p class="cr-hint">${t('devices.play.autoTrustBlockedHint')}</p>
            <ul class="play-auto-log">${s.trust.blockedFolders.map((entry) => html`<li data-trust-blocked-path=${entry.path}><span>${entry.path}</span> ${entry.worktrees ? html`<span class="cr-meta-text">${t('devices.play.autoTrustWorktreesOn')}</span>` : nothing} <cr-bar-button @click=${() => this.s.removeTrust({ path: entry.path })}>${t('devices.play.autoTrustRevokePath')}</cr-bar-button></li>`)}</ul>
          </div>` : nothing}
          ${this.field('trustPath', t('devices.play.autoTrustPath'))}
          <label class="cr-check"><input name="trustWorktrees" type="checkbox">${t('devices.play.autoTrustWorktrees')}</label>
          <cr-bar-button variant="primary" ?disabled=${!this.workspace} @click=${() => this.addTrust()}>${t('devices.play.autoTrustAdd')}</cr-bar-button>
          ${s.trustError ? html`<p class="cr-alert" role="alert" data-tone="error" data-trust-error>${this.trustErrorText(s.trustError)}</p>` : nothing}
        </div>` : nothing}
      </div>`;
  }
  async signing() {
    const file = /** @type {HTMLInputElement} */ (this.querySelector('[name=keystore]'))?.files?.[0];
    if (!file || file.size > 1048576) { this.s.error = t('devices.play.keystoreRequired'); this.requestUpdate(); return; }
    const workspace = this.workspace;
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (workspace !== this.workspace || !this.isConnected) return;
    let binary = ''; for (const byte of bytes) binary += String.fromCharCode(byte);
    const body = { keystore: btoa(binary), alias: this.value('alias'), storePassword: this.value('storePassword'), keyPassword: this.value('keyPassword') };
    /** @type {HTMLInputElement} */ (this.querySelector('[name=keystore]')).value = '';
    await this.action('signing', body);
  }
  render() {
    const s = this.s, r = s.status.release, request = s.status.openRequest, disabled = s.busy || !this.workspace;
    const oauthSource = s.status.oauthSource || (s.status.configured ? 'own' : 'none');
    const sourceText = t(oauthSource === 'inherited' ? 'devices.play.sourceInherited' : oauthSource === 'own' ? 'devices.play.sourceOwn' : 'devices.play.sourceNone');
    const stateText = s.status.state || t(s.status.connected ? 'devices.play.stateConnected' : s.status.reason === 'oauth-config-changed' ? 'devices.play.oauthConfigChanged' : s.status.configured ? 'devices.play.stateConfigured' : 'devices.play.stateNone');
    // A token issued for a previous client is still stored when the config changed; it must stay removable/revocable.
    const staleToken = s.status.reason === 'oauth-config-changed';
    // A folder can only drop its OWN tokens; inherited ones belong to the global connection.
    const tokenSource = s.status.tokenSource;
    const tokenStored = tokenSource ? tokenSource === 'own' : !!s.status.connected || staleToken;
    const installationConnected = this.workspace ? !!s.status.installationConnected : !!s.status.connected;
    const connectionKey = tokenSource === 'own' ? 'devices.play.connectionOwn' : tokenSource === 'inherited' ? 'devices.play.connectionInherited' : 'devices.play.connectionNone';
    const statusTone = staleToken ? 'error' : s.status.connected && s.status.signingConfigured ? 'success' : s.status.configured || s.status.signingConfigured ? 'warn' : 'muted';
    const oauthMetaTone = oauthSource === 'own' ? 'success' : oauthSource === 'inherited' ? 'info' : 'muted';
    const installation = html`
      <cr-collapsible data-installation-oauth ?open=${this.mode === 'settings' && !s.status.installationOAuth}><span slot="heading">${t('devices.play.installationOauthHeading')}</span><span slot="meta" data-tone=${s.status.installationOAuth ? 'success' : 'muted'}>${t(s.status.installationOAuth ? 'devices.play.installationOauthConfigured' : 'devices.play.sourceNone')}</span>
        <div class="cr-collapsible-body">
          <p class="cr-hint">${t('devices.play.installationOauthHint')}</p>
          ${s.status.installationOAuth ? html`<p class="cr-meta-text">${t('devices.play.oauthClientSummary', { clientId: s.status.installationOAuth.clientId, redirectUri: s.status.installationOAuth.redirectUri || '' })}</p>` : nothing}
          ${this.field('installClientId', t('devices.play.clientId'))}${this.field('installClientSecret', t('devices.play.clientSecret'), 'password')}${this.field('installRedirectUri', t('devices.play.redirectUri'))}
          <p class="cr-hint" data-global-client-warning>${t('devices.play.globalClientChangeWarning')}</p>
          <cr-bar-button variant="primary" ?disabled=${s.busy} @click=${() => this.action('oauth/configure', { target: 'installation', clientId: this.value('installClientId'), clientSecret: this.value('installClientSecret'), redirectUri: this.value('installRedirectUri') })}>${t('devices.play.installationOauthSave')}</cr-bar-button>
          <div class="play-oauth-box" data-global-connection>
            <p class="cr-meta-text" data-global-state=${installationConnected ? 'connected' : 'disconnected'}>${t('devices.play.globalConnectionState', { state: t(installationConnected ? 'devices.play.globalConnected' : 'devices.play.globalDisconnected') })}</p>
            <div class="play-actions">
              <cr-bar-button variant=${installationConnected ? 'secondary' : 'primary'} ?disabled=${s.busy || !s.status.installationOAuth} @click=${() => this.action('oauth/connect', { target: 'installation' })}>${t('devices.play.globalConnect')}</cr-bar-button>
              <cr-bar-button ?disabled=${s.busy || !installationConnected} @click=${() => this.action('oauth/disconnect', { target: 'installation', revoke: false })}>${t('devices.play.globalDisconnectLocal')}</cr-bar-button>
              <cr-bar-button variant="danger" ?disabled=${s.busy || !installationConnected} @click=${() => this.action('oauth/disconnect', { target: 'installation', revoke: true })}>${t('devices.play.globalDisconnectRevoke')}</cr-bar-button>
            </div>
            <p class="cr-hint" data-global-disconnect-warning>${t('devices.play.globalDisconnectWarning')}</p>
            ${s.status.installationOAuth ? html`
              <p class="cr-hint">${t('devices.play.callbackHint')}</p>
              ${this.field('installCallbackUrl', t('devices.play.globalCallbackLabel'), 'password')}
              ${this.errorTarget === 'installation' && (s.error === 'invalid-oauth-url' || s.error === 'invalid-or-expired-oauth-state') ? html`
                <p class="cr-alert" role="alert" data-tone="error" data-global-callback-error>${t(s.error === 'invalid-oauth-url' ? 'devices.play.globalCallbackInvalid' : 'devices.play.globalCallbackExpired')}</p>
              ` : nothing}
              <cr-bar-button ?disabled=${s.busy} @click=${() => this.action('oauth/complete', { target: 'installation', callbackUrl: this.value('installCallbackUrl').trim() })}>${t('devices.play.globalCallbackSubmit')}</cr-bar-button>
            ` : nothing}
          </div>
        </div>
      </cr-collapsible>`;
    return html`
    ${this.mode === 'settings' ? html`
      <cr-segmented-control class="play-views" compact .value=${this.view}
        aria-label=${t('devices.play.title')} @cr-segmented-change=${event => { this.view = event.detail.value; }}>
        <button type="button" value="project">${t('settings.scopeWorkspace')}</button>
        <button type="button" value="global">${t('settings.scopeGlobal')}</button>
        <button type="button" value="stats">${t('devices.play.statsTab')}</button>
      </cr-segmented-control>
      <div data-play-view="global" ?hidden=${this.view !== 'global'} class="cr-card cr-settings-card cr-form is-collapsible-card">
        ${installation}
        ${this.errorTarget === 'installation' && s.error && !['invalid-oauth-url', 'invalid-or-expired-oauth-state'].includes(s.error) ? html`<p class="cr-alert" role="alert" data-tone="error">${s.error}</p>` : nothing}
      </div>
      ${this.view === 'stats' ? html`<cr-play-stats></cr-play-stats>` : nothing}
      <div data-play-view="project" ?hidden=${this.view !== 'project'} class="cr-form">
        ${this.projectPicker()}
        ${!this.workspace ? html`<p class="cr-hint">${t('devices.play.selectProjectHint')}</p>` : nothing}
      </div>
    ` : nothing}
    <section ?hidden=${this.mode === 'settings' && (this.view !== 'project' || !this.workspace)} class="cr-card cr-settings-card cr-form" aria-label=${t(this.mode === 'settings' ? 'devices.play.settingsLink' : 'devices.play.aria')} aria-busy=${s.busy}>
      <div class="cr-card-head">
        <h3 class="cr-section-title">${t(this.mode === 'settings' ? 'devices.play.folderTitle' : 'devices.play.title')}</h3>
        <cr-bar-button ?disabled=${s.busy || (!this.workspace && this.mode !== 'settings')} @click=${() => s.call(this.workspace ? 'status' : 'installation-status')}>${t('devices.play.refresh')}</cr-bar-button>
      </div>
      ${request ? html`<div class="cr-card" data-play-request>
        <strong>${t(request.state === 'pending' ? 'devices.play.pendingApproval' : 'devices.play.running')}</strong>
        <p>${t(`sdkView.decisionAnswer.playAction.${request.action}`)} ${request.action === 'trust_folder' ? nothing : html`· ${request.versionName} (${request.versionCode ?? request.versionCodes?.join(', ')}) · ${t(`chatWidgets.consent.play.track.${request.track}`)}`}</p>
        <cr-bar-button variant="primary" @click=${() => navigateSpa({ panel: 'chat', resource: { type: 'chat', id: request.chatId } }, { explicit: true })}>${t('devices.play.goToChat')}</cr-bar-button>
      </div>` : r?.state === 'ready' && this.mode !== 'settings' ? html`<p class="cr-hint" data-play-ready>${t('devices.play.readyWithoutCard', { version: r.versionName })}</p>` : nothing}
      ${this.mode === 'release' ? html`
        <p class="cr-hint">${t('devices.play.intro')}</p>
        <cr-bar-button data-play-settings @click=${() => navigateSpa({ panel: 'settings', settingsTab: 'android-play' }, { explicit: true })}>${t('devices.play.settingsLink')}</cr-bar-button>
      ` : html`
        ${this.mode === 'settings' ? nothing : installation}
        ${this.mode === 'settings' ? html`<p class="cr-hint">${t('devices.play.folderHint')}</p>` : nothing}
      `}
      ${this.workspace ? html`<p class="cr-status-bar" role="status" data-status-tone=${statusTone}>${stateText} · ${t('devices.play.signing', { state: s.status.signingConfigured ? t('devices.play.signingConfigured') : t('devices.play.signingMissing') })}</p>` : nothing}
      ${this.workspace ? this.autoSection() : nothing}
      ${this.mode !== 'release' && this.workspace ? html`
      <div class="play-oauth-box">
        <div class="cr-row play-source-row" data-oauth-source=${oauthSource}>
          <span>${t('devices.play.oauthSourceLabel', { source: sourceText })}</span>
          <span data-token-source=${tokenSource || 'none'}>${t(connectionKey)}</span>
          ${oauthSource === 'inherited' ? html`<cr-bar-button ?disabled=${disabled} @click=${() => this.beginOverride()}>${t('devices.play.oauthOverride')}</cr-bar-button>` : nothing}
          ${oauthSource === 'own' && s.status.installationOAuth ? html`<cr-bar-button ?disabled=${disabled} @click=${() => this.action('oauth/reset', {})}>${t('devices.play.oauthReset')}</cr-bar-button>` : nothing}
        </div>
        ${s.status.clientId ? html`<p class="cr-meta-text" data-oauth-summary>${t('devices.play.oauthClientSummary', { clientId: s.status.clientId, redirectUri: s.status.redirectUri || '' })}</p>` : nothing}
        ${s.status.fingerprint ? html`<p class="cr-meta-text">${t('devices.play.fingerprint', { value: s.status.fingerprint })}</p>` : nothing}
      </div>
      <div class="play-actions" data-disconnect-actions>
        <cr-bar-button variant=${s.status.configured && !s.status.connected ? 'primary' : 'secondary'} ?disabled=${disabled || !s.status.configured} @click=${() => this.action('oauth/connect', {})}>${t(tokenSource === 'inherited' ? 'devices.play.connectOverride' : 'devices.play.connect')}</cr-bar-button>
        <cr-bar-button ?disabled=${disabled || !tokenStored} @click=${() => this.action('oauth/disconnect', { revoke: false })}>${t('devices.play.disconnectLocal')}</cr-bar-button>
        <cr-bar-button variant="danger" ?disabled=${disabled || !tokenStored} @click=${() => this.action('oauth/disconnect', { revoke: true })}>${t('devices.play.disconnectRevoke')}</cr-bar-button>
      </div>
      ${s.status.configured ? html`
        <div class="play-oauth-box">
          <p class="cr-hint">${t('devices.play.callbackHint')}</p>
          ${this.field('callbackUrl', t('devices.play.callbackLabel'), 'password')}
          <cr-bar-button ?disabled=${disabled} @click=${() => this.action('oauth/complete', { callbackUrl: this.value('callbackUrl').trim() })}>${t('devices.play.callbackSubmit')}</cr-bar-button>
          ${this.errorTarget !== 'installation' && (s.error === 'invalid-oauth-url' || s.error === 'invalid-or-expired-oauth-state') ? html`
            <p class="cr-alert" role="alert" data-tone="error">${t(s.error === 'invalid-oauth-url' ? 'devices.play.callbackInvalid' : 'devices.play.callbackExpired')}</p>
          ` : nothing}
        </div>
      ` : nothing}
      ${staleToken ? html`<p class="cr-alert" role="status" data-stale-token>${t('devices.play.staleTokenHint', { clientId: s.status.clientId || '' })}</p>` : nothing}
      ${staleToken && tokenSource === 'own' && s.status.installationConnected ? html`<p class="cr-alert" role="status" data-stale-use-global>${t('devices.play.staleOwnUseGlobalHint')}</p>` : nothing}
      <p class="cr-hint" data-disconnect-warning>${t('devices.play.disconnectRevokeWarning')} ${t('devices.play.folderDisconnectWarning')}</p>
      <cr-collapsible data-folder-oauth ?open=${this.oauthOverrideOpen} @cr-collapsible-toggle=${(/** @type {CustomEvent} */ e) => { this.oauthOverrideOpen = !!e.detail?.open; }}><span slot="heading">${t('devices.play.oauthHeading')}</span><span slot="meta" data-tone=${oauthMetaTone}>${sourceText}</span>
        <div class="cr-collapsible-body">
          ${this.field('clientId', t('devices.play.clientId'))}${this.field('clientSecret', t('devices.play.clientSecret'), 'password')}${this.field('redirectUri', t('devices.play.redirectUri'))}
          <cr-bar-button variant="primary" ?disabled=${disabled} @click=${() => this.action('oauth/configure', { target: 'folder', clientId: this.value('clientId'), clientSecret: this.value('clientSecret'), redirectUri: this.value('redirectUri') })}>${t('devices.play.oauthSave')}</cr-bar-button>
        </div>
      </cr-collapsible>
      <cr-collapsible><span slot="heading">${t('devices.play.importHeading')}</span>
        <div class="cr-collapsible-body">
          ${s.importSources?.available ? html`<label class="cr-field"><span class="cr-field-label">${t('devices.play.importApp')}</span><cr-bar-select name="importSlug" aria-label=${t('devices.play.importApp')} .options=${[{ value: '', label: t('devices.play.importNoApp') }, ...s.importSources.apps.map(value => ({ value, label: value }))]} @cr-change=${() => s.invalidatePreview()}></cr-bar-select></label>
            <label class="cr-check"><input name="importOauth" type="checkbox" ?checked=${s.importSources.oauthFile} @change=${() => s.invalidatePreview()}>${t('devices.play.importOauth')}</label>
            <label class="cr-field"><span class="cr-field-label">${t('devices.play.importOauthTarget')}</span>${this.choice('importOauthTarget', 'devices.play.importOauthTarget', 'installation', [['installation', 'devices.play.importOauthTargetInstallation'], ['folder', 'devices.play.importOauthTargetFolder']], () => s.invalidatePreview())}</label>
            <cr-bar-button ?disabled=${disabled} @click=${() => this.previewImport()}>${t('devices.play.importPreview')}</cr-bar-button>
          ` : html`<p class="cr-hint">${t('devices.play.importUnavailable')}</p>`}
          ${s.importPreview ? html`<div data-import-review><h4>${t('devices.play.importReview')}</h4>${s.importPreview.oauth ? html`<p>${t('devices.play.importClient', { value: s.importPreview.oauth.clientId })}</p><p>${t(s.importPreview.oauth.target === 'installation' ? 'devices.play.importTargetInstallation' : 'devices.play.importTargetFolder')}</p><p>${t('devices.play.importRedirect', { value: s.importPreview.oauth.redirectUri })} · ${this.oauthChangeLabel(s.importPreview.oauth.change)}</p>${s.importPreview.oauth.change === 'replace' ? html`<p>${t('devices.play.importOauthReplaceWarning')}</p>` : nothing}` : nothing}${s.importPreview.signing ? html`<p>${t('devices.play.importSigningTargetFolder')}</p><p>${t('devices.play.importAlias', { value: s.importPreview.signing.alias })}</p><p>${t('devices.play.importFingerprint', { value: s.importPreview.signing.fingerprint })}</p>${s.importPreview.signing.replacesFingerprint ? html`<p>${t('devices.play.importReplaceWarning')}</p>` : nothing}` : nothing}<cr-bar-button variant="primary" ?disabled=${disabled} @click=${() => this.action('import/apply', { previewId: s.importPreview.previewId })}>${t('devices.play.importApply')}</cr-bar-button></div>` : nothing}
          ${s.importPartial ? html`<p class="cr-alert" role="alert" data-tone="error" data-import-partial>${t('devices.play.importPartial', { oauth: this.partLabel(s.importPartial.oauth?.status), signing: this.partLabel(s.importPartial.signing?.status) })}</p>` : nothing}
        </div>
      </cr-collapsible>
      <cr-collapsible><span slot="heading">${t('devices.play.keyHeading')}</span><span slot="meta" data-tone=${s.status.signingConfigured ? 'success' : 'muted'}>${t(s.status.signingConfigured ? 'devices.play.sourceOwn' : 'devices.play.sourceNone')}</span>
        <div class="cr-collapsible-body">
          <label class="cr-field"><span class="cr-field-label">${t('devices.play.keystore')}</span><input name="keystore" type="file" accept=".jks,.keystore,.p12"></label>
          ${this.field('alias', t('devices.play.alias'))}${this.field('storePassword', t('devices.play.storePassword'), 'password')}${this.field('keyPassword', t('devices.play.keyPassword'), 'password')}
          <cr-bar-button variant="primary" ?disabled=${disabled} @click=${() => this.signing()}>${t('devices.play.keySave')}</cr-bar-button>
        </div>
      </cr-collapsible>
      ` : nothing}
      ${this.mode !== 'settings' ? html`
      ${this.field('packageName', t('devices.play.packageName'))}<cr-bar-button ?disabled=${disabled || !s.status.connected} @click=${() => this.action('catalog', { packageName: this.value('packageName') })}>${t('devices.play.catalog')}</cr-bar-button>
      ${s.status.catalog ? html`<pre class="devices-command">${JSON.stringify(s.status.catalog, null, 2)}</pre>` : nothing}
      ${this.field('versionCode', t('devices.play.versionCode'), 'number')}${this.field('versionName', t('devices.play.versionName'))}${this.field('uploadCertificate', t('devices.play.uploadCertificate'))}
      <label class="cr-field"><span class="cr-field-label">${t('devices.play.trackLabel')}</span>
        ${this.choice('track', 'devices.play.trackLabel', 'internal', [['production', 'devices.play.trackProduction'], ['internal', 'devices.play.trackInternal']])}</label>
      <label class="cr-field"><span class="cr-field-label">${t('devices.play.notesPl')}</span><cr-bar-textarea name="pl"></cr-bar-textarea></label>
      <label class="cr-field"><span class="cr-field-label">${t('devices.play.notesEn')}</span><cr-bar-textarea name="en"></cr-bar-textarea></label>
      <cr-bar-button variant="primary" ?disabled=${disabled || !s.status.connected || !s.status.signingConfigured} @click=${() => this.action('prepare', { packageName: this.value('packageName'), versionCode: Number(this.value('versionCode')), versionName: this.value('versionName'), track: this.value('track') || 'production', uploadCertificate: this.value('uploadCertificate'), notes: { 'pl-PL': this.value('pl'), 'en-US': this.value('en') } })}>${t('devices.play.prepare')}</cr-bar-button>
      ` : nothing}
      ${s.busy ? html`<p class="cr-hint" role="status">${t('devices.play.working')}</p>` : nothing}
      ${s.error && (this.mode !== 'settings' || this.errorTarget !== 'installation') && !['invalid-oauth-url', 'invalid-or-expired-oauth-state'].includes(s.error) ? html`<p class="cr-alert" role="alert" data-tone="error">${['import-preview-stale', 'import-source-changed'].includes(s.error) ? t('devices.play.importRetryPreview') : ['import-not-configured', 'unsafe-import-directory'].includes(s.error) ? t('devices.play.importUnavailable') : s.error === 'secret-store-write-unconfirmed' ? html`${t('devices.play.importWriteUnconfirmed')} ${t('devices.play.importRetryPreview')}` : s.error}</p>` : nothing}
      ${r && this.mode !== 'settings' ? html`<div class="cr-card" data-play-review><h4>${t('devices.play.reviewTitle')}</h4><dl>
        <dt>${t('devices.play.colState')}</dt><dd>${r.state}</dd><dt>${t('devices.play.colPackage')}</dt><dd>${r.packageName}</dd><dt>${t('devices.play.colVersion')}</dt><dd>${r.versionName} (${r.versionCode})</dd><dt>${t('devices.play.colHash')}</dt><dd>${r.hash}</dd><dt>${t('devices.play.colCertificate')}</dt><dd>${r.fingerprint}</dd><dt>${t('devices.play.colCompared')}</dt><dd>${t(r.certificateCompared ? 'devices.play.comparedYes' : 'devices.play.comparedNo')}</dd><dt>${t('devices.play.colTrack')}</dt><dd>${t(r.target === 'internal' ? 'devices.play.trackValueInternal' : 'devices.play.trackValue')}</dd></dl>
        <p>${t('devices.play.notesLinePl', { text: r.notes?.['pl-PL'] || '' })}</p><p>${t('devices.play.notesLineEn', { text: r.notes?.['en-US'] || '' })}</p>
        <p class="cr-hint">${t(r.target === 'internal' ? 'devices.play.commitHintInternal' : 'devices.play.commitHint')}</p>
        <cr-bar-button ?disabled=${disabled} @click=${() => this.action('reconcile', { id: r.id, confirmation: this.value('confirmation') })}>${t('devices.play.reconcile')}</cr-bar-button>
        ${this.field('confirmation', t(r.target === 'internal' ? 'devices.play.confirmationInternal' : 'devices.play.confirmation'))}
        <cr-bar-button variant="primary" ?disabled=${disabled || r.state !== 'ready'} @click=${() => this.action('submit', { id: r.id, hash: r.hash, packageName: r.packageName, versionCode: r.versionCode, target: r.target || 'production', confirm: this.value('confirmation') })}>${t(r.target === 'internal' ? 'devices.play.submitInternal' : 'devices.play.submit')}</cr-bar-button>
      </div>` : nothing}
    </section>`;
  }
}
if (!customElements.get('cr-play-panel')) customElements.define('cr-play-panel', CrPlayPanel);
