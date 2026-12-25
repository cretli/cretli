import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { createAndroidLabApi } from '../../core/api/androidLab.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { readCurrentWorkspaceScope } from '../tasks/state/workspaceScope.js';
import { AndroidLabState } from './androidLabState.js';
import { errorCodeLabel, findDuplicateEntries, findStaleEntries, fleetTile, groupDeviceRows, mergeCandidate, sortFleetRows } from './androidLabModel.js';
import './androidDeviceProjects.js';
import './androidPairingWizard.js';
import './androidUsbHelper.js';
import { getMobileBridge, MOBILE_FEATURES_EVENT } from '../../core/mobileBridge.js';
import './android-lab.scss';

const FORM_FACTORS = Object.freeze(['auto', 'phone', 'tablet']);
const MDNS_ALIAS = /\._adb-tls-connect\._tcp\.?$/;

/** Readable text of an API error code, always followed by the raw code so support can search for it. @param {string} code */
const describeCode = (code) => { const { key, params } = errorCodeLabel(code); return `${t(key, params)} (${code})`; };

/** Folder of the header workspace; empty when none is selected. */
function currentFolder() {
  try { return String(readCurrentWorkspaceScope()?.workspaceFolder || ''); } catch { return ''; }
}

/**
 * Settings → Devices → Android: all Android device management (pairing,
 * connecting known devices, registering, address update, pool/privacy/form
 * factor and deleting entries). Android Lab keeps the fleet view only.
 * Light DOM like `cr-android-lab`, so the global `.mdi` and recipe classes apply.
 */
