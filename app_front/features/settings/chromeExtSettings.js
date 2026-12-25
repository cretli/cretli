/** Settings panel for Cretli's own Chrome extension: pairing, domains, audit, kill switch. */
import { html, render, nothing } from 'lit';
import { getMobileBridge, MOBILE_FEATURES_EVENT } from '../../core/mobileBridge.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { scanChromeQr } from './scanChromeQr.js';
import { approveChromeQr } from './chromeExtModel.js';
import { pairingQr } from './pairingQr.js';
import { t } from '../../i18n/index.js';
import '../../components/ui/index.js';
import { getBrowserPolicy, patchBrowserPolicy } from '../../core/api/settings.js';
import { parseBrowserPolicyOrigins } from './browserPolicyOrigins.js';
import { state, run, setInteract, fmtDate, statusKey, permissionKey, updateKey, extensionUrls, refreshChromeExtSettings as refreshExtension, pair, unpair, setKilled, setDiagnostics, addDomain, removeDomain, saveInstallDir, syncInstallDir } from './chromeExtModel.js';

export async function refreshChromeExtSettings() {
  await refreshExtension();
  if (state.messageTone === 'error') return;
  await run(async () => {
    const { policy } = await getBrowserPolicy();
    state.projectOrigins = policy.allowedOrigins;
    state.sharingEnabled = policy.allowCretliChromeExtension;
  });
}

function changeProjectSite(action, origin) {
  return run(async () => {
    const result = await patchBrowserPolicy({ siteChange: { action, origin } });
    state.projectOrigins = result.policy.allowedOrigins;
    if (action === 'add') state.domainDraft = '';
  });
}

function paintSites() {
  const root = document.getElementById('browser-sites');
  if (!root) return;
  const shared = new Set((state.status?.allowedDomains || []).map((host) => `https://${host}`));
  const project = new Set(state.projectOrigins);
  const sites = [...new Set([...shared, ...project])].sort();
  const pending = state.status?.pendingDomains || [];
  const draft = state.domainDraft.trim();
  const { origins } = parseBrowserPolicyOrigins(/^[^/:]+\.[^/:]+(?:\/|$)/.test(draft) ? `https://${draft}` : draft);
  const origin = origins[0];
  const host = origin && /^https:\/\/[a-z0-9.-]+\.[a-z0-9-]+$/.test(origin)
    && !/^https:\/\/[\d.]+$/.test(origin) && !origin.endsWith('.localhost') ? new URL(origin).hostname : '';
  render(html`
    <h3 class="cr-section-title">${t('settings.browserAllowedOrigins')}</h3>
    <p class="cr-hint">${t('settings.browserAllowedOriginsHint')}</p>
    ${!state.sharingEnabled ? html`<p class="cr-hint">${t('settings.browserSharingOff')}</p>` : nothing}
    <div class="cr-row">
      <cr-bar-input data-role="domain-input" .value=${state.domainDraft} placeholder="example.com"
        aria-label=${t('settings.browserAllowedOrigins')}
        @input=${(event) => { state.domainDraft = event.target.value; paintSites(); }}></cr-bar-input>
      <cr-bar-button data-role="add-domain" variant="primary" ?disabled=${state.busy || !host || shared.has(origin)}
        @click=${() => addDomain(host)}>${t('settings.browserAddShared')}</cr-bar-button>
      <cr-bar-button ?disabled=${state.busy || !origin || project.has(origin)}
        @click=${() => changeProjectSite('add', origin)}>${t('settings.browserAddProject')}</cr-bar-button>
    </div>
    ${draft ? html`<p class="cr-hint">${origin || t('settings.browserPolicyInvalidOrigins', { list: draft })}</p>` : nothing}
    <ul class="cr-list" data-role="domains">
      ${sites.length ? sites.map((site) => html`<li class="cr-list-item">
        <code>${site}</code>
        ${shared.has(site) ? html`<cr-checkbox ?disabled=${state.busy}
          .checked=${state.status?.interactDomains?.includes(site.slice(8)) === true}
          @change=${(event) => setInteract(site.slice(8), event.target.checked)}>${t('settings.browserChromeInteract')}</cr-checkbox>
          <cr-bar-button data-role="remove-domain" variant="danger" ?disabled=${state.busy}
          @click=${() => removeDomain(site.slice(8))}>${t('settings.browserRemoveShared')}</cr-bar-button>` : nothing}
        ${project.has(site) ? html`<cr-bar-button variant="danger" ?disabled=${state.busy}
          @click=${() => changeProjectSite('remove', site)}>${t('settings.browserRemoveProject')}</cr-bar-button>` : nothing}
      </li>`) : html`<li class="cr-hint">${t('settings.chromeExtDomainsEmpty')}</li>`}
    </ul>
    ${pending.length ? html`
      <p class="cr-hint">${t('settings.chromeExtPendingHint')}</p>
      <ul class="cr-list" data-role="pending">${pending.map((domain) => html`<li class="cr-list-item"><span>${domain}</span>
        <cr-bar-button data-role="approve-domain" ?disabled=${state.busy} @click=${() => addDomain(domain)}>${t('settings.browserAddShared')}</cr-bar-button></li>`)}</ul>` : nothing}
    <p class="cr-status" role="status" data-tone=${state.messageTone || nothing}>${state.message}</p>
  `, root);
}

