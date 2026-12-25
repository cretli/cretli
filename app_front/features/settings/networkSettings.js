/**
 * Settings -> Connection -> Network: read-only network report, repair suggestions,
 * Windows helper card (install/uninstall from the UI) and the port exposure policy.
 *
 * The same section also mounts into a `settings` chat widget (`mountNetworkSettingsEmbed`). Data,
 * draft and install state are shared with the Settings page; each embed keeps its own tab, its own
 * Save button and its own confirm dialog, so nothing opens twice.
 */
import { html, render, nothing } from 'lit';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import '../../components/ui/index.js';
import './network-settings.scss';
import { registerSettingsUnsavedForm } from './settingsUnsavedChanges.js';

const HOUR_MS = 3600_000;
const BACKENDS = ['auto', 'wsl-nat', 'wsl-mirrored', 'linux', 'manual'];
const AGENT_MODES = ['ask', 'allow_in_range', 'never'];

/** A report older than this is shown at once and followed by one re-read of the renewed copy. */
const REPORT_FRESH_MS = 20_000;
const REPORT_RENEW_DELAY_MS = 1500;
const ISSUE_ORDER = ['wsl-interop-broken', 'lan-profile-public', 'stale-wsl-address', 'dead-proxy', 'unsafe-debug-proxy', 'missing-proxy', 'recommend-mirrored'];

const TABS = Object.freeze(['status', 'exposures', 'diagnostics', 'policy']);
// See the Apps panel: the same entry cr-tabs writes, read before the first render.
const TAB_STORAGE_KEY = 'cretli-network-tab';

function savedTab() {
  try {
    const saved = localStorage.getItem(`${TAB_STORAGE_KEY}:default`);
    return TABS.includes(saved) ? saved : TABS[0];
  } catch { return TABS[0]; }
}

const state = {
  tab: savedTab(),
  report: null, exposures: [], policy: null, draft: null, loadError: '',
  message: '', tone: '', busy: false, refreshing: false,
  /** Install flow: null | { action, info, remote } for the confirm dialog. */
  confirm: null,
  /** Result of the last install/uninstall: { state: 'success'|'cancelled'|'failed'|'busy'|..., message? } */
  installResult: null, installing: false, installLines: [],
  /** True while following an install another page started (see followRunningInstall). */
  installElsewhere: false,
};

/**
 * Chat widget mounts: root element -> its own tab. Page roots are the `.network-settings-root`
 * elements without `data-network-embed`.
 * @type {Map<HTMLElement, { tab: string }>}
 */
const embeds = new Map();
const PAGE_ROOT_SELECTOR = '.network-settings-root:not([data-network-embed])';

async function api(path, init) {
  const response = await cretliApiFetch(path, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok && !body.state) throw Object.assign(new Error(body.message || body.error || 'requestFailed'), { body });
  return body;
}
const postJson = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

async function copy(text) {
  try { await navigator.clipboard.writeText(text); setStatus(t('settings.networkCopied'), 'success'); }
  catch { setStatus(t('settings.networkCopyFailed'), 'error'); }
}

function setStatus(message, tone = '') { state.message = message; state.tone = tone; paint(); }

const isRemoteUi = () => !['localhost', '127.0.0.1', '[::1]', '::1'].includes(location.hostname);
const isWsl = () => state.report?.platform === 'wsl2';
const ruleLedgerPort = (issue) => Number(/Proxy port (\d+)/.exec(issue.description || '')?.[1]) || null;
const ledgerHas = (port) => state.exposures.some((e) => e.port === port && e.state !== 'closed');

async function repair(port) {
  if (state.busy) return;
  state.busy = true; paint();
  try {
    await api(`/api/port-exposures/${port}`, { method: 'DELETE' });
    setStatus(t('settings.networkRepaired'), 'success');
    await load();
  } catch (err) { setStatus(String(err?.message || t('settings.networkRepairFailed')), 'error'); }
  finally { state.busy = false; paint(); }
}

