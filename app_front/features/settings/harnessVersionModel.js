/**
 * Pure helpers for Settings → Harness version cards (read-only inventory + model refresh).
 */

import { escapeHtml } from '../usage/usageCharts.js';

/** @type {readonly string[]} */
export const HARNESS_VERSION_CARD_IDS = Object.freeze([
  'sdk',
  'openrouter',
  'mistral',
  'opencode',
  'codebuddy',
  'deepseek',
  'qwen',
  'claude',
  'codex',
]);

/** Harnesses without POST /api/harness/models/refresh support. */
export const MODEL_REFRESH_EXCLUDED = Object.freeze(['opencode']);

/**
 * @param {unknown} payload
 * @param {string} harnessId
 * @returns {any}
 */
export function findHarnessEntry(payload, harnessId) {
  const id = String(harnessId || '').trim().toLowerCase();
  const rows = Array.isArray(payload?.harnesses) ? payload.harnesses : [];
  return rows.find((row) => String(row?.harness || '').trim().toLowerCase() === id) || null;
}

/**
 * True when registry/check state indicates a newer package version (not merely managed in manifest).
 * Missing/uninstalled packages are never considered to have updates available.
 *
 * @param {any} pkg
 * @returns {boolean}
 */
export function packageHasNewerVersion(pkg) {
  if (!pkg || typeof pkg !== 'object') return false;
  if (pkg.status === 'missing') return false;
  const mode = String(pkg.mode || '').trim();
  if (pkg.behind === true) return true;
  if (mode === 'npm-update' || mode === 'manifest-bump') return true;
  return false;
}

/**
 * True when an optional harness SDK (currently Mistral) is not installed and
 * should offer an Install action instead of reporting updates or up-to-date.
 *
 * @param {any} entry
 * @returns {boolean}
 */
export function harnessNeedsInstall(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const id = String(entry.harness || entry.harnessId || '').trim().toLowerCase();
  if (id !== 'mistral') return false;
  const packages = Array.isArray(entry.packages) ? entry.packages : [];
  const sdk = packages.find((pkg) => pkg?.name === '@mistralai/mistralai');
  if (sdk) return sdk.status === 'missing';
  return entry.status === 'missing';
}

/**
 * True when the update action can install a newer version of this package:
 * Cretli owns it (declared in a manifest, not an external binary) and the
 * registry check named a newer release.
 *
 * @param {any} pkg
 * @returns {boolean}
 */
export function packageCanBeUpdated(pkg) {
  if (!pkg || typeof pkg !== 'object') return false;
  if (pkg.status === 'missing') return false;
  if (pkg.canUpdate !== true || pkg.behind !== true) return false;
  return /^\d+\.\d+\.\d+/.test(String(pkg.latest || ''));
}

/**
 * Collects all installable package updates across all harnesses in inventory order.
 *
 * @param {unknown} payload
 * @returns {Array<{ harnessId: string, label: string, name: string, installed: string, latest: string }>}
 */
export function collectUpdatablePackages(payload) {
  const rows = Array.isArray(payload?.harnesses) ? payload.harnesses : [];
  /** @type {Array<{ harnessId: string, label: string, name: string, installed: string, latest: string }>} */
  const targets = [];
  for (const entry of rows) {
    const harnessId = String(entry?.harness || '').trim().toLowerCase();
    const label = String(entry?.label || harnessId || '').trim();
    const packages = Array.isArray(entry?.packages) ? entry.packages : [];
    for (const pkg of packages) {
      if (!packageCanBeUpdated(pkg)) continue;
      targets.push({
        harnessId,
        label,
        name: String(pkg.name || '').trim(),
        installed: String(pkg.installed || '—').trim() || '—',
        latest: String(pkg.latest || '—').trim() || '—',
      });
    }
  }
  return targets;
}

