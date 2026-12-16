import { LitElement, html, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import '../../components/ui/index.js';
import { AndroidLabState } from './androidLabState.js';
import { fleetTile, isActiveRun, isDeviceInRun, RELEASE_PERMANENT, RELEASE_PRESETS, releaseActionLabel, releaseOptionLabel, sortFleetRows } from './androidLabModel.js';
import { renderHistory, renderPreview, renderRun } from './androidLabResults.js';
import './android-lab.scss';

/**
 * Android Lab: fleet grid with release windows, test start (with the build
 * consent dialog), live progress, result matrix and history. Light DOM like
 * `cr-android-panel`, so the global `.mdi` and recipe classes apply.
 * Fires `cr-android-observe` ({ serial }) so the parent opens its live view
 * in read-only `observe` mode.
 */
class CrAndroidLab extends LitElement {
  static properties = { workspace: { type: String } };
  constructor() {
    super();
    this.workspace = '';
    this.state = new AndroidLabState({ changed: () => this.requestUpdate() });
    /** @type {{ columnKey: string, rowKey: string } | null} */
    this.preview = null;
    /** @type {Map<string, number | 'permanent'>} */
    this.releaseMinutes = new Map();
    /** @type {{ id: string, name: string } | null} */
    this.pendingPermanentRelease = null;
    this.compareIds = { before: '', after: '' };
    this.onLanguage = () => this.requestUpdate();
  }
  createRenderRoot() { return this; }
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener('cr-lang-changed', this.onLanguage);
    // Re-attached after a detach: dispose() stopped polling and dropped thumbnails, so reload.
    if (this.state.disposed && this.workspace) void this.state.resume();
    // Release countdowns tick locally; no request is made.
    this.ticker = setInterval(() => { if (this.state.fleet.some((row) => row.releaseUntil)) this.requestUpdate(); }, 1000);
  }
  disconnectedCallback() {
    clearInterval(this.ticker); this.state.dispose(); window.removeEventListener('cr-lang-changed', this.onLanguage);
    super.disconnectedCallback();
  }
  willUpdate(changed) {
    if (changed.has('workspace')) { this.preview = null; this.pendingPermanentRelease = null; this.compareIds = { before: '', after: '' }; void this.state.setWorkspace(this.workspace); }
  }
  /** Device management lives in Settings → Connection → Devices. */
  openSettings() {
    navigateSpa({ panel: 'settings', settingsTab: 'connection-devices' }, { explicit: true });
  }
  observe(serial) {
    this.dispatchEvent(new CustomEvent('cr-android-observe', { detail: { serial }, bubbles: true, composed: true }));
  }
  setPreview(preview) { this.preview = preview; this.requestUpdate(); }
  setCompare(side, id) {
    this.compareIds = { ...this.compareIds, [side]: id };
    void this.state.compare(this.compareIds.before, this.compareIds.after);
  }
  renderTile(row, now) {
    const s = this.state, tile = fleetTile(row, now);
    const busy = Boolean(s.busyDevice);
    const releaseChoice = this.releaseMinutes.get(tile.id) ?? RELEASE_PRESETS[1];
    const releaseBtn = releaseActionLabel(releaseChoice);
    const thumb = s.thumbs.get(tile.serial);
    const error = s.deviceError && (s.deviceError.id === tile.id || s.deviceError.id === tile.serial) ? s.deviceError.code : '';
    const inRun = isActiveRun(s.run) && (s.run.devices || []).some((d) => d.serial === tile.serial && isDeviceInRun(d.status));
    return html`<article class="android-lab-tile cr-card" data-android-lab-tile=${tile.serial} data-state=${tile.state} data-current-device=${tile.isCurrentDevice ? 'true' : 'false'}>
      <header class="android-lab-row">
        <cr-checkbox data-android-lab-select=${tile.target} aria-label=${t('androidLab.selectForRun', { name: tile.name })} ?checked=${s.selected.includes(tile.target)} ?disabled=${!tile.target || tile.state === 'unregistered'}
          @cr-change=${() => s.toggleDevice(tile.target)}></cr-checkbox>
        <strong class="android-lab-name">${tile.name}</strong>
        ${tile.isCurrentDevice ? html`<span class="android-lab-pill" data-tone="info" data-android-lab-this-device>${t('androidLab.thisDevice')}</span>` : nothing}
        <span class="android-lab-pill" data-tone=${tile.stateTone}>${t(tile.stateKey)}</span>
      </header>
      <p class="cr-hint">${tile.model ? html`${tile.model} · ` : nothing}${tile.formFactor ? t(`androidLab.formFactor.${tile.formFactor}`) : nothing}
        ${tile.android ? html` · ${t('androidLab.androidVersion', { version: tile.android.version, sdk: tile.android.sdk ?? '?' })}` : nothing}
        ${tile.battery ? html` · ${t(tile.battery.charging ? 'androidLab.batteryCharging' : 'androidLab.battery', { level: tile.battery.level })}` : nothing}</p>
      <div class="android-lab-badges">
        ${tile.use ? html`<span class="android-lab-pill" data-tone=${tile.use === 'free' ? 'success' : 'warning'} title=${tile.useReason || nothing}>${t(`androidLab.use.${tile.use}`)}</span>` : nothing}
        ${tile.lease ? html`<span class="android-lab-pill" data-tone="running" data-android-lab-lease=${tile.lease.ownerType || 'other'} title=${tile.lease.owner}>${t(tile.lease.key, tile.lease.params)}</span>` : nothing}
        ${inRun ? html`<span class="android-lab-pill" data-tone="running">${t('androidLab.inRun')}</span>` : nothing}
      </div>
      ${tile.state === 'unregistered' ? html`<p class="cr-hint" data-android-lab-other-workspace=${tile.otherWorkspace || nothing}>${tile.otherWorkspace ? t('androidLab.otherWorkspaceHint', { name: tile.otherWorkspace }) : t(tile.registerable ? 'androidLab.registerHint' : 'androidLab.unregisteredHint')}</p>` : nothing}
      ${tile.registered && tile.liveAlias ? html`<p class="cr-hint" data-android-lab-live-alias>${t(tile.liveAlias.rebindable ? 'androidLab.liveAliasHint' : 'androidLab.liveAliasUsbHint')}</p>` : nothing}
      ${tile.registered && tile.personal ? (tile.release ? html`<div class="android-lab-row" data-android-lab-release-active data-release-permanent=${tile.release.permanent ? 'true' : 'false'}>
          ${tile.release.permanent
            ? html`<span class="android-lab-pill" data-tone="warning" data-android-lab-release-permanent>${t('androidLab.releasedPermanent')}</span>`
            : html`<span role="timer">${t('androidLab.releasedFor', { time: tile.release.label })}</span>`}
          <cr-bar-button data-android-lab-revoke ?disabled=${busy} @click=${() => s.revoke(tile.id)}>${t('androidLab.takeBack')}</cr-bar-button></div>`
        : html`<div class="android-lab-row">
          <cr-bar-select data-android-lab-minutes aria-label=${t('androidLab.releaseMinutes')} .value=${String(releaseChoice)}
            .options=${[...RELEASE_PRESETS, RELEASE_PERMANENT].map((v) => { const opt = releaseOptionLabel(v); return { value: String(v), label: t(opt.key, opt.params) }; })}
            @cr-change=${(e) => { this.releaseMinutes.set(tile.id, e.detail.value === RELEASE_PERMANENT ? RELEASE_PERMANENT : Number(e.detail.value)); this.requestUpdate(); }}></cr-bar-select>
          <cr-bar-button data-android-lab-release ?disabled=${busy} @click=${() => {
            if (releaseChoice === RELEASE_PERMANENT) { this.pendingPermanentRelease = { id: tile.id, name: tile.name }; this.requestUpdate(); }
            else void s.release(tile.id, releaseChoice);
          }}>${t(releaseBtn.key, releaseBtn.params)}</cr-bar-button></div>
          ${releaseChoice === RELEASE_PERMANENT ? html`<p class="cr-hint" data-android-lab-permanent-hint>${t('androidLab.permanentRiskHint')}</p>` : nothing}`) : nothing}
      <div class="android-lab-row">
        ${row.connected ? html`<cr-bar-button data-android-lab-thumb ?disabled=${busy} @click=${() => s.thumbnail(tile.serial)}>${t('androidLab.thumbnail')}</cr-bar-button>
          <cr-bar-button data-android-lab-watch @click=${() => this.observe(tile.serial)}>${t('androidLab.watch')}</cr-bar-button>` : nothing}
        ${tile.registered && row.connected ? html`<cr-bar-button data-android-lab-facts ?disabled=${busy} @click=${() => s.refreshFacts(tile.id)}>${t('androidLab.refreshFacts')}</cr-bar-button>` : nothing}
      </div>
      ${error ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: error })}</p>` : nothing}
      ${thumb ? html`<img class="android-lab-thumb" src=${thumb} alt=${t('androidLab.thumbnailAlt', { name: tile.name })}>` : nothing}
    </article>`;
  }
  renderPermanentConfirm() {
    const target = this.pendingPermanentRelease;
    const busy = Boolean(this.state.busyDevice);
    return html`<cr-dialog class="android-lab-permanent-confirm" ?open=${Boolean(target)} .heading=${t('androidLab.permanentConfirmTitle')} @cr-dialog-close=${() => { if (this.pendingPermanentRelease) { this.pendingPermanentRelease = null; this.requestUpdate(); } }}>
      ${target ? html`<div class="android-lab-consent-body" data-android-lab-permanent-confirm-dialog>
        <p>${t('androidLab.permanentConfirmText', { name: target.name })}</p>
        <p class="cr-status" data-tone="warning">${t('androidLab.permanentRiskHint')}</p>
      </div>
      <div slot="actions">
        <cr-bar-button @click=${() => { this.pendingPermanentRelease = null; this.requestUpdate(); }}>${t('androidLab.permanentCancel')}</cr-bar-button>
        <cr-bar-button data-android-lab-permanent-confirm variant="primary" ?disabled=${busy} @click=${() => { const id = target.id; this.pendingPermanentRelease = null; this.requestUpdate(); void this.state.releasePermanent(id); }}>${t('androidLab.permanentConfirmAllow')}</cr-bar-button>
      </div>` : nothing}
    </cr-dialog>`;
  }
  renderConsent() {
    const consent = this.state.consent?.presentation;
    return html`<cr-dialog class="android-lab-consent" ?open=${Boolean(consent)} .heading=${t('androidLab.consentTitle')} @cr-dialog-close=${() => { if (this.state.consent) this.state.dismissConsent(); }}>
      ${consent ? html`<div class="android-lab-consent-body" data-android-lab-consent>
        <p>${t('androidLab.consentText', { suite: consent.suite, path: consent.configPath, workspace: consent.workspace })}</p>
        <p class="cr-hint">${t('androidLab.consentHash')}</p><code class="android-lab-hash">${consent.hash}</code>
        <p class="cr-hint">${t('androidLab.consentCommands')}</p>
        <ul class="android-lab-commands">${(consent.commands || []).map((line) => html`<li><code>${line}</code></li>`)}</ul>
        <p class="cr-status" data-tone="warning">${t('androidLab.consentTrust')}</p>
      </div>
      <div slot="actions">
        <cr-bar-button @click=${() => this.state.dismissConsent()}>${t('androidLab.consentCancel')}</cr-bar-button>
        <cr-bar-button data-android-lab-consent-allow variant="primary" ?disabled=${this.state.runBusy} @click=${() => this.state.approveConsent()}>${t('androidLab.consentAllow')}</cr-bar-button>
      </div>` : nothing}
    </cr-dialog>`;
  }
  render() {
    const s = this.state, now = Date.now();
    if (!this.workspace) return nothing;
    return html`<section class="android-lab" aria-label=${t('androidLab.title')} aria-busy=${s.fleetBusy || s.runBusy ? 'true' : 'false'}>
      <div class="android-lab-row"><h4 class="cr-section-title">${t('androidLab.fleetTitle')}</h4><span class="devices-spacer"></span>
        <cr-bar-button data-android-lab-manage @click=${() => this.openSettings()}>${t('androidLab.manageInSettings')}</cr-bar-button></div>
      <p class="cr-hint">${t('androidLab.intro')} ${t('androidLab.manageHint')}</p>
      ${s.fleetError ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: s.fleetError })}</p>` : nothing}
      ${s.deviceError?.id === '*' ? html`<p class="cr-status" data-tone="error" role="alert">${t('androidLab.error', { code: s.deviceError.code })}</p>` : nothing}
      ${s.fleetLoaded && !s.fleet.length && !s.fleetError ? html`<p class="cr-hint" data-android-lab-empty>${t('androidLab.empty')} <a href="#" data-android-lab-empty-link @click=${(e) => { e.preventDefault(); this.openSettings(); }}>${t('androidLab.manageInSettings')}</a></p>` : nothing}
      <div class="android-lab-grid" data-android-lab-grid>${sortFleetRows(s.fleet).map((row) => this.renderTile(row, now))}</div>
      <section class="android-lab-start" aria-label=${t('androidLab.testsTitle')}>
        <h4 class="cr-section-title">${t('androidLab.testsTitle')}</h4>
        ${s.moduleContext?.availableModules?.length > 1 ? html`<div class="android-lab-row" data-android-lab-module-target>
          <cr-bar-select data-android-lab-module aria-label=${t('androidLab.module')} .value=${s.moduleId}
            .options=${[{ value: '', label: t('androidLab.moduleChoose') }, ...s.moduleContext.availableModules.map((m) => ({ value: m.id, label: `${m.name} (${m.id})` }))]}
            @cr-change=${(e) => { void s.selectModule(e.detail.value); }}></cr-bar-select>
        </div>` : nothing}
        ${s.moduleContext?.module && s.moduleContext?.resolvedPath ? html`<p class="cr-hint" data-android-lab-operation-target>${t('androidLab.operationTarget', { module: s.moduleContext.module.name, path: s.moduleContext.resolvedPath })}</p>` : nothing}
        ${s.suitesError ? html`<p class="cr-hint" data-android-lab-no-config>${s.suitesError === 'test-config-missing' ? t('androidLab.configMissing') : t('androidLab.error', { code: s.suitesError })}</p>` : nothing}
        <p class="cr-hint">${t('androidLab.automationLevels')}</p>
        ${s.profiles.length ? html`<cr-bar-select aria-label=${t('androidLab.profile')} .value=${s.profile} .options=${[{ value: '', label: t('androidLab.profile') }, ...s.profiles.map(value => ({ value, label: value }))]} @cr-change=${e => { s.profile = e.detail.value; this.requestUpdate(); }}></cr-bar-select>` : nothing}
        ${s.suites.length ? html`<div class="android-lab-row">
          <cr-bar-select data-android-lab-suite aria-label=${t('androidLab.suite')} .value=${s.suite} .options=${s.suites.map((suite) => ({ value: suite.name, label: `${suite.name} (${suite.type})` }))} @cr-change=${(e) => { s.suite = e.detail.value; this.requestUpdate(); }}></cr-bar-select>
          <span class="cr-hint">${t('androidLab.selectedCount', { count: s.selected.length })}</span>
          <cr-bar-button data-android-lab-start variant="primary" ?disabled=${s.runBusy || !s.selected.length || !s.suite} @click=${() => s.start()}>${t(s.runBusy ? 'androidLab.starting' : 'androidLab.start')}</cr-bar-button>
        </div>` : nothing}
        ${s.runError ? html`<p class="cr-status" data-tone="error" role="alert">${t(s.runError === 'devices-required' ? 'androidLab.devicesRequired' : s.runError === 'module-selection-required' || s.runError === 'module-target-unavailable' ? 'androidLab.operationTargetUnavailable' : s.runError === 'device-selection-required' ? 'androidLab.deviceSelectionRequired' : 'androidLab.error')}</p>` : nothing}
      </section>
      ${renderRun(s, { openShot: (columnKey, rowKey) => this.setPreview({ columnKey, rowKey }) })}
      ${renderHistory(s, { ...this.compareIds, setCompare: (side, id) => this.setCompare(side, id) })}
      ${this.renderConsent()}
      ${this.renderPermanentConfirm()}
      ${renderPreview(s, this.preview, { setPreview: (p) => this.setPreview(p) })}
    </section>`;
  }
}
if (!customElements.get('cr-android-lab')) customElements.define('cr-android-lab', CrAndroidLab);
export { CrAndroidLab };