function issueRow(issue) {
  const port = ruleLedgerPort(issue);
  const repairable = state.report?.helper?.state === 'ready' && port && ['dead-proxy', 'stale-wsl-address'].includes(issue.code) && ledgerHas(port);
  return html`<div class="network-issue">
    <span>${issue.description}</span>
    ${issue.command ? html`<code class="network-command">${issue.command}</code>
      <cr-bar-button @click=${() => copy(issue.command)}>${t('settings.networkCopyCommand')}</cr-bar-button>` : nothing}
    ${issue.needsAdmin ? html`<span class="network-meta">${t('settings.networkNeedsAdmin')}</span>` : nothing}
    ${repairable ? html`<cr-bar-button variant="primary" ?disabled=${state.busy} @click=${() => repair(port)}>${t('settings.networkRepair')}</cr-bar-button>` : nothing}
  </div>`;
}

/** Tags a portproxy rule as dead, stale or foreign (not created by Cretli's ledger). */
function ruleRow(rule) {
  const tags = [];
  for (const issue of state.report.issues || []) {
    if (ruleLedgerPort(issue) !== rule.listenPort) continue;
    if (issue.code === 'dead-proxy') tags.push(['settings.networkTagDead', 'error']);
    if (issue.code === 'stale-wsl-address') tags.push(['settings.networkTagStale', 'error']);
  }
  if (!ledgerHas(rule.listenPort)) tags.push(['settings.networkTagForeign', '']);
  return html`<div class="network-rule">
    <code>${rule.listenAddress}:${rule.listenPort} → ${rule.connectAddress}:${rule.connectPort}</code>
    ${tags.map(([key, tone]) => html`<span class="network-badge" data-tone=${tone}>${t(key)}</span>`)}
  </div>`;
}

/** The answer to "can I open a port from here?", before any detail. */
function lanSummary(r) {
  if (!r) return html`<p class="cr-hint" data-network-loading>${t('settings.networkLoading')}</p>`;
  const automatic = !isWsl() || r.helper?.state === 'ready';
  return html`<p>
      <span class="network-badge" data-tone=${automatic ? 'success' : ''}>${t(automatic ? 'settings.networkLanAutomatic' : 'settings.networkLanManual')}</span>
    </p>
    <p class="cr-hint">${t(automatic ? 'settings.networkLanAutomaticHint' : 'settings.networkLanManualHint')}</p>
    <p class="network-meta">
      ${t('settings.networkLanHost')}: ${r.cretli?.lanHost || '—'} · ${t('settings.networkPlatform')}: ${r.platform} · ${t('settings.networkMode')}: ${r.networkingMode || '—'} · ${t('settings.networkCollected')}: ${new Date(r.collectedAt).toLocaleTimeString()}
    </p>
    ${r.partial ? html`<p class="cr-hint">${t('settings.networkPartial')}</p>` : nothing}`;
}

async function closeExposure(port) {
  if (state.busy) return;
  state.busy = true; paint();
  try {
    await api(`/api/port-exposures/${port}`, { method: 'DELETE' });
    await load();
  } catch (err) { setStatus(String(err?.message || t('settings.networkRepairFailed')), 'error'); }
  finally { state.busy = false; paint(); }
}

const openExposures = () => state.exposures.filter((e) => e.state !== 'closed');
const visibleIssues = () => (state.report?.issues || []).filter((i) => i.code !== 'loopback-only');