/**
 * Normalizes a server background update job snapshot into a view-model summary.
 *
 * @param {any} job
 * @returns {{
 *   jobId: string,
 *   total: number,
 *   doneCount: number,
 *   succeededCount: number,
 *   failedCount: number,
 *   running: boolean,
 *   finished: boolean,
 *   restartRequired: boolean,
 *   percent: number,
 *   stepsByHarness: Map<string, { harness: string, status: string, targets: Array<{ name: string, from: string, to: string }>, error: string | null }>,
 * } | null}
 */
export function buildUpdateJobSummary(job) {
  if (!job || typeof job !== 'object' || !Array.isArray(job.steps) || !job.steps.length) {
    return null;
  }
  const total = job.steps.length;
  const doneCount = job.steps.filter((s) => s?.status === 'done' || s?.status === 'failed').length;
  const succeededCount = job.steps.filter((s) => s?.status === 'done').length;
  const failedCount = job.steps.filter((s) => s?.status === 'failed').length;
  const running = job.finishedAt === null || job.finishedAt === undefined;
  const percent = total > 0 ? Math.round((doneCount / total) * 100) : 0;
  const stepsByHarness = new Map();
  for (const step of job.steps) {
    const id = String(step?.harness || '').trim().toLowerCase();
    if (id) stepsByHarness.set(id, step);
  }
  return {
    jobId: String(job.jobId || ''),
    total,
    doneCount,
    succeededCount,
    failedCount,
    running,
    finished: !running,
    restartRequired: !running && succeededCount > 0,
    percent,
    stepsByHarness,
  };
}

/**
 * Formats updated target versions for a completed step.
 *
 * @param {{ targets?: Array<{ to?: string }> } | null | undefined} step
 * @returns {string}
 */
export function formatStepTargetVersions(step) {
  const targets = Array.isArray(step?.targets) ? step.targets : [];
  const versions = targets.map((item) => String(item?.to || '').trim()).filter(Boolean);
  return versions.length ? versions.join(', ') : '—';
}

/**
 * Extracts a concise single-line stderr tail for inline status display.
 *
 * @param {string|null|undefined} error
 * @param {number} [maxLen]
 * @returns {string}
 */
export function formatStepErrorTail(error, maxLen = 140) {
  const text = String(error || '').trim();
  if (!text) return 'npm install failed';
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const lastLine = lines.length ? lines[lines.length - 1] : text;
  if (lastLine.length <= maxLen) return lastLine;
  return `…${lastLine.slice(-(maxLen - 1))}`;
}

/**
 * @param {any} entry
 * @returns {boolean}
 */
export function harnessHasUpdatesAvailable(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const packages = Array.isArray(entry.packages) ? entry.packages : [];
  return packages.some((pkg) => packageHasNewerVersion(pkg));
}

/**
 * @param {unknown} payload
 * @returns {number}
 */
export function countUpdatableHarnesses(payload) {
  const rows = Array.isArray(payload?.harnesses) ? payload.harnesses : [];
  return rows.filter((row) => harnessHasUpdatesAvailable(row)).length;
}

/**
 * @param {string|null|undefined} iso
 * @param {string} [lang]
 * @returns {string}
 */
