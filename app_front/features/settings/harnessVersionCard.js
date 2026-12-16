import { configurationState } from '../../state/index.js';
/**
 * Settings → Harness: version inventory, explicit package update and model refresh.
 */

import {
  getHarnessUpdateJob,
  getHarnessVersions,
  installMistralSdk,
  refreshHarnessModelsCatalog,
  startHarnessUpdateAll,
  updateHarnessPackages,
} from '../../core/api/index.js';
import { t, getCurrentLang } from '../../i18n/index.js';
import { isHarnessSubtabOf } from '../../../lib/spa-routes.js';
import {
  HARNESS_VERSION_CARD_IDS,
  buildHarnessVersionCardModel,
  buildOverviewVersionModel,
  collectUpdatablePackages,
  countUpdatableHarnesses,
  packageCanBeUpdated,
  renderHarnessVersionCardHtml,
} from './harnessVersionModel.js';
import { crConfirm } from '../../lib/crDialogs.js';
import { restartServer } from '../../app/serverRestartCoordinator.js';

const UPDATE_JOB_POLL_INTERVAL_MS = 3000;

/** @type {any} */
let cachedVersionsPayload = null;
/** @type {any} */
let cachedUpdateJob = null;
/** @type {number} */
let cachedActiveDelegations = 0;
/** @type {ReturnType<typeof setInterval> | null} */
let jobPollTimer = null;
let jobHydrated = false;
/** @type {Map<string, { hosts: HTMLElement[], harnessId: string, modelsRefreshResult: object|null, busy: string, error: string, installNotice: string }>} */
const controllers = new Map();
let wired = false;

/**
 * @param {any} job
 * @returns {boolean}
 */
function isJobRunning(job) {
  return Boolean(job && typeof job === 'object' && Array.isArray(job.steps) && job.steps.length > 0 && !job.finishedAt);
}

/**
 * @returns {void}
 */
function stopJobPolling() {
  if (jobPollTimer !== null) {
    clearInterval(jobPollTimer);
    jobPollTimer = null;
  }
}

/**
 * Starts a polling fallback while a background job is active so updates still
 * arrive even if the WS connection drops or reconnects.
 *
 * @returns {void}
 */
function ensureJobPolling() {
  if (jobPollTimer !== null) return;
  jobPollTimer = setInterval(() => {
    if (!isJobRunning(cachedUpdateJob)) {
      stopJobPolling();
      return;
    }
    void loadUpdateJobState();
  }, UPDATE_JOB_POLL_INTERVAL_MS);
}

/**
 * Refreshes the cached version inventory from the server without forcing an
 * extra upstream check (the finished job already persisted a forced check).
 *
 * @returns {Promise<void>}
 */
async function refreshInventoryAfterJobFinish() {
  try {
    const data = await getHarnessVersions({ check: false, persist: false });
    if (!data?.ok) return;
    cachedVersionsPayload = data;
    applyOverviewTabBadge();
    for (const row of controllers.values()) paintRecord(row);
  } catch {
    // Non-fatal: the job state itself is already rendered.
  }
}

/**
 * Applies a job snapshot from GET, POST or WS and repaints every mounted card.
 *
 * @param {any} job
 * @returns {void}
 */
function applyUpdateJobSnapshot(job) {
  const wasRunning = isJobRunning(cachedUpdateJob);
  const prevJobId = cachedUpdateJob?.jobId || '';
  cachedUpdateJob = job && typeof job === 'object' ? job : null;
  const nowRunning = isJobRunning(cachedUpdateJob);
  if (nowRunning) {
    ensureJobPolling();
  } else {
    stopJobPolling();
  }
  for (const row of controllers.values()) paintRecord(row);
  if (wasRunning && !nowRunning && cachedUpdateJob && (!prevJobId || cachedUpdateJob.jobId === prevJobId)) {
    void refreshInventoryAfterJobFinish();
  }
}

/**
 * Fetches current/last job snapshot and active delegation count from the server.
 *
 * @returns {Promise<{ job: any, activeDelegations: number }>}
 */