function exposuresCard() {
  const open = openExposures();
  return html`<div class="cr-card">
    ${open.length ? open.map((e) => html`<div class="network-rule">
        <code>:${e.port}</code>
        <span class="network-badge" data-tone=${e.state === 'active' ? 'success' : ''}>${t(`settings.networkExposureState_${e.state}`)}</span>
        ${e.state === 'active' && e.reachability?.state === 'unreachable' ? html`<span class="network-badge" data-tone="error"
          title=${e.reachability.error || ''}>${t('settings.networkExposureUnreachable')}</span>` : nothing}
        <span class="network-meta">${e.reason || e.owner} · ${t('settings.networkExposureUntil')} ${new Date(e.expiresAt).toLocaleString()}</span>
        <cr-bar-button variant="danger" ?disabled=${state.busy} @click=${() => closeExposure(e.port)}>${t('settings.networkExposureClose')}</cr-bar-button>
      </div>`) : html`<p class="cr-hint">${t('settings.networkNoExposures')}</p>`}
    <div class="cr-row">
      <cr-bar-button @click=${() => navigateSpa({ panel: 'apps' }, { explicit: true })}>${t('settings.networkOpenApps')}</cr-bar-button>
    </div>
  </div>`;
}

/** One group per finding kind: ten ports without a rule are one thing to understand, not ten. */
function issueGroup(code, issues) {
  const repairable = state.report?.helper?.state === 'ready' && issues.some((i) => ledgerHas(ruleLedgerPort(i)));
  return html`<details class="cr-disclosure network-group" ?open=${repairable}>
    <summary>
      <span class="network-badge" data-tone=${issues.some((i) => i.level === 'error') ? 'error' : ''}>${issues.length}</span>
      ${t(`settings.networkIssue_${code}`)}
    </summary>
    <p class="cr-hint">${t(`settings.networkIssueHint_${code}`)}</p>
    ${issues.map(issueRow)}
  </details>`;
}

function diagnosticsCard() {
  const r = state.report;
  if (!r) return nothing;
  const issues = visibleIssues();
  const groups = ISSUE_ORDER.map((code) => [code, issues.filter((i) => i.code === code)]).filter(([, list]) => list.length);
  return html`<div class="cr-card">
    ${groups.length ? groups.map(([code, list]) => issueGroup(code, list)) : html`<p class="cr-hint">${t('settings.networkNoIssues')}</p>`}
    ${(r.portproxy || []).length ? html`<details class="cr-disclosure network-group">
      <summary><span class="network-badge">${r.portproxy.length}</span> ${t('settings.networkRules')}</summary>
      ${r.portproxy.map(ruleRow)}
    </details>` : nothing}
  </div>`;
}

const HELPER_KEYS = { ready: 'settings.networkHelperReady' };
const INSTALL_ERROR_KEYS = {
  wsl_interop_broken: 'settings.networkInstallError_wsl_interop_broken',
  stage_failed: 'settings.networkInstallError_stage_failed',
  timeout: 'settings.networkInstallError_timeout',
};
const formatInstallMessage = (msg) => (msg && INSTALL_ERROR_KEYS[msg] ? t(INSTALL_ERROR_KEYS[msg]) : msg);
const DEFAULT_WSL_INTEROP_REPAIR_CMD = "sudo sh -c 'echo :WSLInterop:M::MZ::/init:PF > /proc/sys/fs/binfmt_misc/register && mkdir -p /etc/binfmt.d && echo :WSLInterop:M::MZ::/init:PF > /etc/binfmt.d/WSLInterop.conf'";