let scanner = null;
async function scanPhone(root) {
  if (scanner) return scanner.abort();
  const mobile = getMobileBridge();
  if (mobile) {
    try { await mobile.scanChromeCode(); }
    catch {
      state.messageTone = 'error';
      state.message = t('settings.chromeQrUpdateApp');
      paint();
    }
    return;
  }
  const controller = new AbortController();
  scanner = controller;
  const stop = () => controller.abort();
  const timeout = setTimeout(stop, 120000);
  document.addEventListener('visibilitychange', stop);
  window.addEventListener('pagehide', stop);
  const cleanup = () => {
    clearTimeout(timeout);
    document.removeEventListener('visibilitychange', stop);
    window.removeEventListener('pagehide', stop);
    if (scanner === controller) {
      scanner = null;
      paint();
    }
  };
  controller.signal.addEventListener('abort', cleanup, { once: true });
  paint();
  let ticket;
  try {
    ticket = await scanChromeQr(root.querySelector('[data-role="phone-camera"]'), controller.signal);
  } catch {
    if (!controller.signal.aborted) {
      state.messageTone = 'error';
      state.message = t('settings.chromeQrCameraError');
    }
    return;
  } finally {
    cleanup();
  }
  if (controller.signal.aborted || ticket == null) return;
  if (!ticket) {
    state.messageTone = 'error';
    state.message = t('settings.chromeQrInvalid');
    paint();
    return;
  }
  if (await crConfirm(t('settings.chromeQrConfirm', { suffix: ticket.slice(-6).toUpperCase() }))) {
    await approveChromeQr(ticket);
  }
}