async function loadUpdateJobState() {
  try {
    const data = await getHarnessUpdateJob();
    if (data?.ok) {
      jobHydrated = true;
      cachedActiveDelegations = Number(data.activeDelegations) || 0;
      applyUpdateJobSnapshot(data.job || null);
      return { job: cachedUpdateJob, activeDelegations: cachedActiveDelegations };
    }
  } catch {
    // Ignore transient errors; WS or next poll will recover.
  }
  return { job: cachedUpdateJob, activeDelegations: cachedActiveDelegations };
}

/**
 * @param {string} harnessId
 * @returns {string}
 */
function harnessLabel(harnessId) {
  const keyById = {
    sdk: 'settings.harnessSdk',
    openrouter: 'settings.harnessOpenRouter',
    mistral: 'settings.harnessMistral',
    opencode: 'settings.harnessOpenCode',
    codebuddy: 'settings.harnessCodeBuddy',
    deepseek: 'settings.harnessDeepSeek',
    qwen: 'settings.harnessQwen',
    claude: 'settings.harnessClaude',
    codex: 'settings.harnessCodex',
  };
  const key = keyById[harnessId];
  return key ? t(key) : harnessId;
}

/**
 * @param {any} record
 * @returns {void}
 */
function paintRecord(record) {
  const lang = getCurrentLang();
  const model = record.harnessId === 'overview'
    ? buildOverviewVersionModel(cachedVersionsPayload, { lang, updateJob: cachedUpdateJob })
    : buildHarnessVersionCardModel(cachedVersionsPayload, record.harnessId, { lang, updateJob: cachedUpdateJob });
  const html = renderHarnessVersionCardHtml(model, {
    t,
    lang,
    harnessLabel: record.harnessId === 'overview' ? undefined : harnessLabel(record.harnessId),
    modelsRefreshResult: record.harnessId === 'overview' ? null : record.modelsRefreshResult,
    busy: record.busy,
    error: record.error,
    installNotice: record.installNotice,
    updateJob: cachedUpdateJob,
  });
  for (const host of record.hosts) {
    host.innerHTML = html;
    wireHostActions(host, record);
  }
}

/**
 * @param {HTMLElement} host
 * @param {{ harnessId: string, busy: string }} record
 * @returns {void}
 */
function wireHostActions(host, record) {
  const installBtn = host.querySelector('[data-action="install-mistral"]');
  if (installBtn instanceof HTMLButtonElement) {
    installBtn.onclick = () => { void runMistralInstall(record.harnessId); };
  }
  const updateAllBtn = host.querySelector('[data-action="update-all"]');
  if (updateAllBtn instanceof HTMLButtonElement) {
    updateAllBtn.onclick = () => { void runUpdateAll(); };
  }
  const updateBtn = host.querySelector('[data-action="update-packages"]');
  if (updateBtn instanceof HTMLButtonElement) {
    updateBtn.onclick = () => { void runUpdatePackages(record.harnessId); };
  }
  const restartBtn = host.querySelector('[data-action="restart-server"]');
  if (restartBtn instanceof HTMLButtonElement) {
    restartBtn.onclick = () => { void restartServer({ source: 'harness-update', mode: 'drain' }); };
  }
  const checkBtn = host.querySelector('[data-action="check-updates"]');
  if (checkBtn instanceof HTMLButtonElement) {
    checkBtn.onclick = () => {
      void runCheckUpdates(record.harnessId);
    };
  }
  const refreshBtn = host.querySelector('[data-action="refresh-models"]');
  if (refreshBtn instanceof HTMLButtonElement) {
    refreshBtn.onclick = () => {
      if (record.harnessId === 'overview') return;
      void runRefreshModels(record.harnessId);
    };
  }
}

async function runMistralInstall(harnessId) {
  const record = controllers.get(harnessId);
  if (!record || record.busy || isJobRunning(cachedUpdateJob) || (harnessId !== 'mistral' && harnessId !== 'overview')) return;
  record.busy = 'install';
  record.error = '';
  paintRecord(record);
  try {
    const result = await installMistralSdk();
    if (!result?.ok) {
      record.error = result?.error || t('harnessVersion.installFailed');
      return;
    }
    cachedVersionsPayload = null;
    record.installNotice = t('harnessVersion.installRestartRequired');
    const data = await getHarnessVersions({ check: false, persist: true }).catch(() => null);
    if (data?.ok) {
      cachedVersionsPayload = data;
      applyOverviewTabBadge();
      for (const row of controllers.values()) {
        if (row !== record) paintRecord(row);
      }
    }
  } catch (error) {
    record.error = error?.message || t('harnessVersion.installFailed');
  } finally {
    record.busy = '';
    paintRecord(record);
  }
}