/** @param {HTMLElement | null} root */
function helperCard(root) {
  const r = state.report;
  if (!r || !isWsl()) return nothing;
  const h = r.helper || {};
  const installed = Boolean(h.installed) && h.state !== 'helper_missing';
  const running = h.state === 'ready';
  const interopBroken = h.state === 'wsl_interop_broken';
  const interopCmd = interopBroken
    ? ((r.issues || []).find((i) => i.code === 'wsl-interop-broken')?.command || DEFAULT_WSL_INTEROP_REPAIR_CMD)
    : null;
  const res = state.installResult;
  const resMsg = res ? formatInstallMessage(res.message) : '';
  return html`<div class="cr-card">
    <h3 class="cr-section-title">${t('settings.networkHelperTitle')}</h3>
    <p><span class="network-badge" data-tone=${running ? 'success' : 'error'}>${t(HELPER_KEYS[h.state] || 'settings.networkHelperNotRunning')}</span>
      ${h.state && !running ? html`<span class="network-meta"> ${h.state}</span>` : nothing}
      ${h.scriptsCurrent === true ? html` <span class="network-badge" data-tone="success" data-helper-scripts="current">${t('settings.networkHelperScriptsCurrent')}</span>` : nothing}
      ${h.scriptsCurrent === false ? html` <span class="network-badge" data-tone="error" data-helper-scripts="outdated"
        title=${(h.outdatedScripts || []).join(', ')}>${t('settings.networkHelperScriptsOutdated')}</span>` : nothing}</p>
    ${interopBroken ? html`<p class="cr-hint">${t('settings.networkHelperWslInteropHint')}</p>
      <div class="network-issue">
        <code class="network-command">${interopCmd}</code>
        <cr-bar-button @click=${() => copy(interopCmd)}>${t('settings.networkCopyCommand')}</cr-bar-button>
      </div>` : nothing}
    ${h.scriptsCurrent === false ? html`<p class="cr-hint">${t('settings.networkHelperScriptsOutdatedHint')}</p>` : nothing}
    <p class="cr-hint">${t('settings.networkHelperHint')}</p>
    <div class="cr-row">
      ${installed
        ? html`<cr-bar-button ?disabled=${state.installing || interopBroken} @click=${() => openConfirm('reinstall', root)}>${t('settings.networkHelperReinstall')}</cr-bar-button>
               <cr-bar-button variant="danger" ?disabled=${state.installing || interopBroken} @click=${() => openConfirm('uninstall', root)}>${t('settings.networkHelperUninstall')}</cr-bar-button>`
        : html`<cr-bar-button variant="primary" ?disabled=${state.installing || interopBroken} @click=${() => openConfirm('install', root)}>${t('settings.networkHelperInstall')}</cr-bar-button>`}
    </div>
    ${state.installing ? html`<p class="cr-status" role="status">${t(state.installElsewhere ? 'settings.networkInstallElsewhere' : 'settings.networkInstallWaiting')}</p>
      ${state.installLines.length ? html`<pre class="network-command" data-install-progress>${state.installLines.join('\n')}</pre>` : nothing}` : nothing}
    ${res ? html`<p class="cr-status" role="status" data-tone=${res.state === 'success' ? 'success' : 'error'} data-install-state=${res.state}>
      ${t(`settings.networkInstallState_${res.state}`)}${resMsg ? html`: ${resMsg}` : nothing}</p>` : nothing}
  </div>`;
}

/** @param {string} action @param {HTMLElement | null} root the page or embed root that asked */
async function openConfirm(action, root) {
  let info = null;
  try { info = await api('/api/net-env/netd/install-info'); } catch { /* the dialog still works without the hash */ }
  state.confirm = { action, info, remote: isRemoteUi(), root };
  paint();
}

/**
 * The server runs one install at a time and keeps it only in memory, so a page that did not start
 * it (another tab, a chat card, a reload) learns about it here and follows it until it ends.
 */
let followTimer = null;
async function followRunningInstall() {
  if (followTimer || state.installing) return;
  let p;
  try { p = await api('/api/net-env/netd/install-progress'); } catch { return; }
  if (!p?.installing || state.installing) return;
  state.installing = true; state.installElsewhere = true; state.installResult = null;
  state.installLines = Array.isArray(p.lines) ? p.lines : [];
  paint();
  followTimer = setInterval(async () => {
    let next = null;
    try { next = await api('/api/net-env/netd/install-progress'); } catch { /* retry on the next tick */ }
    if (!next || !state.installElsewhere) return;
    if (next.installing) { state.installLines = Array.isArray(next.lines) ? next.lines : []; paint(); return; }
    clearInterval(followTimer); followTimer = null;
    state.installing = false; state.installElsewhere = false;
    await load(true);
  }, 2000);
}

