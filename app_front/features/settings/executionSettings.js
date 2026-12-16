/**
 * Settings → Execution: per-workspace default execution folder, worktree
 * layout and worktree cleanup (janitor). Shared by the Workspace Watcher cycle
 * and the manual "run todo" start; stored server-side in a store independent
 * of the watcher.
 */

import '../../components/ui/cr-bar-button.js';
import '../../components/ui/cr-bar-input.js';
import '../../components/ui/cr-bar-select.js';
import '../../components/ui/cr-bar-textarea.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { getWatcherWorkspaceFolder, scopeWatcherRequestToWorkspace } from '../watcher/watcherWorkspaceScope.js';

const ROOT_ID = 'settings-execution-root';
const DIRTY_POLICIES = ['block', 'head', 'snapshot'];
const CLEANUP_MODES = ['apply', 'dry-run', 'off'];
const CLEANUP_DEFAULTS = { mode: 'apply', intervalMinutes: 30, maxRemovals: 20 };
const CLEANUP_LIMITS = { intervalMinutes: { min: 5, max: 1440 }, maxRemovals: { min: 1, max: 200 } };
/** Candidate rows shown under the last-run summary. */
const CANDIDATE_LIST_LIMIT = 10;
/** Status poll while a janitor run is in progress. */
const CLEANUP_POLL_MS = 2000;
/** Stop polling after this long; the next panel refresh picks the result up. */
const CLEANUP_POLL_MAX_MS = 15 * 60 * 1000;
/** Reason / skip / stop codes with a translation (`settings.executionCleanupReason_<code>`). */
const CLEANUP_REASON_CODES = new Set([
  'integrated', 'no_code_changes', 'stale_execution', 'integrated_contained', 'integrated_unchanged', 'integrated_in_target', 'directory_missing', 'rejected',
  'disabled', 'not_due', 'integration_locked', 'activity_unavailable', 'error', 'max_removals',
]);
/** @type {ReturnType<typeof setTimeout> | null} */
let cleanupPollTimer = null;
/** Saved cleanup block; Run now / Preview use it, so unsaved edits block them. */
let savedCleanup = { ...CLEANUP_DEFAULTS };
/** Last janitor status, kept to repaint the buttons when the form changes. */
let lastJanitor = null;
/** Absolute path on POSIX (`/...`) or Windows (`C:\...` / `C:/...`). */
const ABSOLUTE_PATH_RE = /^(?:[A-Za-z]:[\\/]|\/)/;

/**
 * Server-proposed layout for the workspace (from the repo root).
 * @typedef {{
 *   available?: boolean,
 *   repoRoot?: string,
 *   executionMode?: string,
 *   worktree?: Record<string, any>,
 * }} ExecutionProposal
 */

/**
 * `GET /api/execution-settings` payload as consumed by `render`.
 * @typedef {{
 *   effective?: Record<string, any>,
 *   proposal?: ExecutionProposal | null,
 *   saved?: Record<string, any>,
 *   cleanupDefaults?: Record<string, any>,
 *   cleanupLimits?: Record<string, any>,
 * }} ExecutionSettingsData
 */

/** Form control read through `.value` (cr-bar-input / select / textarea, radio). */
/** @typedef {Element & { value?: string }} ValueElement */

/** @type {{ proposal: ExecutionProposal | null, cleanupDefaults: Record<string, any>, cleanupLimits: Record<string, any> }} */
const state = { proposal: null, cleanupDefaults: CLEANUP_DEFAULTS, cleanupLimits: CLEANUP_LIMITS };

/**
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [options]
 */