/**
 * Starts the sequential background update job for all updatable harnesses after
 * a single confirmation showing all target packages and any active delegations.
 *
 * @returns {Promise<void>}
 */
async function runUpdateAll() {
  const record = controllers.get('overview');
  if (!record || record.busy || isJobRunning(cachedUpdateJob)) return;
  const targets = collectUpdatablePackages(cachedVersionsPayload);
  if (!targets.length) return;
  const { activeDelegations } = await loadUpdateJobState();
  if (isJobRunning(cachedUpdateJob)) return;
  const list = targets.map((pkg) => `${pkg.name} ${pkg.installed} → ${pkg.latest}`).join('\n');
  const confirmParts = [t('harnessVersion.updateAllConfirm', { packages: list })];
  if (activeDelegations > 0) {
    confirmParts.push(t('harnessVersion.updateAllDelegationsWarning', { count: activeDelegations }));
  }
  if (!(await crConfirm(confirmParts.join('\n\n')))) return;
  record.busy = 'update-all';
  record.error = '';
  record.installNotice = '';
  paintRecord(record);
  try {
    const data = await startHarnessUpdateAll();
    if (!data?.ok) {
      record.error = data?.error || t('harnessVersion.updateAllFailed');
      return;
    }
    cachedActiveDelegations = Number(data.activeDelegations) || 0;
    applyUpdateJobSnapshot(data.job || null);
  } catch (error) {
    record.error = error?.message || t('harnessVersion.updateAllFailed');
  } finally {
    record.busy = '';
    paintRecord(record);
  }
}

/**
 * @param {string} harnessId
 * @returns {Promise<void>}
 */
async function runUpdatePackages(harnessId) {
  const record = controllers.get(harnessId);
  if (!record || record.busy || isJobRunning(cachedUpdateJob) || harnessId === 'overview') return;
  const model = buildHarnessVersionCardModel(cachedVersionsPayload, harnessId);
  const targets = model.packages.filter((pkg) => packageCanBeUpdated(pkg));
  if (!targets.length) return;
  const list = targets.map((pkg) => `${pkg.name} ${pkg.installed} → ${pkg.latest}`).join('\n');
  if (!(await crConfirm(t('harnessVersion.updateConfirm', { packages: list })))) return;
  record.busy = 'update';
  record.error = '';
  record.installNotice = '';
  paintRecord(record);
  try {
    const data = await updateHarnessPackages(harnessId);
    if (!data?.ok) {
      record.error = data?.error || t('harnessVersion.updateFailed');
      return;
    }
    cachedVersionsPayload = data;
    record.installNotice = t('harnessVersion.updateRestartRequired');
    applyOverviewTabBadge();
    for (const row of controllers.values()) {
      if (row !== record) paintRecord(row);
    }
  } catch (error) {
    record.error = error?.message || t('harnessVersion.updateFailed');
  } finally {
    record.busy = '';
    paintRecord(record);
  }
}

/**
 * @returns {void}
 */
function applyOverviewTabBadge() {
  const overviewBtn = document.querySelector('#settings-harness-tabs [data-settings-tab="harness"]');
  if (!(overviewBtn instanceof HTMLElement)) return;
  const count = countUpdatableHarnesses(cachedVersionsPayload);
  overviewBtn.dataset.harnessUpdates = count > 0 ? 'true' : 'false';
  overviewBtn.setAttribute('aria-description', count > 0
    ? t('harnessVersion.overviewBadge', { count })
    : '');
}

/**
 * @param {string} harnessId
 * @returns {Promise<void>}
 */