async function runInstall() {
  const c = state.confirm;
  if (!c || state.installing) return;
  state.confirm = null;
  state.installing = true; state.installResult = null; state.installLines = []; paint();
  // The elevated window's output is unreachable from here: poll the installer's own step log.
  const poll = setInterval(async () => {
    try {
      const p = await api('/api/net-env/netd/install-progress');
      if (state.installing && Array.isArray(p?.lines)) { state.installLines = p.lines; paint(); }
    } catch { /* best effort */ }
  }, 2000);
  try {
    const path = c.action === 'uninstall' ? '/api/net-env/netd/uninstall' : `/api/net-env/netd/install${c.action === 'reinstall' ? '?reinstall=1' : ''}`;
    const body = await postJson(path, {});
    state.installResult = { state: body.state || (body.ok ? 'success' : 'failed'), message: body.message };
  } catch (err) {
    state.installResult = { state: 'failed', message: String(err?.message || '') };
  }
  clearInterval(poll);
  state.installing = false;
  // 409 busy: an install another page started is still waiting (usually for UAC on the Windows
  // desktop). Follow it like that page does instead of only saying "busy".
  if (state.installResult?.state === 'busy') { state.installResult = null; await followRunningInstall(); return; }
  await load(true);
}

/** @param {HTMLElement} root only the root that opened the dialog shows it */
function confirmDialog(root) {
  const c = state.confirm && state.confirm.root === root ? state.confirm : null;
  const uninstall = c?.action === 'uninstall';
  return html`<cr-dialog ?open=${Boolean(c)} .heading=${t(uninstall ? 'settings.networkUninstallTitle' : 'settings.networkInstallTitle')} @cr-dialog-close=${() => { state.confirm = null; paint(); }}>
    ${c ? html`
      <p>${t('settings.networkUacWarning')}</p>
      ${c.remote ? html`<p class="cr-status" data-tone="error">${t('settings.networkUacRemote')}</p>` : nothing}
      ${uninstall ? html`<p class="cr-hint">${t('settings.networkUninstallNote')}</p>` : nothing}
      ${c.info?.command && !uninstall ? html`<p class="cr-hint">${t('settings.networkInstallCommand')}</p><code class="network-command">${c.info.command}</code>` : nothing}
      ${c.info?.sha256 ? html`<p class="cr-hint">${t('settings.networkInstallerHash')}</p><code class="network-command">${c.info.sha256}</code>` : nothing}
      <p class="cr-hint">${t('settings.networkInstallTrust')}</p>` : nothing}
    <div slot="actions">
      ${c?.info?.command && !uninstall ? html`<cr-bar-button @click=${() => copy(c.info.command)}>${t('settings.networkCopyCommand')}</cr-bar-button>` : nothing}
      <cr-bar-button @click=${() => { state.confirm = null; paint(); }}>${t('settings.networkCancel')}</cr-bar-button>
      <cr-bar-button variant=${uninstall ? 'danger' : 'primary'} data-install-confirm @click=${runInstall}>${t(uninstall ? 'settings.networkHelperUninstall' : 'settings.networkInstallContinue')}</cr-bar-button>
    </div>
  </cr-dialog>`;
}

/**
 * A `<label>` cannot point into the controls' shadow roots, so the visible caption is plain text and
 * the control gets the same name through `aria-label` (see the call sites).
 */
function field(label, control) {
  return html`<div class="cr-field"><span class="cr-field-label" aria-hidden="true">${label}</span>${control}</div>`;
}