class CrAndroidDeviceSettings extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() {
    super();
    this.workspace = '';
    this.state = new AndroidLabState({ changed: () => this.requestUpdate() });
    /** @type {{ id: string, name: string } | null} */
    this.pendingDelete = null;
    this.deleteError = '';
    this.deleteBusy = false;
    /** Bulk "Remove stale entries" dialog: `items` is what will be removed, `failures` what the server refused. */
    this.bulk = { open: false, items: [], busy: false, failures: [] };
    this.newlyPairedId = '';
    /** @type {Map<string, { host: string, port: string }>} typed but not yet added addresses */
    this.drafts = new Map();
    /** Host-wide Android pool limits loaded from `/api/settings`. */
    this.poolForm = {
      maxEmulators: 2,
      minEmulators: 0,
      idleShutdownMinutes: 30,
      pressureIdleShutdownMinutes: 5,
      memoryPressurePercent: 85,
      maxGradleBuilds: 1,
      maxAdbOps: 8,
      maxAvdQueue: 16,
      maxGradleQueue: 8,
    };
    this.poolLoaded = false;
    this.poolSaving = false;
    this.poolStatus = '';
    this.poolTone = '';
    /** Installed AVDs without a project assignment (they cannot start until approved). */
    this.unassigned = { avds: [], busy: '', error: '', done: '' };
    this.onLanguage = () => this.requestUpdate();
    this.onWorkspace = () => this.syncWorkspace();
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
    window.addEventListener(MOBILE_FEATURES_EVENT, this.onLanguage);
    window.addEventListener('cretli:workspace-changed', this.onWorkspace);
    // An explicit `.workspace` (tests, embedding) wins until the header workspace changes.
    if (!this.workspace) this.syncWorkspace();
    // Re-attached after a detach: dispose() dropped the state, so reload.
    if (this.state.disposed && this.workspace) void this.state.resume();
    void this.loadPoolSettings();
  }
  disconnectedCallback() {
    this.state.dispose();
    window.removeEventListener('cr-lang-changed', this.onLanguage);
    window.removeEventListener(MOBILE_FEATURES_EVENT, this.onLanguage);
    window.removeEventListener('cretli:workspace-changed', this.onWorkspace);
    super.disconnectedCallback();
  }
  syncWorkspace() {
    const folder = currentFolder();
    if (folder !== this.workspace) this.workspace = folder;
  }
  willUpdate(changed) {
    if (changed.has('workspace')) { this.pendingDelete = null; this.bulk = { open: false, items: [], busy: false, failures: [] }; this.deleteError = ''; this.newlyPairedId = ''; this.drafts = new Map(); this.unassigned = { avds: [], busy: '', error: '', done: '' }; void this.state.setWorkspace(this.workspace); void this.loadUnassignedAvds(); }
  }
  /** Called when the Settings tab is entered: picks up a workspace switch and reloads the fleet. */
  refresh() {
    this.syncWorkspace();
    void /** @type {any} */ (this.querySelector('cr-android-usb-helper'))?.state.refresh();
    void this.loadPoolSettings();
    void this.loadUnassignedAvds();
    return this.state.loadFleet();
  }
  async loadUnassignedAvds() {
    const workspace = this.workspace;
    if (!workspace) return;
    try {
      const data = await createAndroidLabApi({ workspaceFolder: workspace }).emulatorStatus();
      if (workspace !== this.workspace) return;
      this.unassigned = { ...this.unassigned, avds: Array.isArray(data.unassignedAvds) ? data.unassignedAvds : [] };
      this.requestUpdate();
    } catch { /* The fleet list reports connection problems; keep the last known AVDs. */ }
  }
  /** @param {string} avd @param {'project'|'clean'} mode */
  async approveAvd(avd, mode) {
    if (this.unassigned.busy) return;
    const workspace = this.workspace;
    this.unassigned = { ...this.unassigned, busy: avd, error: '', done: '' }; this.requestUpdate();
    let error = '';
    try { await createAndroidLabApi({ workspaceFolder: workspace }).approveAvd(avd, mode); }
    catch (err) { error = /** @type {any} */ (err)?.code || /** @type {any} */ (err)?.message || 'request-failed'; }
    if (workspace !== this.workspace) return;
    this.unassigned = { ...this.unassigned, busy: '', error, done: error ? '' : avd }; this.requestUpdate();
    await this.loadUnassignedAvds();
  }
  renderUnassignedAvds() {
    const { avds, busy, error, done } = this.unassigned;
    if (!avds.length && !error && !done) return nothing;
    return html`<section class="cr-card" data-android-unassigned aria-label=${t('androidLab.unassigned.title')}>
      <h4 class="cr-section-title">${t('androidLab.unassigned.title')}</h4>
      <p class="cr-hint">${t('androidLab.unassigned.intro')}</p>
      ${avds.map((avd) => html`<div class="android-lab-row" data-android-unassigned-avd=${avd}>
        <strong class="android-lab-name">${avd}</strong>
        <cr-bar-button data-android-avd-assign variant="primary" ?disabled=${Boolean(busy)} @click=${() => this.approveAvd(avd, 'project')}>${t('androidLab.unassigned.assign')}</cr-bar-button>
        <cr-bar-button data-android-avd-clean ?disabled=${Boolean(busy)} @click=${() => this.approveAvd(avd, 'clean')}>${t('androidLab.unassigned.markClean')}</cr-bar-button>
      </div>`)}
      ${done ? html`<p class="cr-status" data-tone="success" role="status">${t('androidLab.unassigned.done', { avd: done })}</p>` : nothing}
      ${error ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: describeCode(error) })}</p>` : nothing}
    </section>`;
  }
  async loadPoolSettings() {
    this.poolLoaded = false;
    this.requestUpdate();
    try {
      const res = await cretliApiFetch('/api/settings', { method: 'GET', cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (data?.androidPool && typeof data.androidPool === 'object') {
        this.poolForm = { ...this.poolForm, ...data.androidPool };
        this.poolLoaded = true;
        this.requestUpdate();
      }
    } catch {
      this.poolTone = 'error';
      this.poolStatus = t('androidPoolSettings.loadFailed');
      this.requestUpdate();
    }
  }
  updatePoolField(key, value) {
    this.poolForm = { ...this.poolForm, [key]: value };
    this.poolStatus = '';
    this.poolTone = '';
    this.requestUpdate();
  }
  async savePoolSettings() {
    if (this.poolSaving || !this.poolLoaded) return;
    this.poolSaving = true;
    this.poolStatus = '';
    this.poolTone = '';
    this.requestUpdate();
    const payload = {
      maxEmulators: Number(this.poolForm.maxEmulators),
      minEmulators: Number(this.poolForm.minEmulators),
      idleShutdownMinutes: Number(this.poolForm.idleShutdownMinutes),
      pressureIdleShutdownMinutes: Number(this.poolForm.pressureIdleShutdownMinutes),
      memoryPressurePercent: Number(this.poolForm.memoryPressurePercent),
      maxGradleBuilds: Number(this.poolForm.maxGradleBuilds),
      maxAdbOps: Number(this.poolForm.maxAdbOps),
      maxAvdQueue: Number(this.poolForm.maxAvdQueue),
      maxGradleQueue: Number(this.poolForm.maxGradleQueue),
    };
    try {
      const res = await cretliApiFetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ androidPool: payload }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        this.poolTone = 'error';
        this.poolStatus = t('androidPoolSettings.saveFailed', { error: data.message || data.error || `HTTP ${res.status}` });
      } else {
        if (data?.androidPool) this.poolForm = { ...this.poolForm, ...data.androidPool };
        this.poolTone = 'success';
        this.poolStatus = t('androidPoolSettings.saved');
      }
    } catch (err) {
      this.poolTone = 'error';
      this.poolStatus = t('androidPoolSettings.saveFailed', { error: /** @type {any} */ (err)?.message || 'request-failed' });
    } finally {
      this.poolSaving = false;
      this.requestUpdate();
    }
  }
  renderPoolSettings() {
    const f = this.poolForm;
    const numField = (key, labelKey) => html`<div class="cr-field">
      <label class="cr-field-label" for=${`android-pool-${key}`}>${t(labelKey)}</label>
      <cr-bar-input id=${`android-pool-${key}`} data-android-pool-input=${key} type="number" .value=${String(f[key])} ?disabled=${this.poolSaving || !this.poolLoaded} @input=${(e) => this.updatePoolField(key, e.target.value)}></cr-bar-input>
    </div>`;
    return html`<section class="cr-card android-pool-settings" data-android-pool-settings aria-label=${t('androidPoolSettings.title')}>
      <h4 class="cr-section-title">${t('androidPoolSettings.title')}</h4>
      <p class="cr-hint">${t('androidPoolSettings.intro')}</p>
      <div class="android-pool-settings-grid">
        ${numField('maxEmulators', 'androidPoolSettings.maxEmulators')}
        ${numField('minEmulators', 'androidPoolSettings.minEmulators')}
        ${numField('idleShutdownMinutes', 'androidPoolSettings.idleShutdownMinutes')}
        ${numField('pressureIdleShutdownMinutes', 'androidPoolSettings.pressureIdleShutdownMinutes')}
        ${numField('memoryPressurePercent', 'androidPoolSettings.memoryPressurePercent')}
        ${numField('maxGradleBuilds', 'androidPoolSettings.maxGradleBuilds')}
        ${numField('maxAdbOps', 'androidPoolSettings.maxAdbOps')}
        ${numField('maxAvdQueue', 'androidPoolSettings.maxAvdQueue')}
        ${numField('maxGradleQueue', 'androidPoolSettings.maxGradleQueue')}
      </div>
      <div class="android-lab-row">
        <cr-bar-button data-android-pool-save variant="primary" ?disabled=${this.poolSaving || !this.poolLoaded} @click=${() => this.savePoolSettings()}>${t(this.poolSaving ? 'androidPoolSettings.saving' : 'androidPoolSettings.save')}</cr-bar-button>
        ${this.poolStatus ? html`<span class="cr-status" data-tone=${this.poolTone} role="status" data-android-pool-status>${this.poolStatus}</span>` : nothing}
      </div>
    </section>`;
  }
  openPairing() {
    const wizard = /** @type {any} */ (this.querySelector('cr-android-pairing-wizard'));
    wizard?.open?.();
  }
  async onDevicePaired(device) {
    this.newlyPairedId = device?.id || '';
    this.requestUpdate();
    await this.state.loadFleet();
    this.requestUpdate();
  }
  async confirmDelete() {
    const target = this.pendingDelete;
    if (!target || this.deleteBusy) return;
    this.deleteBusy = true; this.deleteError = ''; this.requestUpdate();
    const workspace = this.workspace;
    try {
      await createAndroidLabApi({ workspaceFolder: workspace }).removeDevice(target.id);
      this.pendingDelete = null;
      if (workspace === this.workspace) await this.state.loadFleet();
    } catch (err) {
      this.deleteError = /** @type {any} */ (err)?.code || /** @type {any} */ (err)?.message || 'delete-failed';
    } finally {
      this.deleteBusy = false; this.requestUpdate();
    }
  }
  openBulkRemove() {
    const items = findStaleEntries(this.state.fleet);
    if (!items.length) return;
    this.bulk = { open: true, items, busy: false, failures: [] };
    this.requestUpdate();
  }
  closeBulkRemove() {
    if (this.bulk.busy) return;
    this.bulk = { open: false, items: [], busy: false, failures: [] };
    this.requestUpdate();
  }
  /** Removes the listed entries one by one; a refused entry (for example leased) stays and is reported. */
  async confirmBulkRemove() {
    if (this.bulk.busy || !this.bulk.items.length) return;
    const workspace = this.workspace;
    const api = createAndroidLabApi({ workspaceFolder: workspace });
    this.bulk = { ...this.bulk, busy: true, failures: [] }; this.requestUpdate();
    const failures = [];
    for (const item of this.bulk.items) {
      try { await api.removeDevice(item.id); }
      catch (err) { failures.push({ name: item.name, code: /** @type {any} */ (err)?.code || /** @type {any} */ (err)?.message || 'delete-failed' }); }
    }
    if (workspace !== this.workspace) return;
    await this.state.loadFleet();
    this.bulk = failures.length ? { ...this.bulk, items: this.bulk.items.filter((item) => failures.some((f) => f.name === item.name)), busy: false, failures } : { open: false, items: [], busy: false, failures: [] };
    this.requestUpdate();
  }
  /** Entries that could be the phone behind an ambiguous live USB/mDNS transport. @param {Record<string, any>} row */
  ambiguousCandidates(row) {
    const ids = Array.isArray(row.candidates) ? row.candidates : [];
    return ids.map((id) => this.state.fleet.find((entry) => entry.device?.id === id)).filter(Boolean);
  }
  renderEntry(row, duplicates = new Map()) {
    const s = this.state, tile = fleetTile(row, Date.now());
    const busy = Boolean(s.busyDevice);
    // An ambiguous transport also shows the error of an "Update address" attempt on one of its candidates.
    const error = s.deviceError && (s.deviceError.id === tile.id || s.deviceError.id === tile.serial || (Array.isArray(row.candidates) && row.candidates.includes(s.deviceError.id))) ? s.deviceError.code : '';
    const isNew = Boolean(this.newlyPairedId && tile.id && tile.id === this.newlyPairedId);
    const duplicate = tile.id ? duplicates.get(tile.id) : null;
    const working = busy && (s.busyDevice === tile.id || s.busyDevice === tile.serial);
    return html`<article class="android-lab-tile cr-card" data-android-device=${tile.serial} data-state=${tile.state} data-newly-paired=${isNew ? 'true' : 'false'} aria-busy=${working ? 'true' : 'false'}>
      ${isNew && !tile.testPool ? html`<div class="android-lab-paired-banner" data-android-device-new-banner>
        <span>${t('androidLab.pairing.newDeviceNotice')}</span>
        <div class="android-lab-row">
          <cr-bar-button data-android-device-add-pool variant="primary" ?disabled=${busy} @click=${() => s.patchDevice(tile.id, { testPool: true })}>${t('androidLab.pairing.addToPool')}</cr-bar-button>
        </div>
      </div>` : nothing}
      <header class="android-lab-row">
        <strong class="android-lab-name">${tile.name}</strong>
        ${tile.isCurrentDevice ? html`<span class="android-lab-pill" data-tone="info">${t('androidLab.thisDevice')}</span>` : nothing}
        <span class="android-lab-pill" data-tone=${tile.stateTone}>${t(tile.stateKey)}</span>
        ${duplicate ? html`<span class="android-lab-pill" data-tone="warning" data-android-device-duplicate=${duplicate.kind}>${t(`androidLab.settings.duplicate.${duplicate.kind}`)}</span>` : nothing}
      </header>
      <p class="cr-hint">${tile.model ? html`${tile.model} · ` : nothing}${tile.serial}</p>
      ${this.renderMergeOffer(row, tile)}
      ${tile.registered ? html`<div class="android-lab-row">
        <cr-bar-select data-android-device-form-factor aria-label=${t('androidLab.formFactorLabel')} .value=${row.device.formFactor || 'auto'} ?disabled=${busy}
          .options=${FORM_FACTORS.map((value) => ({ value, label: t(`androidLab.formFactorOption.${value}`) }))} @cr-change=${(e) => s.patchDevice(tile.id, { formFactor: e.detail.value })}></cr-bar-select>
        <cr-checkbox data-android-device-pool ?checked=${tile.testPool} ?disabled=${busy} @cr-change=${(e) => s.patchDevice(tile.id, { testPool: e.detail.checked })}>${t('androidLab.testPool')}</cr-checkbox>
        <cr-checkbox data-android-device-personal ?checked=${tile.personal} ?disabled=${busy} @cr-change=${(e) => s.patchDevice(tile.id, { personal: e.detail.checked })}>${t('androidLab.personalToggle')}</cr-checkbox>
        <cr-checkbox data-android-device-used-by-me ?checked=${tile.usedByMe} ?disabled=${busy} @cr-change=${(e) => s.patchDevice(tile.id, { usedByMe: e.detail.checked })}>${t('androidLab.usedByMeToggle')}</cr-checkbox>
        <cr-switch data-android-device-keep-awake ?checked=${tile.keepAwake} ?disabled=${busy} title=${t('androidLab.keepAwakeHint')} @cr-change=${(e) => s.patchDevice(tile.id, { keepAwake: e.detail.checked })}>${t('androidLab.keepAwake')}</cr-switch>
      </div>
      ${tile.keepAwake ? html`<p class="cr-hint" data-android-device-keep-awake-hint>${t('androidLab.keepAwakeHint')}</p>` : nothing}` : html`<p class="cr-hint" data-android-device-other-workspace=${tile.otherWorkspace || nothing}>${tile.otherWorkspace ? t('androidLab.otherWorkspaceHint', { name: tile.otherWorkspace }) : t(tile.registerable ? 'androidLab.registerHint' : 'androidLab.unregisteredHint')}</p>
        ${tile.registerable ? html`<div class="android-lab-row">
          <cr-bar-button data-android-device-register variant="primary" ?disabled=${busy} @click=${() => s.adoptDevice(tile.serial)}>${t(tile.otherWorkspace ? 'androidLab.adoptShared' : 'androidLab.register')}</cr-bar-button>
        </div>` : nothing}`}
      ${tile.registered && tile.liveAlias ? html`<p class="cr-hint" data-android-device-live-alias>${t(tile.liveAlias.rebindable ? 'androidLab.liveAliasHint' : 'androidLab.liveAliasUsbHint')}</p>
        ${tile.liveAlias.rebindable ? html`<div class="android-lab-row">
          <cr-bar-button data-android-device-rebind variant="primary" ?disabled=${busy} @click=${() => s.rebindDevice(tile.id, tile.liveAlias.serial)}>${t('androidLab.rebind')}</cr-bar-button>
        </div>` : nothing}` : nothing}
      ${tile.state === 'unregistered' && tile.ambiguous ? html`<p class="cr-hint" data-android-device-ambiguous>${t('androidLab.ambiguousHint')}</p>
        ${MDNS_ALIAS.test(tile.serial) ? html`<div class="android-lab-row">${this.ambiguousCandidates(row).map((candidate) => html`<cr-bar-button data-android-device-rebind-candidate=${candidate.device.id} ?disabled=${busy} @click=${() => s.rebindDevice(candidate.device.id, tile.serial)}>${t('androidLab.settings.updateAddressFor', { name: candidate.device.name })}</cr-bar-button>`)}</div>` : nothing}` : nothing}
      ${tile.registered ? html`<cr-android-device-projects .projects=${tile.projects} .workspace=${this.workspace} ?disabled=${busy}
        @cr-android-projects-change=${(e) => s.patchDevice(tile.id, e.detail)}></cr-android-device-projects>` : nothing}
      ${tile.registered ? this.renderNetwork(row, tile) : nothing}
      ${working ? html`<p class="cr-hint" role="status" data-android-device-working>${t('androidLab.settings.working')}</p>` : nothing}
      ${tile.registered ? html`<div class="android-lab-row">
        <cr-bar-button data-android-device-delete ?disabled=${busy || this.deleteBusy} @click=${() => { this.deleteError = ''; this.pendingDelete = { id: tile.id, name: tile.name }; this.requestUpdate(); }}>${t('androidLab.settings.delete')}</cr-bar-button>
      </div>` : nothing}
      ${error ? html`<p class="cr-status" data-tone="error" role="alert" data-android-device-error>${t('androidLab.error', { code: describeCode(error) })}</p>` : nothing}
    </article>`;
  }
  /** Offers to merge two entries of the same phone. @param {Record<string, any>} row @param {Record<string, any>} tile */
  renderMergeOffer(row, tile) {
    const other = mergeCandidate(row, this.state.fleet);
    if (!other) return nothing;
    const busy = Boolean(this.state.busyDevice);
    return html`<div class="android-lab-paired-banner" data-android-device-merge-offer>
      <span>${t('androidLab.merge.offer', { name: other.device.name, serial: other.serial })}</span>
      <div class="android-lab-row">
        <cr-bar-button data-android-device-merge variant="primary" ?disabled=${busy} @click=${() => this.state.mergeDevices(tile.id, other.device.id)}>${t('androidLab.merge.action')}</cr-bar-button>
      </div>
    </div>`;
  }
  /** Network ADB of one registered phone: TCP state, connecting and stored addresses. */
  renderNetwork(row, tile) {
    const s = this.state;
    const busy = Boolean(s.busyDevice);
    const online = row.connected || Boolean(tile.liveAlias);
    const result = s.connectResults[tile.id];
    const draft = this.drafts.get(tile.id) || { host: '', port: '' };
    const type = (key) => (e) => { this.drafts.set(tile.id, { ...(this.drafts.get(tile.id) || draft), [key]: e.target.value }); };
    const add = async () => {
      const value = this.drafts.get(tile.id);
      if (!value?.host?.trim()) return;
      await s.addEndpoint(tile.id, value.host.trim(), value.port.trim());
      if (!s.deviceError) { this.drafts.delete(tile.id); this.requestUpdate(); }
    };
    return html`<div class="android-device-network" data-android-device-network>
      <div class="android-lab-row">
        <strong class="cr-section-title">${t('androidLab.network.title')}</strong>
        <span class="android-lab-pill" data-tone=${tile.tcpipPort ? 'success' : 'neutral'} data-android-device-tcpip>${tile.tcpipPort ? t('androidLab.network.tcpipOn', { port: tile.tcpipPort }) : t('androidLab.network.tcpipUnknown')}</span>
      </div>
      <cr-checkbox data-android-device-auto-tcpip ?checked=${tile.autoTcpip} ?disabled=${busy} @cr-change=${(e) => s.patchDevice(tile.id, { autoTcpip: e.detail.checked })}>${t('androidLab.network.autoTcpip')}</cr-checkbox>
      <div class="android-lab-row">
        ${row.connected ? nothing : html`<cr-bar-button data-android-device-connect variant="primary" ?disabled=${busy} @click=${() => s.connectDevice(tile.id)}>${t('androidLab.network.connect')}</cr-bar-button>`}
        ${online ? html`<cr-bar-button data-android-device-tcpip-on ?disabled=${busy} @click=${() => s.setTcpip(tile.id, true)}>${t(tile.tcpipPort ? 'androidLab.network.readAddresses' : 'androidLab.network.enable')}</cr-bar-button>` : nothing}
        ${online && tile.tcpipPort ? html`<cr-bar-button data-android-device-tcpip-off ?disabled=${busy} title=${t('androidLab.network.disableHint')} @click=${() => s.setTcpip(tile.id, false)}>${t('androidLab.network.disable')}</cr-bar-button>` : nothing}
      </div>
      ${result ? html`<p class="cr-status" data-tone=${result.state === 'connected' ? 'success' : 'error'} role="status" data-android-device-connect-result>${result.state === 'connected'
        ? t(result.via === 'vpn' ? 'androidLab.network.connectedVpn' : 'androidLab.network.connected', { address: result.serial })
        : t('androidLab.network.connectFailed', { code: result.state })}</p>` : nothing}
      ${tile.endpoints.length ? html`<ul class="android-device-endpoints">${tile.endpoints.map((endpoint) => html`<li class="android-device-endpoint" data-android-device-endpoint=${endpoint.host}>
        <span class="android-lab-pill" data-tone=${endpoint.via === 'vpn' ? 'info' : 'neutral'}>${t(endpoint.via === 'vpn' ? 'androidLab.network.viaVpn' : 'androidLab.network.viaLan')}</span>
        <span class="android-device-address">${endpoint.host}:${endpoint.port}<span class="cr-hint">${endpoint.lastConnectedAt ? t('androidLab.network.lastConnected', { time: new Date(endpoint.lastConnectedAt).toLocaleString() }) : t('androidLab.network.neverConnected')}</span></span>
        <cr-bar-button data-android-device-endpoint-remove ?disabled=${busy} aria-label=${t('androidLab.network.forgetAddress', { address: endpoint.host })} @click=${() => s.removeEndpoint(tile.id, endpoint.host)}>${t('androidLab.network.forget')}</cr-bar-button>
      </li>`)}</ul>` : html`<p class="cr-hint">${t('androidLab.network.noAddresses')}</p>`}
      <div class="android-lab-row">
        <cr-bar-input class="android-device-host" data-android-device-endpoint-host .value=${draft.host} aria-label=${t('androidLab.network.hostLabel')} placeholder=${t('androidLab.network.hostLabel')} @input=${type('host')}></cr-bar-input>
        <cr-bar-input class="android-device-port" data-android-device-endpoint-port .value=${draft.port} aria-label=${t('androidLab.network.portLabel')} placeholder="5555" @input=${type('port')}></cr-bar-input>
        <cr-bar-button data-android-device-endpoint-add ?disabled=${busy} @click=${add}>${t('androidLab.network.addAddress')}</cr-bar-button>
      </div>
    </div>`;
  }
  renderDeleteConfirm() {
    const target = this.pendingDelete;
    return html`<cr-dialog class="android-device-delete-confirm" ?open=${Boolean(target)} .heading=${t('androidLab.settings.deleteTitle')} @cr-dialog-close=${() => { if (this.pendingDelete) { this.pendingDelete = null; this.requestUpdate(); } }}>
      ${target ? html`<div class="android-lab-consent-body" data-android-device-delete-dialog>
        <p>${t('androidLab.settings.deleteText', { name: target.name })}</p>
        ${this.deleteError ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.settings.deleteFailed', { code: describeCode(this.deleteError) })}</p>` : nothing}
      </div>
      <div slot="actions">
        <cr-bar-button @click=${() => { this.pendingDelete = null; this.requestUpdate(); }}>${t('androidLab.settings.deleteCancel')}</cr-bar-button>
        <cr-bar-button data-android-device-delete-confirm variant="danger" ?disabled=${this.deleteBusy} @click=${() => this.confirmDelete()}>${t('androidLab.settings.deleteConfirm')}</cr-bar-button>
      </div>` : nothing}
    </cr-dialog>`;
  }
  renderBulkConfirm() {
    const { open, items, busy, failures } = this.bulk;
    return html`<cr-dialog class="android-device-bulk-confirm" ?open=${open} .heading=${t('androidLab.settings.bulkTitle')} @cr-dialog-close=${() => this.closeBulkRemove()}>
      ${open ? html`<div class="android-lab-consent-body" data-android-device-bulk-dialog>
        <p>${t('androidLab.settings.bulkText', { count: items.length })}</p>
        <ul data-android-device-bulk-list>${items.map((item) => html`<li data-android-device-bulk-item=${item.id}>${item.name} <span class="cr-hint">${item.serial}</span></li>`)}</ul>
        ${failures.map((f) => html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.settings.bulkFailed', { name: f.name, code: describeCode(f.code) })}</p>`)}
      </div>
      <div slot="actions">
        <cr-bar-button ?disabled=${busy} @click=${() => this.closeBulkRemove()}>${t('androidLab.settings.deleteCancel')}</cr-bar-button>
        <cr-bar-button data-android-device-bulk-confirm variant="danger" ?disabled=${busy} @click=${() => this.confirmBulkRemove()}>${busy ? t('androidLab.settings.working') : t('androidLab.settings.bulkConfirm', { count: items.length })}</cr-bar-button>
      </div>` : nothing}
    </cr-dialog>`;
  }
  /** @param {string} group @param {string} titleKey @param {any[]} rows @param {Map<string, any>} duplicates */
  renderGroup(group, titleKey, rows, duplicates) {
    if (!rows.length) return nothing;
    return html`<section class="android-device-group" data-android-device-group=${group}>
      <h5 class="cr-section-title">${t(titleKey)} <span class="cr-hint">(${rows.length})</span></h5>
      <div class="android-lab-grid" data-android-device-list>${rows.map((row) => this.renderEntry(row, duplicates))}</div>
    </section>`;
  }
  render() {
    const s = this.state;
    if (!this.workspace) return html`<p class="cr-hint" data-android-device-no-workspace>${t('androidLab.settings.noWorkspace')}</p>`;
    // Only entries this page can act on: registered ones and unregistered host:port transports.
    const sorted = sortFleetRows(s.fleet);
    const groups = groupDeviceRows(sorted, Date.now());
    const duplicates = findDuplicateEntries(s.fleet);
    const stale = findStaleEntries(s.fleet);
    const total = groups.connected.length + groups.offline.length + groups.toRegister.length;
    return html`<section class="android-lab" aria-label=${t('androidLab.settings.title')} aria-busy=${s.fleetBusy ? 'true' : 'false'}>
      <div class="android-lab-row"><h4 class="cr-section-title">${t('androidLab.settings.title')}</h4><span class="devices-spacer"></span>
        <cr-bar-button data-android-device-pair variant="primary" @click=${() => this.openPairing()}>${t('androidLab.pairDevice')}</cr-bar-button>
        <cr-bar-button data-android-device-reconnect ?disabled=${Boolean(s.busyDevice)} @click=${() => s.reconnect()}>${s.busyDevice === '*' ? t('androidLab.settings.working') : t('androidLab.reconnect')}</cr-bar-button>
        <cr-bar-button data-android-device-refresh ?disabled=${s.fleetBusy} @click=${() => { void s.loadFleet(); void this.loadUnassignedAvds(); }}>${t('androidLab.refresh')}</cr-bar-button></div>
      <p class="cr-hint">${t('androidLab.settings.intro')}</p>
      ${getMobileBridge()?.usbAdbStatus ? html`<cr-android-usb-helper .workspace=${this.workspace}
        @cr-android-usb-registered=${() => s.loadFleet()}></cr-android-usb-helper>` : nothing}
      ${s.fleetError ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: describeCode(s.fleetError) })}</p>` : nothing}
      ${s.deviceError?.id === '*' ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: describeCode(s.deviceError.code) })}</p>` : nothing}
      <div class="android-lab-row"><h4 class="cr-section-title">${t('androidLab.settings.listTitle')}</h4><span class="devices-spacer"></span>
        ${stale.length ? html`<cr-bar-button data-android-device-bulk-remove ?disabled=${Boolean(s.busyDevice) || this.bulk.busy} @click=${() => this.openBulkRemove()}>${t('androidLab.settings.bulkRemove', { count: stale.length })}</cr-bar-button>` : nothing}</div>
      ${s.fleetLoaded && !total && !s.fleetError ? html`<p class="cr-hint" data-android-device-empty>${t('androidLab.settings.empty')}</p>` : nothing}
      ${this.renderUnassignedAvds()}
      ${this.renderGroup('connected', 'androidLab.settings.group.connected', groups.connected, duplicates)}
      ${this.renderGroup('offline', 'androidLab.settings.group.offline', groups.offline, duplicates)}
      ${this.renderGroup('to-register', 'androidLab.settings.group.toRegister', groups.toRegister, duplicates)}
      ${this.renderPoolSettings()}
      ${this.renderDeleteConfirm()}
      ${this.renderBulkConfirm()}
      <cr-android-pairing-wizard .workspace=${this.workspace} @cr-android-paired=${(e) => this.onDevicePaired(e.detail?.device)}></cr-android-pairing-wizard>
    </section>`;
  }
}
if (!customElements.get('cr-android-device-settings')) customElements.define('cr-android-device-settings', CrAndroidDeviceSettings);
export { CrAndroidDeviceSettings };

/** Reloads every mounted device settings panel (called when the tab opens). */
export function refreshAndroidDeviceSettings() {
  document.querySelectorAll('cr-android-device-settings').forEach((el) => { void /** @type {any} */ (el).refresh?.(); });
}