export function formatVersionTimestamp(iso, lang = 'en') {
  const text = String(iso || '').trim();
  if (!text) return '';
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(lang === 'pl' ? 'pl-PL' : 'en-US', {
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(date);
}

/**
 * @param {any} pkg
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
export function packageUpdateHint(pkg, t) {
  if (pkg?.updateError) return t('harnessVersion.packageUpdateError', { error: String(pkg.updateError) });
  if (!packageHasNewerVersion(pkg)) return '';
  const mode = String(pkg?.mode || '').trim();
  if (mode === 'manifest-bump') return t('harnessVersion.packageManifestBump');
  if (mode === 'npm-update') return t('harnessVersion.packageUpdateAvailable');
  if (pkg?.behind) return t('harnessVersion.packageBehind', { latest: String(pkg.latest || '—') });
  return '';
}

/**
 * @param {any} entry
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
export function harnessSummaryText(entry, t) {
  if (!entry) return t('harnessVersion.harnessMissing');
  if (entry.hasUpdates || harnessHasUpdatesAvailable(entry)) return t('harnessVersion.harnessUpdatesAvailable');
  if (entry.status === 'error') return t('harnessVersion.harnessStatusError');
  return t('harnessVersion.harnessUpToDate');
}

/**
 * @param {any} payload
 * @param {any} updateEnvironment
 * @param {(key: string, vars?: object) => string} t
 * @returns {string}
 */
export function dockerEnvironmentNote(payload, updateEnvironment, t) {
  const env = updateEnvironment && typeof updateEnvironment === 'object'
    ? updateEnvironment
    : payload?.updateEnvironment;
  if (!env || typeof env !== 'object') return '';
  const notes = [];
  if (env.docker) notes.push(t('harnessVersion.dockerDetected'));
  if (env.termux) notes.push(t('harnessVersion.termuxDetected'));
  if (Array.isArray(env.notes)) {
    for (const row of env.notes) {
      const text = String(row || '').trim();
      if (text) notes.push(text);
    }
  }
  return notes.join(' · ');
}

/**
 * @param {any} payload
 * @param {string} harnessId
 * @param {{ lang?: string, updateJob?: any }} [options]
 * @returns {object}
 */
export function buildHarnessVersionCardModel(payload, harnessId, options = {}) {
  const lang = options.lang || 'en';
  const entry = findHarnessEntry(payload, harnessId);
  const packages = Array.isArray(entry?.packages) ? entry.packages : [];
  const updateEnvironment = payload?.updateEnvironment;
  return {
    kind: 'single',
    harnessId: String(harnessId || '').trim().toLowerCase(),
    label: String(entry?.label || harnessId || '').trim(),
    channel: String(entry?.channel || '').trim(),
    status: String(entry?.status || '').trim(),
    canUpdate: Boolean(entry?.canUpdate),
    hasUpdates: harnessHasUpdatesAvailable(entry),
    updateJob: buildUpdateJobSummary(options.updateJob),
    updateEnvironment: updateEnvironment && typeof updateEnvironment === 'object' ? updateEnvironment : null,
    packages: packages.map((pkg) => ({
      name: String(pkg?.name || '').trim(),
      role: String(pkg?.role || '').trim(),
      installed: String(pkg?.installed || '—').trim() || '—',
      latest: String(pkg?.latest || '—').trim() || '—',
      source: String(pkg?.source || '').trim(),
      status: String(pkg?.status || '').trim(),
      mode: String(pkg?.mode || '').trim(),
      channel: String(pkg?.channel || '').trim(),
      behind: Boolean(pkg?.behind),
      canUpdate: Boolean(pkg?.canUpdate),
      declaredSpec: pkg?.declaredSpec != null ? String(pkg.declaredSpec) : '',
      updateError: pkg?.updateError != null ? String(pkg.updateError) : '',
    })),
    updateCheckedAt: String(payload?.updateCheckedAt || '').trim(),
    updateFromCache: Boolean(payload?.updateFromCache),
    updateCacheExpiresAt: String(payload?.updateCacheExpiresAt || '').trim(),
    checkedAt: String(payload?.checkedAt || '').trim(),
    lang,
  };
}

/**
 * @param {any} payload
 * @param {{ lang?: string, updateJob?: any }} [options]
 * @returns {object}
 */
export function buildOverviewVersionModel(payload, options = {}) {
  const lang = options.lang || 'en';
  const rows = Array.isArray(payload?.harnesses) ? payload.harnesses : [];
  const harnesses = rows.map((entry) => {
    const packages = Array.isArray(entry?.packages) ? entry.packages : [];
    return {
      harnessId: String(entry?.harness || '').trim().toLowerCase(),
      label: String(entry?.label || entry?.harness || '').trim(),
      canUpdate: Boolean(entry?.canUpdate),
      hasUpdates: harnessHasUpdatesAvailable(entry),
      hasInstallableUpdates: packages.some((pkg) => packageCanBeUpdated(pkg)),
      needsInstall: harnessNeedsInstall(entry),
      status: String(entry?.status || '').trim(),
      packageCount: packages.length,
    };
  });
  return {
    kind: 'overview',
    harnessId: 'overview',
    updatableCount: countUpdatableHarnesses(payload),
    installableCount: harnesses.filter((row) => row.hasInstallableUpdates).length,
    installablePackages: collectUpdatablePackages(payload),
    harnesses,
    updateJob: buildUpdateJobSummary(options.updateJob),
    updateCheckedAt: String(payload?.updateCheckedAt || '').trim(),
    updateFromCache: Boolean(payload?.updateFromCache),
    updateEnvironment: payload?.updateEnvironment && typeof payload.updateEnvironment === 'object'
      ? payload.updateEnvironment
      : null,
    checkedAt: String(payload?.checkedAt || '').trim(),
    lang,
  };
}

/**
 * @param {object} model
 * @param {{ t: (key: string, vars?: object) => string, harnessLabel?: string, modelsRefreshNote?: string, modelsRefreshResult?: any, busy?: string, error?: string, installNotice?: string, updateJob?: any }} options
 * @returns {string}
 */
export function renderHarnessVersionCardHtml(model, options) {
  const t = options.t;
  const busy = String(options.busy || '').trim();
  const error = String(options.error || '').trim();
  const refreshResult = options.modelsRefreshResult && typeof options.modelsRefreshResult === 'object'
    ? options.modelsRefreshResult
    : null;
  const jobSummary = buildUpdateJobSummary(options.updateJob) || model.updateJob || null;
  const jobRunning = Boolean(jobSummary?.running);
  const canInstallPackages = !model.updateEnvironment?.docker && !model.updateEnvironment?.termux;

  const parts = ['<div class="harness-version-panel" data-harness-version-panel="', escapeHtml(model.harnessId), '">'];
  parts.push('<div class="harness-version-head">');
  parts.push(`<h4 class="harness-version-title">${escapeHtml(t('harnessVersion.title'))}</h4>`);
  if (model.kind === 'single' && options.harnessLabel) {
    parts.push(`<span class="harness-version-subtitle">${escapeHtml(options.harnessLabel)}</span>`);
  }
  if (model.kind === 'overview' && model.updatableCount > 0) {
    parts.push(`<span class="harness-version-badge">${escapeHtml(t('harnessVersion.overviewBadge', { count: model.updatableCount }))}</span>`);
  }
  if (model.kind === 'overview' && canInstallPackages && (model.installableCount > 0 || jobRunning)) {
    const updateAllDisabled = jobRunning || busy === 'update-all' || busy === 'check' || busy === 'install';
    const updateAllLabel = (jobRunning || busy === 'update-all')
      ? t('harnessVersion.updating')
      : t('harnessVersion.updateAll');
    parts.push(`<button type="button" class="harness-version-check-btn harness-version-update-btn harness-version-update-all-btn" data-action="update-all"${updateAllDisabled ? ' disabled' : ''}>${escapeHtml(updateAllLabel)}</button>`);
  }
  parts.push('</div>');
  if (model.kind === 'overview') {
    if (jobSummary) {
      const progressText = t(
        jobSummary.running ? 'harnessVersion.updateAllProgress' : 'harnessVersion.updateAllFinished',
        { done: jobSummary.doneCount, total: jobSummary.total },
      );
      parts.push(`<div class="harness-version-job-progress" data-job-state="${jobSummary.running ? 'running' : 'finished'}">`);
      parts.push(`<div class="harness-version-job-progress-head"><span class="harness-version-job-progress-text">${escapeHtml(progressText)}</span></div>`);
      parts.push(`<div class="harness-version-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${jobSummary.total}" aria-valuenow="${jobSummary.doneCount}"><div class="harness-version-progress-fill" style="width:${jobSummary.percent}%"></div></div>`);
      parts.push('</div>');
    }
    parts.push('<ul class="harness-version-overview-list">');
    for (const row of model.harnesses) {
      const step = jobSummary?.stepsByHarness.get(row.harnessId) || null;
      parts.push(`<li class="harness-version-overview-row" data-harness-row="${escapeHtml(row.harnessId)}">`);
      parts.push(`<span class="harness-version-overview-label">${escapeHtml(row.label || row.harnessId)}</span>`);
      if (step) {
        if (step.status === 'queued') {
          parts.push(`<span class="harness-version-overview-status is-queued" data-step-status="queued">${escapeHtml(t('harnessVersion.stepQueued'))}</span>`);
        } else if (step.status === 'running') {
          parts.push(`<span class="harness-version-overview-status is-running" data-step-status="running"><span class="harness-version-step-label">${escapeHtml(t('harnessVersion.stepRunning'))}</span><span class="harness-version-indeterminate" aria-hidden="true"></span></span>`);
        } else if (step.status === 'done') {
          const versions = formatStepTargetVersions(step);
          parts.push(`<span class="harness-version-overview-status is-done" data-step-status="done">${escapeHtml(t('harnessVersion.stepDone', { version: versions }))}</span>`);
        } else if (step.status === 'failed') {
          const errTail = formatStepErrorTail(step.error);
          parts.push(`<span class="harness-version-overview-status is-failed" data-step-status="failed" title="${escapeHtml(String(step.error || ''))}">${escapeHtml(t('harnessVersion.stepFailed', { error: errTail }))}</span>`);
        }
      } else if (row.needsInstall) {
        if (canInstallPackages) {
          const installDisabled = jobRunning || busy === 'install';
          parts.push(`<button type="button" class="harness-version-row-install-btn" data-action="install-mistral"${installDisabled ? ' disabled' : ''}>${escapeHtml(busy === 'install' ? t('harnessVersion.installing') : t('harnessVersion.rowInstall'))}</button>`);
        } else {
          parts.push(`<span class="harness-version-overview-status is-missing">${escapeHtml(t('harnessVersion.rowInstall'))}</span>`);
        }
      } else {
        const hint = row.hasUpdates ? t('harnessVersion.rowHasUpdates') : t('harnessVersion.rowUpToDate');
        parts.push(`<span class="harness-version-overview-status${row.hasUpdates ? ' is-behind' : ''}">${escapeHtml(hint)}</span>`);
      }
      parts.push('</li>');
    }
    parts.push('</ul>');
    if (jobSummary?.restartRequired) {
      parts.push('<div class="harness-version-restart-banner">');
      parts.push(`<span class="harness-version-hint">${escapeHtml(t('harnessVersion.updateJobRestartRequired'))}</span>`);
      parts.push(`<button type="button" class="harness-version-check-btn harness-version-restart-btn" data-action="restart-server">${escapeHtml(t('harnessVersion.restartServer'))}</button>`);
      parts.push('</div>');
    }
  } else {
    const step = jobSummary?.stepsByHarness.get(model.harnessId) || null;
    if (step) {
      if (step.status === 'queued') {
        parts.push(`<div class="harness-version-step-banner is-queued" data-step-status="queued">${escapeHtml(t('harnessVersion.singleStepQueued'))}</div>`);
      } else if (step.status === 'running') {
        parts.push(`<div class="harness-version-step-banner is-running" data-step-status="running"><span>${escapeHtml(t('harnessVersion.singleStepRunning'))}</span><span class="harness-version-indeterminate" aria-hidden="true"></span></div>`);
      } else if (step.status === 'done') {
        const versions = formatStepTargetVersions(step);
        parts.push(`<div class="harness-version-step-banner is-done" data-step-status="done">${escapeHtml(t('harnessVersion.singleStepDone', { version: versions }))}</div>`);
      } else if (step.status === 'failed') {
        const errTail = formatStepErrorTail(step.error, 240);
        parts.push(`<div class="harness-version-step-banner is-failed" data-step-status="failed" title="${escapeHtml(String(step.error || ''))}">${escapeHtml(t('harnessVersion.singleStepFailed', { error: errTail }))}</div>`);
      }
    }
    parts.push(`<p class="harness-version-summary">${escapeHtml(harnessSummaryText({ hasUpdates: model.hasUpdates, status: model.status }, t))}</p>`);
    if (model.canUpdate && !model.hasUpdates) {
      parts.push(`<p class="harness-version-info">${escapeHtml(t('harnessVersion.releaseBumpInfo'))}</p>`);
    }
    const dockerNote = dockerEnvironmentNote(null, model.updateEnvironment, t);
    if (dockerNote) {
      parts.push(`<p class="harness-version-docker">${escapeHtml(dockerNote)}</p>`);
    }
    if (model.packages.length > 0) {
      parts.push('<div class="harness-version-table-wrap"><table class="harness-version-packages"><thead><tr>');
      parts.push(`<th>${escapeHtml(t('harnessVersion.colPackage'))}</th>`);
      parts.push(`<th>${escapeHtml(t('harnessVersion.colInstalled'))}</th>`);
      parts.push(`<th>${escapeHtml(t('harnessVersion.colLatest'))}</th>`);
      parts.push(`<th>${escapeHtml(t('harnessVersion.colMode'))}</th>`);
      parts.push(`<th>${escapeHtml(t('harnessVersion.colChannel'))}</th>`);
      parts.push(`<th>${escapeHtml(t('harnessVersion.colNotes'))}</th>`);
      parts.push('</tr></thead><tbody>');
      for (const pkg of model.packages) {
        parts.push('<tr>');
        parts.push(`<td>${escapeHtml(pkg.name || '—')}</td>`);
        parts.push(`<td>${escapeHtml(pkg.installed)}</td>`);
        parts.push(`<td>${escapeHtml(pkg.latest)}</td>`);
        parts.push(`<td>${escapeHtml(pkg.mode || '—')}</td>`);
        parts.push(`<td>${escapeHtml(pkg.channel || '—')}</td>`);
        const hint = packageUpdateHint(pkg, t);
        parts.push(`<td class="harness-version-notes${pkg.updateError ? ' is-error' : ''}">${escapeHtml(hint || '—')}</td>`);
        parts.push('</tr>');
      }
      parts.push('</tbody></table></div>');
    } else {
      parts.push(`<p class="harness-version-empty">${escapeHtml(t('harnessVersion.noPackages'))}</p>`);
    }
    if (step?.status === 'done' && jobSummary?.restartRequired) {
      parts.push('<div class="harness-version-restart-banner">');
      parts.push(`<span class="harness-version-hint">${escapeHtml(t('harnessVersion.updateJobRestartRequired'))}</span>`);
      parts.push(`<button type="button" class="harness-version-check-btn harness-version-restart-btn" data-action="restart-server">${escapeHtml(t('harnessVersion.restartServer'))}</button>`);
      parts.push('</div>');
    }
  }
  const metaParts = [];
  if (model.updateCheckedAt) {
    metaParts.push(t('harnessVersion.updateCheckedAt', {
      time: formatVersionTimestamp(model.updateCheckedAt, model.lang),
    }));
  }
  if (model.updateFromCache) metaParts.push(t('harnessVersion.updateFromCache'));
  if (metaParts.length) {
    parts.push(`<p class="harness-version-meta">${escapeHtml(metaParts.join(' · '))}</p>`);
  }
  parts.push('<div class="harness-version-actions">');
  const mistralSdk = model.kind === 'single' && model.harnessId === 'mistral'
    ? model.packages.find((pkg) => pkg.name === '@mistralai/mistralai')
    : null;
  if (model.kind === 'single' && model.harnessId === 'mistral' && canInstallPackages && (!mistralSdk || mistralSdk.status === 'missing')) {
    const installDisabled = busy === 'install' || jobRunning;
    parts.push(`<button type="button" class="harness-version-check-btn" data-action="install-mistral"${installDisabled ? ' disabled' : ''}>${escapeHtml(busy === 'install' ? t('harnessVersion.installing') : t('harnessVersion.installMistral'))}</button>`);
  }
  parts.push(`<button type="button" class="harness-version-check-btn" data-action="check-updates"${(busy === 'check' || jobRunning) ? ' disabled' : ''}>${escapeHtml(t('harnessVersion.checkForUpdates'))}</button>`);
  if (model.kind === 'single' && canInstallPackages && model.packages.some((pkg) => packageCanBeUpdated(pkg))) {
    const singleStep = jobSummary?.stepsByHarness.get(model.harnessId) || null;
    const isUpdatingThis = busy === 'update' || singleStep?.status === 'running';
    parts.push(`<button type="button" class="harness-version-check-btn harness-version-update-btn" data-action="update-packages"${(busy || jobRunning) ? ' disabled' : ''}>${escapeHtml(isUpdatingThis ? t('harnessVersion.updating') : t('harnessVersion.updatePackages'))}</button>`);
  }
  const refreshDisabled = busy === 'refresh'
    || model.kind === 'overview'
    || (model.kind === 'single' && MODEL_REFRESH_EXCLUDED.includes(model.harnessId));
  parts.push(`<button type="button" class="harness-version-refresh-models-btn" data-action="refresh-models"${refreshDisabled ? ' disabled' : ''}>${escapeHtml(t('harnessVersion.refreshModels'))}</button>`);
  parts.push('</div>');
  if (model.kind === 'single' && MODEL_REFRESH_EXCLUDED.includes(model.harnessId)) {
    parts.push(`<p class="harness-version-hint">${escapeHtml(t('harnessVersion.modelsRefreshUnavailable'))}</p>`);
  }
  if (model.kind === 'single' && model.harnessId === 'codex') {
    parts.push(`<p class="harness-version-hint">${escapeHtml(t('harnessVersion.codexRefreshNetwork'))}</p>`);
  }
  if (options.modelsRefreshNote) {
    parts.push(`<p class="harness-version-hint">${escapeHtml(options.modelsRefreshNote)}</p>`);
  }
  if (options.installNotice) {
    parts.push(`<p class="harness-version-hint">${escapeHtml(options.installNotice)}</p>`);
  }
  if (refreshResult) {
    const source = String(refreshResult.source || '').trim();
    const stale = Boolean(refreshResult.stale);
    const warning = String(refreshResult.warning || '').trim();
    const line = t('harnessVersion.modelsRefreshResult', {
      source: source || '—',
      stale: stale ? t('harnessVersion.modelsStale') : t('harnessVersion.modelsFresh'),
      count: Number(refreshResult.itemCount) || 0,
    });
    parts.push(`<p class="harness-version-refresh-result">${escapeHtml(line)}</p>`);
    if (warning) {
      parts.push(`<p class="harness-version-warning">${escapeHtml(warning)}</p>`);
    }
  }
  if (busy === 'load') {
    parts.push(`<p class="harness-version-loading">${escapeHtml(t('harnessVersion.loading'))}</p>`);
  }
  if (error) {
    parts.push(`<p class="harness-version-error">${escapeHtml(error)}</p>`);
  }
  parts.push('</div>');
  return parts.join('');
}

/**
 * DOM contract for unit tests. The only install action for existing packages is
 * `update-packages`; ad-hoc "Update CLI" / "Update SDK" buttons stay forbidden.
 *
 * @param {string} html
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function verifyHarnessVersionCardDomContract(html) {
  const text = String(html || '');
  /** @type {string[]} */
  const errors = [];
  if (!text.includes('data-action="check-updates"')) errors.push('missing check-updates action');
  if (!text.includes('data-action="refresh-models"')) errors.push('missing refresh-models action');
  if (/data-action="update"/i.test(text) || /Update CLI/i.test(text) || /Update SDK/i.test(text)) {
    errors.push('forbidden update install action');
  }
  if (text.includes('harness-version-check-btn') === false) errors.push('missing check button class');
  if (text.includes('harness-version-refresh-models-btn') === false) errors.push('missing refresh models button class');
  return { ok: errors.length === 0, errors };
}