/** @param {boolean} embedded an embed has no page footer, so it carries its own Save button */
function policyCard(embedded = false) {
  const d = state.draft;
  if (!d) return nothing;
  const set = (key) => (e) => { d[key] = e.target.value; };
  return html`<div class="cr-card">
    <p class="cr-hint">${t('settings.networkPolicyHint')}</p>
    <div class="network-policy-grid">
      ${field(t('settings.networkRangeMin'), html`<cr-bar-input type="number" aria-label=${t('settings.networkRangeMin')} .value=${String(d.min)} @input=${set('min')}></cr-bar-input>`)}
      ${field(t('settings.networkRangeMax'), html`<cr-bar-input type="number" aria-label=${t('settings.networkRangeMax')} .value=${String(d.max)} @input=${set('max')}></cr-bar-input>`)}
    </div>
    <div class="network-policy-grid">
      ${field(t('settings.networkDefaultTtl'), html`<cr-bar-input type="number" aria-label=${t('settings.networkDefaultTtl')} .value=${String(d.defaultHours)} @input=${set('defaultHours')}></cr-bar-input>`)}
      ${field(t('settings.networkMaxTtl'), html`<cr-bar-input type="number" aria-label=${t('settings.networkMaxTtl')} .value=${String(d.maxHours)} @input=${set('maxHours')}></cr-bar-input>`)}
    </div>
    ${field(t('settings.networkDenylist'), html`<cr-bar-input aria-label=${t('settings.networkDenylist')} .value=${d.denylist} @input=${set('denylist')}></cr-bar-input>`)}
    <p class="cr-hint">${t('settings.networkDenylistHint')}</p>
    <div class="network-policy-grid">
      ${field(t('settings.networkAgentMode'), html`<cr-bar-select aria-label=${t('settings.networkAgentMode')} .value=${d.agentMode} .options=${AGENT_MODES.map((m) => ({ value: m, label: t(`settings.networkAgentMode_${m}`) }))} @change=${set('agentMode')}></cr-bar-select>`)}
      ${field(t('settings.networkBackend'), html`<cr-bar-select aria-label=${t('settings.networkBackend')} .value=${d.backend} .options=${BACKENDS.map((m) => ({ value: m, label: m }))} @change=${set('backend')}></cr-bar-select>`)}
    </div>
    ${embedded ? html`<div class="cr-row">
      <cr-bar-button variant="primary" data-network-save ?disabled=${state.busy} @click=${saveNetworkSettings}>${t('settings.save')}</cr-bar-button>
    </div>` : nothing}
  </div>`;
}

const toDraft = (p) => ({
  min: p.range.min, max: p.range.max, defaultHours: +(p.defaultTtlMs / HOUR_MS).toFixed(2), maxHours: +(p.maxTtlMs / HOUR_MS).toFixed(2),
  denylist: (p.denylist || []).join(', '), agentMode: p.agentMode, backend: p.backend,
});

export async function saveNetworkSettings() {
  const d = state.draft;
  if (!d || state.busy) return;
  state.busy = true; paint();
  try {
    const policy = {
      range: { min: Number(d.min), max: Number(d.max) },
      denylist: String(d.denylist).split(/[\s,]+/).map(Number).filter((n) => Number.isInteger(n)),
      defaultTtlMs: Math.round(Number(d.defaultHours) * HOUR_MS), maxTtlMs: Math.round(Number(d.maxHours) * HOUR_MS),
      agentMode: d.agentMode, backend: d.backend,
    };
    const res = await api('/api/port-exposures/policy', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ policy }) });
    state.policy = res.policy; state.draft = toDraft(res.policy);
    setStatus(t('settings.networkSaved'), 'success');
  } catch (err) { setStatus(String(err?.message || t('settings.networkSaveFailed')), 'error'); }
  finally { state.busy = false; paint(); }
}

/** @param {(tab: string) => void} [onSelect] embed tabs switch themselves; page tabs go through cr-tabs */
function tabButton(current, tab, key, count, onSelect) {
  const selected = current === tab;
  return html`<button type="button" class="cr-tab ${selected ? 'active' : ''}" data-tab=${tab} role="tab" aria-selected=${String(selected)}
    tabindex=${selected ? 0 : -1} @click=${onSelect ? () => { onSelect(tab); paint(); } : nothing}>${t(key)}${count ? ` (${count})` : ''}</button>`;
}

/**
 * @param {string} current selected tab
 * @param {(tab: string) => void} onChange
 * @param {boolean} embedded an embed keeps its tab in memory: cr-tabs would read and write a shared
 *   localStorage key and move the Settings page (or another card) along with it
 */