async function api(path, options = {}) {
  const scoped = scopeWatcherRequestToWorkspace(path, options, getWatcherWorkspaceFolder());
  const headers = { Accept: 'application/json', 'Accept-Language': getCurrentLang() };
  if (scoped.options.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await cretliApiFetch(scoped.path, {
    method: scoped.options.method || 'GET',
    headers,
    credentials: 'include',
    body: scoped.options.body !== undefined ? JSON.stringify(scoped.options.body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * One argv argument per non-empty line; never a shell string.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function prepareLines(value) {
  if (Array.isArray(value)) return value.map((part) => String(part ?? '').trim()).filter(Boolean);
  return String(value ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
}

/**
 * @param {HTMLElement} root
 * @param {ExecutionSettingsData} data API response (`effective`, `proposal`, `saved`)
 */
function render(root, data) {
  const eff = data.effective || {};
  const wt = eff.worktree || {};
  const isWorktree = eff.executionMode === 'worktree';
  state.proposal = data.proposal || null;
  if (data.cleanupDefaults) state.cleanupDefaults = data.cleanupDefaults;
  if (data.cleanupLimits) state.cleanupLimits = data.cleanupLimits;
  const cleanup = { ...state.cleanupDefaults, ...(eff.cleanup || {}) };
  savedCleanup = { ...cleanup };
  const limits = state.cleanupLimits;
  const field = (id, key, label, placeholder) => `<label class="cr-field"><span class="cr-field-label">${esc(t(label))}</span><cr-bar-input id="${id}" type="text" aria-label="${esc(t(label))}" placeholder="${esc(placeholder)}" value="${esc(wt[key] || '')}"></cr-bar-input></label>`;
  root.innerHTML = `
    <div class="cr-execution-body">
      <div class="cr-card cr-settings-card cr-form">
        <p class="cr-hint">${esc(t('settings.executionHint'))}</p>
        <div class="cr-field">
          <span class="cr-field-label">${esc(t('settings.executionMode'))}</span>
          <label class="cr-check"><input type="radio" name="execution-mode" value="project"${isWorktree ? '' : ' checked'}> ${esc(t('settings.executionModeProject'))}</label>
          <label class="cr-check"><input type="radio" name="execution-mode" value="worktree"${isWorktree ? ' checked' : ''}> ${esc(t('settings.executionModeWorktree'))}</label>
        </div>
        ${field('execution-root', 'root', 'settings.executionWorktreeRoot', '/var/lib/cretli/worktrees')}
        ${field('execution-namespace', 'namespace', 'settings.executionWorktreeNamespace', 'my-app')}
        ${field('execution-branch-prefix', 'branchPrefix', 'settings.executionWorktreeBranchPrefix', 'my-app/todo/')}
        ${field('execution-directory-prefix', 'directoryPrefix', 'settings.executionWorktreeDirectoryPrefix', 't-')}
        <div class="cr-field">
          <span class="cr-field-label">${esc(t('settings.executionDirtyPolicy'))}</span>
          <cr-bar-select id="execution-dirty-policy" value="${DIRTY_POLICIES.includes(wt.dirtyPolicy) ? wt.dirtyPolicy : 'block'}"></cr-bar-select>
          <p class="cr-hint">${esc(t('settings.executionDirtyPolicyHint'))}</p>
        </div>
        <div class="cr-field-group">
          <label class="cr-field"><span class="cr-field-label">${esc(t('settings.executionPrepare'))}</span><cr-bar-textarea id="execution-prepare" rows="3" aria-label="${esc(t('settings.executionPrepare'))}" placeholder="npm&#10;ci" value="${esc(prepareLines(wt.prepareCommand).join('\n'))}"></cr-bar-textarea></label>
          <p class="cr-hint">${esc(t('settings.executionPrepareHint'))}</p>
        </div>
        ${data.proposal?.available ? `<p class="cr-hint">${esc(t('settings.executionProposalHint'))} <code>${esc(data.proposal.repoRoot || '')}</code></p>` : ''}
      </div>
      <div class="cr-card cr-settings-card cr-form">
        <h3 class="cr-section-title">${esc(t('settings.executionCleanupTitle'))}</h3>
        <p class="cr-hint">${esc(t('settings.executionCleanupHint'))}</p>
        <div class="cr-field">
          <span class="cr-field-label">${esc(t('settings.executionCleanupMode'))}</span>
          <cr-bar-select id="execution-cleanup-mode" value="${esc(CLEANUP_MODES.includes(cleanup.mode) ? cleanup.mode : 'apply')}"></cr-bar-select>
        </div>
        <label class="cr-field"><span class="cr-field-label">${esc(t('settings.executionCleanupInterval', limits.intervalMinutes))}</span><cr-bar-input id="execution-cleanup-interval" type="number" min="${limits.intervalMinutes.min}" max="${limits.intervalMinutes.max}" step="1" value="${esc(cleanup.intervalMinutes)}"></cr-bar-input></label>
        <label class="cr-field"><span class="cr-field-label">${esc(t('settings.executionCleanupMaxRemovals', limits.maxRemovals))}</span><cr-bar-input id="execution-cleanup-max" type="number" min="${limits.maxRemovals.min}" max="${limits.maxRemovals.max}" step="1" value="${esc(cleanup.maxRemovals)}"></cr-bar-input></label>
        <p class="cr-hint" id="execution-cleanup-env" hidden></p>
        <p class="cr-hint" id="execution-cleanup-unsaved" hidden>${esc(t('settings.executionCleanupUnsaved'))}</p>
        <p class="cr-hint" id="execution-cleanup-last"></p>
        <ul class="cr-hint" id="execution-cleanup-candidates" hidden></ul>
        <div class="cr-row">
          <cr-bar-button id="execution-cleanup-preview">${esc(t('settings.executionCleanupPreview'))}</cr-bar-button>
          <cr-bar-button id="execution-cleanup-run">${esc(t('settings.executionCleanupRunNow'))}</cr-bar-button>
        </div>
        <p class="cr-status" id="execution-status" data-tone=""></p>
      </div>
    </div>`;
  /** @type {(HTMLElement & { options: Array<{ value: string, label: string }> }) | null} */
  const select = root.querySelector('#execution-dirty-policy');
  if (select) select.options = DIRTY_POLICIES.map((value) => ({ value, label: t(`settings.executionDirtyPolicy_${value}`) }));
  /** @type {(HTMLElement & { options: Array<{ value: string, label: string }> }) | null} */
  const modeSelect = root.querySelector('#execution-cleanup-mode');
  if (modeSelect) modeSelect.options = CLEANUP_MODES.map((value) => ({ value, label: t(`settings.executionCleanupMode_${value.replace('-', '_')}`) }));
}

/**
 * @param {number} bytes
 * @returns {string}
 */
function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} kB`;
  return `${value} B`;
}

/**
 * @param {unknown} iso
 * @returns {string}
 */
function formatTime(iso) {
  const ms = Date.parse(String(iso || ''));
  return Number.isFinite(ms) ? new Date(ms).toLocaleString(getCurrentLang()) : '';
}

/**
 * @param {unknown} code
 * @returns {string} translated reason, or the raw code when it has no label
 */
function reasonLabel(code) {
  const value = String(code || '');
  return CLEANUP_REASON_CODES.has(value) ? t(`settings.executionCleanupReason_${value}`) : value;
}

/**
 * Paint the janitor status (env limits, last run, next run, candidates).
 * Built with textContent / DOM nodes only.
 *
 * @param {HTMLElement} root
 * @param {Record<string, any> | null} janitor
 */
function renderCleanupStatus(root, janitor) {
  /** @type {HTMLElement | null} */
  const envEl = root.querySelector('#execution-cleanup-env');
  const lastEl = root.querySelector('#execution-cleanup-last');
  /** @type {HTMLElement | null} */
  const listEl = root.querySelector('#execution-cleanup-candidates');
  if (!envEl || !lastEl || !listEl) return;
  const env = janitor?.envMode || 'apply';
  envEl.hidden = env === 'apply' && janitor?.started !== false;
  envEl.textContent = env === 'off' ? t('settings.executionCleanupEnvOff')
    : env === 'dry-run' ? t('settings.executionCleanupEnvDryRun')
      : janitor?.started === false ? t('settings.executionCleanupNotStarted') : '';
  const last = janitor?.lastPass || null;
  const parts = [];
  const running = janitor?.running === true;
  if (running) parts.push(t('settings.executionCleanupRunning'));
  if (!last) {
    if (!running) parts.push(t('settings.executionCleanupNever'));
  } else if (last.skipped) {
    const reason = last.message ? `${reasonLabel(last.skipped)} (${String(last.message)})` : reasonLabel(last.skipped);
    parts.push(t('settings.executionCleanupLastSkipped', { time: formatTime(last.at), reason }));
  } else if (last.dryRun) {
    parts.push(t('settings.executionCleanupLastDryRun', {
      time: formatTime(last.at),
      candidates: last.candidates ?? 0,
      dirs: last.candidateDirs ?? 0,
      size: formatBytes(last.candidateBytes),
      kept: last.kept ?? 0,
    }));
  } else {
    parts.push(t('settings.executionCleanupLast', {
      time: formatTime(last.at),
      mode: t(`settings.executionCleanupMode_${String(last.mode || 'apply').replace('-', '_')}`),
      candidates: last.candidates ?? 0,
      removed: last.removedCount ?? 0,
      failed: last.failedCount ?? 0,
      kept: last.kept ?? 0,
      freed: formatBytes(last.freedBytes),
    }));
    if (last.stopped) parts.push(t('settings.executionCleanupStopped', { reason: reasonLabel(last.stopped) }));
  }
  if (!running && janitor?.nextDueAt && janitor?.effectiveMode !== 'off') parts.push(t('settings.executionCleanupNext', { time: formatTime(janitor.nextDueAt) }));
  lastEl.textContent = parts.join(' ');
  const rows = Array.isArray(last?.candidateRows) ? last.candidateRows.slice(0, CANDIDATE_LIST_LIMIT) : [];
  listEl.replaceChildren(...rows.map((row) => {
    const item = document.createElement('li');
    const label = String(row.title || row.todoId || '');
    item.textContent = `${label} — ${reasonLabel(row.reason)}${row.sizeBytes ? ` (${formatBytes(row.sizeBytes)})` : ''}`;
    return item;
  }));
  listEl.hidden = rows.length === 0;
  listEl.setAttribute('aria-label', t('settings.executionCleanupCandidates'));
  lastJanitor = janitor;
  syncCleanupButtons(root);
}

/**
 * @param {HTMLElement} root
 * @returns {boolean} true when the cleanup fields differ from the saved block
 */
function cleanupFormDirty(root) {
  const val = (id) => String(/** @type {ValueElement | null} */ (root.querySelector(id))?.value ?? '').trim();
  return val('#execution-cleanup-mode') !== String(savedCleanup.mode)
    || val('#execution-cleanup-interval') !== String(savedCleanup.intervalMinutes)
    || val('#execution-cleanup-max') !== String(savedCleanup.maxRemovals);
}

/**
 * Run now / Preview are off while a run is in progress, the janitor is off,
 * or the cleanup fields hold unsaved edits (a run uses the saved settings).
 *
 * @param {HTMLElement} root
 */
function syncCleanupButtons(root) {
  const dirty = cleanupFormDirty(root);
  /** @type {HTMLElement | null} */
  const hint = root.querySelector('#execution-cleanup-unsaved');
  if (hint) hint.hidden = !dirty;
  for (const id of ['#execution-cleanup-preview', '#execution-cleanup-run']) {
    /** @type {(HTMLElement & { disabled: boolean }) | null} */
    const button = root.querySelector(id);
    if (button) button.disabled = dirty || lastJanitor?.running === true || lastJanitor?.effectiveMode === 'off';
  }
}

/**
 * Fetch and paint the janitor status; while a run is in progress keep polling
 * until it ends (or the panel is gone), then report how the run finished.
 *
 * @param {HTMLElement} root
 * @param {{ startedAt?: number, announce?: boolean }} [poll]
 */
async function refreshCleanupStatus(root, poll = {}) {
  if (cleanupPollTimer) {
    clearTimeout(cleanupPollTimer);
    cleanupPollTimer = null;
  }
  const { status, json } = await api('/api/execution-settings/janitor');
  if (status !== 200 || !json?.ok || !root.isConnected) return;
  const janitor = json.janitor || null;
  renderCleanupStatus(root, janitor);
  const startedAt = poll.startedAt ?? Date.now();
  if (janitor?.running && Date.now() - startedAt < CLEANUP_POLL_MAX_MS) {
    cleanupPollTimer = setTimeout(() => { void refreshCleanupStatus(root, { ...poll, startedAt }); }, CLEANUP_POLL_MS);
    return;
  }
  if (poll.announce && !janitor?.running) {
    const last = janitor?.lastPass;
    if (!last) setStatus(root, t('settings.executionCleanupNothing'));
    else setStatus(root, last.skipped ? reasonLabel(last.skipped) : t('settings.executionCleanupDone'), last.skipped ? 'error' : 'success');
  }
}

/**
 * @param {HTMLElement} root
 * @param {boolean} dryRun
 */
async function runCleanup(root, dryRun) {
  setStatus(root, t('settings.executionCleanupRunning'));
  const { status, json } = await api('/api/execution-settings/janitor/run', { method: 'POST', body: { dryRun } });
  if (status === 409) return setStatus(root, t('settings.executionCleanupBusy'), 'error');
  if (status !== 202 || !json?.ok) return setStatus(root, json?.error || t('settings.executionCleanupRunFailed'), 'error');
  renderCleanupStatus(root, json.janitor || null);
  await refreshCleanupStatus(root, { announce: true });
}

/**
 * @param {HTMLElement} root
 * @param {string} text
 * @param {'error' | 'success' | ''} tone
 */
function setStatus(root, text, tone = '') {
  /** @type {HTMLElement | null} */
  const el = root.querySelector('#execution-status');
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
}

/**
 * @param {HTMLElement} root
 * @returns {{ body: object, error: string }}
 */
function readForm(root) {
  const val = (id) => String(/** @type {ValueElement | null} */ (root.querySelector(id))?.value || '').trim();
  const executionMode = /** @type {HTMLInputElement | null} */ (root.querySelector('input[name="execution-mode"]:checked'))?.value === 'worktree' ? 'worktree' : 'project';
  const worktree = {
    root: val('#execution-root'),
    namespace: val('#execution-namespace'),
    branchPrefix: val('#execution-branch-prefix'),
    directoryPrefix: val('#execution-directory-prefix'),
    dirtyPolicy: val('#execution-dirty-policy') || 'block',
    prepareCommand: prepareLines(/** @type {ValueElement | null} */ (root.querySelector('#execution-prepare'))?.value || ''),
  };
  const limits = state.cleanupLimits;
  const toInt = (id) => {
    const raw = val(id);
    return /^\d+$/.test(raw) ? Number(raw) : NaN;
  };
  const cleanup = {
    mode: CLEANUP_MODES.includes(val('#execution-cleanup-mode')) ? val('#execution-cleanup-mode') : 'apply',
    intervalMinutes: toInt('#execution-cleanup-interval'),
    maxRemovals: toInt('#execution-cleanup-max'),
  };
  let error = '';
  const inRange = (value, range) => Number.isInteger(value) && value >= range.min && value <= range.max;
  if (!inRange(cleanup.intervalMinutes, limits.intervalMinutes) || !inRange(cleanup.maxRemovals, limits.maxRemovals)) {
    error = t('settings.executionValidationCleanup', {
      imin: limits.intervalMinutes.min, imax: limits.intervalMinutes.max, rmin: limits.maxRemovals.min, rmax: limits.maxRemovals.max,
    });
  }
  const started = !error && (executionMode === 'worktree' || [worktree.root, worktree.namespace, worktree.branchPrefix, worktree.directoryPrefix].some(Boolean));
  if (started) {
    if (worktree.root && !ABSOLUTE_PATH_RE.test(worktree.root)) error = t('settings.executionValidationRoot');
    else if (/[\\/]/.test(worktree.namespace) || worktree.namespace === '.' || worktree.namespace === '..') error = t('settings.executionValidationNamespace');
    else if (executionMode === 'worktree' && state.proposal?.available !== true
      && (!worktree.root || !worktree.namespace || !worktree.branchPrefix || !worktree.directoryPrefix)) {
      error = t('settings.executionValidationLayout');
    }
  }
  return { body: { executionMode, worktree, cleanup }, error };
}

/** Fetch and paint the panel. */
export async function refreshExecutionSettingsPanel() {
  const root = document.getElementById(ROOT_ID);
  if (!root) return;
  const { status, json } = await api('/api/execution-settings');
  if (status !== 200 || !json?.ok) {
    root.textContent = json?.error || t('settings.executionLoadFailed');
    return;
  }
  render(root, json);
  await refreshCleanupStatus(root);
}

/** Wire the panel once (delegated listeners survive re-render). */
export function initExecutionSettingsPanel() {
  const root = document.getElementById(ROOT_ID);
  if (!root || root.dataset.bound === 'true') return;
  root.dataset.bound = 'true';
  const onCleanupEdit = (/** @type {Event} */ event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (target && /^execution-cleanup-/.test(target.id || '')) syncCleanupButtons(root);
  };
  root.addEventListener('input', onCleanupEdit);
  root.addEventListener('change', onCleanupEdit);
  // Save/Reset live in the shared settings footer (a sibling of the scroll box),
  // outside `root`, so the listener is delegated from the whole panel.
  (document.getElementById('settings-panel') || root).addEventListener('click', async (event) => {
    const target = event.target instanceof Element ? event.target.closest('cr-bar-button') : null;
    if (!target) return;
    if (target.id === 'execution-cleanup-preview' || target.id === 'execution-cleanup-run') {
      if (/** @type {any} */ (target).disabled) return;
      await runCleanup(root, target.id === 'execution-cleanup-preview');
      return;
    }
    if (!['execution-save', 'execution-reset'].includes(target.id)) return;
    if (target.id === 'execution-reset') {
      const proposal = state.proposal || {};
      const wt = proposal.worktree || {};
      render(root, { effective: { executionMode: proposal.executionMode || 'project', worktree: wt, cleanup: state.cleanupDefaults }, proposal });
      await refreshCleanupStatus(root);
      return;
    }
    if (target.id !== 'execution-save') return;
    const { body, error } = readForm(root);
    if (error) return setStatus(root, error, 'error');
    const { status, json } = await api('/api/execution-settings', { method: 'PATCH', body });
    if (status !== 200 || !json?.ok) return setStatus(root, json?.error || t('settings.executionSaveFailed'), 'error');
    render(root, json);
    await refreshCleanupStatus(root);
    setStatus(root, t('settings.executionSaved'), 'success');
  });
}