function paint() {
  paintSites();
  document.querySelectorAll('.chrome-ext-settings-root').forEach((root) => {
    if (!(root instanceof HTMLElement)) return;
    const urls = extensionUrls(state.status);
    const statusTone = state.status?.killed ? 'error' : state.status?.connected ? 'success' : state.status?.paired ? 'warn' : 'muted';
    render(html`
    <div class="cr-card cr-settings-card cr-form">
      <div class="cr-card-head">
        <h3 class="cr-section-title">${t('settings.chromeExtTitle')}</h3>
        <cr-bar-button data-role="refresh" ?disabled=${state.busy} @click=${refreshChromeExtSettings}>${t('settings.chromeExtRefresh')}</cr-bar-button>
      </div>
      <p class="cr-hint">${t('settings.chromeExtHint')}</p>
      <p class="cr-status-bar" data-role="status" data-status-tone=${statusTone}>${t(statusKey(state.status))}${state.status?.label ? html` — ${state.status.label}` : nothing}${state.status?.lastSeenAt ? html` (${t('settings.chromeExtLastSeen', { at: fmtDate(state.status.lastSeenAt) })})` : nothing}</p>
      <p class="cr-hint" data-role="web-request">${t('settings.chromeExtWebRequest')}: ${t(permissionKey(state.status))}</p>
      <div class="cr-field-group" data-role="ws-urls">
        ${urls.localUrl
          ? html`<p class="cr-meta-text" data-role="local-url">${t('settings.chromeExtLocalUrl')}: <code>${urls.localUrl}</code></p>`
          : html`<p class="cr-hint" data-role="local-url-disabled">${t('settings.chromeExtLocalUrlDisabled')}</p>`}
        <p class="cr-meta-text" data-role="remote-url">${t('settings.chromeExtRemoteUrl')}: <code>${urls.remoteUrl}</code></p>
      </div>
      <div class="cr-row">
        ${getMobileBridge()?.supports('chromeScan') === false ? nothing : html`<cr-bar-button data-role="scan-phone" variant="primary" ?disabled=${state.busy} @click=${() => scanPhone(root)}>${t(scanner ? 'settings.chromeQrStop' : 'settings.chromeQrScan')}</cr-bar-button>`}
        <cr-bar-button data-role="pair" ?disabled=${state.busy} @click=${pair}>${t('settings.chromeExtPair')}</cr-bar-button>
        <cr-bar-button data-role="unpair" variant="danger" ?disabled=${state.busy || !state.status?.paired} @click=${unpair}>${t('settings.chromeExtUnpair')}</cr-bar-button>
      </div>
      ${getMobileBridge()?.supports('chromeScan') === false ? nothing : html`<p class="cr-hint">${t('settings.chromeQrHow')}</p>`}
      <video data-role="phone-camera" muted playsinline width="280" style="max-width:100%" ?hidden=${!scanner}></video>
      ${state.pairing ? html`
        <img src=${pairingQr(state.pairing.code)} alt=${t('settings.chromeExtQr')} width="198" height="198">
        <p class="cr-meta-text" data-role="pairing"><code>${state.pairing.code}</code></p>
        <p class="cr-hint">${t('settings.chromeExtPairingExpires', { at: fmtDate(state.pairing.expiresAt) })}</p>` : nothing}

      <div class="cr-divider">
        <h3 class="cr-section-title">${t('settings.chromeExtInstallTitle')}</h3>
        <p class="cr-hint" data-role="update-state">${t('settings.chromeExtUpdateVersions', {
          installed: state.status?.connected ? state.status?.extensionStatus?.version || '—' : '—',
          feed: state.status?.connected ? state.status?.extensionStatus?.update?.latestVersion || '—' : '—',
        })} ${t(updateKey(state.status))}</p>
        <p class="cr-hint">${t('settings.chromeExtInstallHint')}</p>
        <div class="cr-row">
          <cr-bar-input data-role="install-dir" .value=${state.installDirDraft} placeholder="C:\\Users\\me\\Cretli\\cretli-chrome"
            @input=${(event) => { state.installDirDraft = event.target.value; }}></cr-bar-input>
          <cr-bar-button data-role="install-save" ?disabled=${state.busy} @click=${saveInstallDir}>${t('settings.chromeExtInstallSave')}</cr-bar-button>
          <cr-bar-button data-role="install-sync" ?disabled=${state.busy || !state.localInstall?.configured} @click=${syncInstallDir}>${t('settings.chromeExtInstallSync')}</cr-bar-button>
        </div>
        ${state.localInstall?.configured ? html`<p class="cr-hint" data-role="install-state">${t('settings.chromeExtInstallState', {
          installed: state.localInstall.installedVersion || '—', published: state.localInstall.publishedVersion || '—' })}</p>` : nothing}
      </div>

      <div class="cr-divider">
        <h3 class="cr-section-title">${t('settings.chromeExtKillTitle')}</h3>
        <div class="cr-check-group">
          <cr-checkbox data-role="kill" .checked=${state.status?.killed === true} ?disabled=${state.busy}
            @change=${(event) => setKilled(event.target.checked)}>${t('settings.chromeExtKillLabel')}</cr-checkbox>
          <p class="cr-hint">${t('settings.chromeExtKillHint')}</p>
        </div>
        <div class="cr-check-group">
          <cr-checkbox data-role="diagnostics" .checked=${state.status?.diagnosticsEnabled === true} ?disabled=${state.busy}
            @change=${(event) => setDiagnostics(event.target.checked)}>${t('settings.chromeExtDiagnostics')}</cr-checkbox>
          <p class="cr-hint">${t('settings.chromeExtDiagnosticsHint')}</p>
        </div>
      </div>

      <div class="cr-divider">
        <h3 class="cr-section-title">${t('settings.chromeExtAuditTitle')}</h3>
        ${state.audit.length ? html`<div class="cr-table-wrap">
          <table data-role="audit">
            <thead><tr>
              <th>${t('settings.chromeExtAuditAt')}</th><th>${t('settings.chromeExtAuditDomain')}</th>
              <th>${t('settings.chromeExtAuditTool')}</th><th>${t('settings.chromeExtAuditFile')}</th><th>${t('settings.chromeExtAuditSize')}</th><th>${t('settings.chromeExtAuditResult')}</th>
            </tr></thead>
            <tbody>${state.audit.map((row) => html`<tr>
              <td>${fmtDate(row.at)}</td><td>${row.domain}</td><td>${row.tool || ''}</td><td>${row.file}</td><td>${row.size}</td><td>${row.result}</td></tr>`)}</tbody>
          </table></div>` : html`<p class="cr-hint" data-role="audit-empty">${t('settings.chromeExtAuditEmpty')}</p>`}
      </div>
      <p class="cr-status" role="status" data-tone=${state.messageTone || nothing}>${state.message}</p>
    </div>`, root);
  });
}

state.onChange = paint;
// The app may report its command groups after this panel was painted.
globalThis.window?.addEventListener?.(MOBILE_FEATURES_EVENT, paint);