function tabBar(current, onChange, embedded) {
  const buttons = (onSelect) => html`
    ${tabButton(current, 'status', 'settings.networkTabStatus', 0, onSelect)}
    ${tabButton(current, 'exposures', 'settings.networkTabExposures', openExposures().length, onSelect)}
    ${tabButton(current, 'diagnostics', 'settings.networkTabDiagnostics', visibleIssues().length, onSelect)}
    ${tabButton(current, 'policy', 'settings.networkTabPolicy', 0, onSelect)}`;
  if (embedded) return html`<div class="cr-tabs network-tabs" role="tablist" aria-label=${t('settings.networkTabsAria')}>${buttons(onChange)}</div>`;
  return html`<cr-tabs class="cr-tabs network-tabs" storage-key=${TAB_STORAGE_KEY} aria-label=${t('settings.networkTabsAria')}
      @cr-tabs-change=${(e) => { onChange(e.detail?.value || TABS[0]); paint(); }}>${buttons(undefined)}</cr-tabs>`;
}

/** @param {HTMLElement | null} root */
function statusTab(root) {
  return html`<div class="cr-card">
      <div class="cr-card-head network-head">
        <h3 class="cr-section-title">${t('settings.networkLanTitle')}</h3>
        <cr-bar-button ?disabled=${state.busy || state.refreshing} @click=${() => load(true)}>${t(state.refreshing ? 'settings.networkRefreshing' : 'settings.networkRefresh')}</cr-bar-button>
      </div>
      ${lanSummary(state.report)}
    </div>
    ${helperCard(root)}`;
}

/** @param {string} tab @param {HTMLElement} root @param {boolean} embedded */
function tabContent(tab, root, embedded) {
  if (tab === 'exposures') return exposuresCard();
  if (tab === 'diagnostics') return state.report ? diagnosticsCard() : html`<p class="cr-hint">${t('settings.networkLoading')}</p>`;
  if (tab === 'policy') return policyCard(embedded);
  return statusTab(root);
}

/**
 * @param {HTMLElement} root
 * @param {string} tab
 * @param {(tab: string) => void} onTab
 * @param {boolean} embedded
 */
function paintRoot(root, tab, onTab, embedded) {
  render(html`
    ${tabBar(tab, onTab, embedded)}
    <span class="cr-status" role="status" data-tone=${state.tone}>${state.message}</span>
    ${state.loadError ? html`<p class="cr-status" data-tone="error">${state.loadError}</p>` : nothing}
    <div class="network-tab-body">${tabContent(tab, root, embedded)}</div>
    ${embedded ? nothing : confirmDialog(root)}`, root);
  if (embedded) render(confirmDialog(root), embedDialogHost(root));
}

/**
 * Dialog host of an embed, outside the chat history: the chat mount sets `will-change: transform`,
 * which makes it the containing block of `position: fixed`, so a dialog inside the card would open
 * inside the scrolled history instead of over the page.
 * @type {WeakMap<HTMLElement, HTMLElement>}
 */
const embedDialogHosts = new WeakMap();
/** @param {HTMLElement} root */
function embedDialogHost(root) {
  let host = embedDialogHosts.get(root);
  if (!host) {
    host = document.createElement('div');
    // Same scope class for the dialog styles; data-network-embed keeps it out of the page paint.
    host.className = 'network-settings-root';
    host.setAttribute('data-network-embed', 'dialog');
    document.body.append(host);
    embedDialogHosts.set(root, host);
  }
  return host;
}

function paint() {
  document.querySelectorAll(PAGE_ROOT_SELECTOR).forEach((root) => {
    if (!(root instanceof HTMLElement)) return;
    paintRoot(root, state.tab, (tab) => { state.tab = tab; }, false);
  });
  for (const [root, view] of embeds) {
    if (!root.isConnected) {
      embeds.delete(root);
      const host = embedDialogHosts.get(root);
      if (host) { render(nothing, host); host.remove(); embedDialogHosts.delete(root); }
      continue;
    }
    paintRoot(root, view.tab, (tab) => { view.tab = tab; }, true);
  }
  // settingsFooters.js owns `hidden` per settings tab; Save only means something on the policy tab.
  const footer = document.querySelector('[data-settings-footer-for="connection-network"]');
  if (footer instanceof HTMLElement) footer.style.display = state.tab === 'policy' ? '' : 'none';
  const status = document.getElementById('network-save-status');
  if (status) { status.textContent = state.message; status.setAttribute('data-tone', state.tone); }
}