async function runCheckUpdates(harnessId) {
  const record = controllers.get(harnessId);
  if (!record || record.busy) return;
  record.busy = 'check';
  record.error = '';
  paintRecord(record);
  try {
    const data = await getHarnessVersions({ check: true });
    if (!data?.ok) {
      record.error = data?.error || t('harnessVersion.loadFailed');
      return;
    }
    cachedVersionsPayload = data;
    applyOverviewTabBadge();
    for (const row of controllers.values()) paintRecord(row);
  } catch {
    record.error = t('harnessVersion.loadFailed');
  } finally {
    record.busy = '';
    paintRecord(record);
  }
}

/**
 * @param {string} harnessId
 * @returns {Promise<void>}
 */
async function runRefreshModels(harnessId) {
  const record = controllers.get(harnessId);
  if (!record || record.busy || harnessId === 'overview') return;
  record.busy = 'refresh';
  record.error = '';
  paintRecord(record);
  try {
    const data = await refreshHarnessModelsCatalog(harnessId);
    if (!data?.ok) {
      record.error = data?.error || t('harnessVersion.modelsRefreshFailed');
      record.modelsRefreshResult = null;
      return;
    }
    record.modelsRefreshResult = data;
    if (['sdk', 'openrouter', 'mistral', 'opencode', 'codebuddy', 'deepseek', 'qwen', 'claude', 'codex'].includes(harnessId)) {
      configurationState.publishModels(harnessId);
    }
  } catch {
    record.error = t('harnessVersion.modelsRefreshFailed');
    record.modelsRefreshResult = null;
  } finally {
    record.busy = '';
    paintRecord(record);
  }
}

/**
 * @param {string} harnessId
 * @returns {Promise<void>}
 */
async function loadSnapshotForHarness(harnessId) {
  const record = controllers.get(harnessId);
  if (!record || record.busy === 'load') return;
  if (!jobHydrated || isJobRunning(cachedUpdateJob)) {
    void loadUpdateJobState();
  }
  if (cachedVersionsPayload) {
    paintRecord(record);
    return;
  }
  record.busy = 'load';
  record.error = '';
  paintRecord(record);
  try {
    const data = await getHarnessVersions({ check: false, persist: true });
    if (!data?.ok) {
      record.error = data?.error || t('harnessVersion.loadFailed');
      return;
    }
    cachedVersionsPayload = data;
    applyOverviewTabBadge();
    for (const row of controllers.values()) {
      row.busy = row.harnessId === harnessId ? '' : row.busy;
      if (row.busy !== 'check' && row.busy !== 'refresh') paintRecord(row);
    }
  } catch {
    record.error = t('harnessVersion.loadFailed');
  } finally {
    if (record.busy === 'load') record.busy = '';
    paintRecord(record);
  }
}

/**
 * Registers mount hosts from the static HTML shell.
 *
 * @returns {void}
 */
export function initHarnessVersionCards() {
  if (wired) return;
  wired = true;
  document.querySelectorAll('[data-harness-version-host]').forEach((host) => {
    if (!(host instanceof HTMLElement)) return;
    const harnessId = String(host.dataset.harnessVersionHost || '').trim().toLowerCase();
    if (!harnessId) return;
    let record = controllers.get(harnessId);
    if (!record) {
      record = {
        hosts: [],
        harnessId,
        modelsRefreshResult: null,
        busy: '',
        error: '',
        installNotice: '',
      };
      controllers.set(harnessId, record);
    }
    record.hosts.push(host);
  });
  window.addEventListener('cr-lang-changed', () => {
    for (const record of controllers.values()) paintRecord(record);
  });
  window.addEventListener('cretli-harness-update-job', (event) => {
    const customEvent = /** @type {CustomEvent} */ (event);
    applyUpdateJobSnapshot(customEvent?.detail || null);
  });
}

/**
 * Lazy-load when a harness settings tab becomes visible.
 *
 * @param {string} tabId
 * @returns {void}
 */
export function refreshHarnessVersionCardsForTab(tabId) {
  if (!wired) initHarnessVersionCards();
  if (tabId === 'harness-overview-plugins') {
    void loadSnapshotForHarness('overview');
    return;
  }
  for (const harnessId of HARNESS_VERSION_CARD_IDS) {
    if (isHarnessSubtabOf(tabId, harnessId)) {
      void loadSnapshotForHarness(harnessId);
      return;
    }
  }
}