/** Each part paints as it arrives, so the policy and the exposures never wait for the diagnostics. */
async function load(refresh = false) {
  state.refreshing = refresh;
  paint();
  const parts = [
    api('/api/port-exposures').then((list) => { state.exposures = list.exposures || []; paint(); }).catch(() => {}),
    api('/api/port-exposures/policy').then((policy) => {
      state.policy = policy.policy;
      if (!state.draft) state.draft = toDraft(policy.policy);
      paint();
    }),
    api(`/api/net-env${refresh ? '?refresh=1' : ''}`).then((report) => {
      state.report = report; paint();
      const age = Date.now() - Date.parse(report.collectedAt);
      if (!refresh && age > REPORT_FRESH_MS) setTimeout(() => { void load(); }, REPORT_RENEW_DELAY_MS);
    }),
  ];
  if (isWsl() || !state.report) void followRunningInstall();
  const failed = (await Promise.allSettled(parts)).find((r) => r.status === 'rejected');
  state.loadError = failed ? String(/** @type {any} */ (failed).reason?.message || t('settings.networkLoadError')) : '';
  state.refreshing = false;
  paint();
}

/** `portExposuresChanged` frames come in bursts; one re-read per burst. */
const EMBED_CHANGE_DEBOUNCE_MS = 300;
let embedChangeTimer = null;
function onExposuresChanged() {
  if (!embeds.size) return;
  if (embedChangeTimer) clearTimeout(embedChangeTimer);
  embedChangeTimer = setTimeout(() => { embedChangeTimer = null; void load(); }, EMBED_CHANGE_DEBOUNCE_MS);
}

/**
 * Mounts the section into a chat widget. The embed re-reads on `cretli:apps-changed` (raised for
 * every `appsChanged` / `portExposuresChanged` frame), so an exposure that turns active shows up.
 *
 * @param {HTMLElement} root
 * @param {{ tab?: string }} [options]
 * @returns {() => void} unmount
 */
export function mountNetworkSettingsEmbed(root, options = {}) {
  const tab = TABS.includes(String(options.tab)) ? String(options.tab) : TABS[0];
  root.classList.add('network-settings-root', 'cr-form');
  root.setAttribute('data-network-embed', '');
  if (!embeds.size) window.addEventListener('cretli:apps-changed', onExposuresChanged);
  embeds.set(root, { tab });
  if (state.report || state.policy) paint();
  void load();
  return () => {
    embeds.delete(root);
    if (state.confirm?.root === root) state.confirm = null;
    if (!embeds.size) window.removeEventListener('cretli:apps-changed', onExposuresChanged);
    render(nothing, root);
    const host = embedDialogHosts.get(root);
    if (host) { render(nothing, host); host.remove(); embedDialogHosts.delete(root); }
  };
}

/** Policy drafts are compared as text: inputs return strings for numeric fields. */
function hasPolicyEdits() {
  if (!state.draft || !state.policy) return false;
  const saved = toDraft(state.policy);
  return Object.keys(saved).some((key) => String(state.draft[key]) !== String(saved[key]));
}

let saveBound = false;
export function refreshNetworkSettings() {
  registerSettingsUnsavedForm(['connection-network'], {
    isDirty: hasPolicyEdits,
    discard: () => { if (state.policy) state.draft = toDraft(state.policy); paint(); },
  });
  const btn = document.getElementById('network-save-btn');
  if (btn && !saveBound) { btn.addEventListener('click', saveNetworkSettings); saveBound = true; }
  return load();
}
