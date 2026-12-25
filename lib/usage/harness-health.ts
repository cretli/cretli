import { lockoutAppliesToScope, normalizeProfileScope, telemetryBelongsToProfile } from './profile-scope.js';
import { isLegacyProfileId } from '../integration-profiles/contract.js';
import { filterPlanRowsForProfiles, planProfileFields, planProfileKey } from './plan-profile-scope.js';
/**
 * Per-harness health view: run success/latency, lockout history and the last
 * known plan rate-limit snapshot.
 *
 * Telemetry stays aggregate: no prompt text, report bodies or file paths.
 */

import { readHarnessContextSamples, summarizeHarnessContextSamples } from './harness-context-telemetry.ts';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataPath } from '../runtime-paths.js';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { readUsageEvents } from '../persist/usage-persist.js';
import { resolveUsageHarness, summarizeUsage } from './usage-ledger.ts';
import { getHarnessUsageLimit, listHarnessUsageLimits, readHarnessUsageLimitHistory } from '../harness-usage-limits.js';
import { appendHarnessPlanLimitHistory, readHarnessPlanLimitHistory } from './plan-limit-history.ts';
import { forecastPlanWindows, isWeeklyPlanWindow, PLAN_WINDOW_STALE_MS } from './plan-window-forecast.ts';
import { getCodexAuthMode } from '../codex/codex-auth-mode.ts';
import { hasCodexChatGptAuth } from '../codex/codex-chatgpt-auth.ts';
import { getClaudeAuthMode } from '../claude/claude-auth-mode.ts';
import { buildTelemetryCoverage, summarizeUnclassifiedForHealth } from './unclassified-errors.js';

/** A plan snapshot older than this is flagged `stale` in the health response. */
export const PLAN_LIMIT_STALE_MS = PLAN_WINDOW_STALE_MS;

const PLAN_LIMITS_FILE = 'harness-plan-limits.json';
/** Samples kept per stored window. */
const PLAN_LIMIT_MAX_SAMPLES = 32;
const MAX_LAST_ERRORS = 5;

/**
 * @param {unknown} dataDir
 * @returns {string}
 */
function resolvePlanLimitsFile(dataDir) {
  const override = String(dataDir || '').trim();
  return override ? path.join(override, PLAN_LIMITS_FILE) : resolveDataPath(PLAN_LIMITS_FILE);
}

/**
 * @param {unknown} dataDir
 * @returns {Record<string, any>[]}
 */
function readPlanLimitStore(dataDir) {
  const file = resolvePlanLimitsFile(dataDir);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    // A missing store is normal: nothing recorded yet.
    return [];
  }
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((row) => row && typeof row === 'object') : [];
  } catch (error) {
    // Keep the unreadable bytes next to the store instead of silently letting
    // the next upsert overwrite every snapshot.
    try {
      fs.copyFileSync(file, `${file}.corrupt`);
    } catch { /* best effort */ }
    console.warn(
      '[harness-health] plan-limit store is corrupt; kept a copy at *.corrupt:',
      error?.message || error,
    );
    return [];
  }
}

/**
 * @param {unknown} value
 * @returns {string} ISO timestamp or ''
 */
function normalizeObservedAt(value) {
  if (value == null || value === '') return '';
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    const date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
  }
  const parsed = new Date(String(value).replace(' ', 'T')).getTime();
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : '';
}

/**
 * @param {unknown} value
 * @returns {string} ISO timestamp or ''
 */
function normalizeResetsAt(value) {
  return normalizeObservedAt(value);
}

/**
 * Keeps the first sample of every clock hour plus the newest one. Frequent
 * readings would otherwise fill the sample cap within a few hours, which is
 * less history than a weekly forecast needs.
 *
 * @param {Record<string, any>[]} samples ascending by `observedAt`
 * @returns {Record<string, any>[]}
 */
function thinToHourly(samples) {
  const hourOf = (row) => Math.floor(Date.parse(row.observedAt) / 3_600_000);
  return samples.filter((row, index) => index === 0 || index === samples.length - 1
    || hourOf(row) !== hourOf(samples[index - 1]));
}

/**
 * Upserts the last known plan-limit snapshot, keyed by harness + window type.
 * Missing numbers stay missing: the caller must not invent a percentage.
 *
 * The same accepted reading is also appended to the shared plan-limit history
 * (`data/usage/plan-limits.jsonl`), one row per sampling.
 *
 * @param {{ harness?: string, status?: string, utilization?: number | string, resetsAt?: string, rateLimitType?: string, observedAt?: string, model?: string, authMode?: string, source?: string, dataDir?: string }} [input]
 * @returns {Record<string, any>|null} the stored snapshot, or null when there is nothing to store
 */
export function noteHarnessPlanLimit(input: Partial<{ harness?: string, status?: string, utilization?: number | string, resetsAt?: string, rateLimitType?: string, observedAt?: string, model?: string, authMode?: string, source?: string, dataDir?: string, credentialProfileId?: string, credentialProfileGeneration?: number, authMethod?: string, accountId?: string }> = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  if (!harness) return null;
  const status = String(input.status || '').trim();
  const rateLimitType = String(input.rateLimitType || '').trim();
  const utilizationValue = input.utilization == null || input.utilization === '' ? NaN : Number(input.utilization);
  const utilization = Number.isFinite(utilizationValue) ? utilizationValue : undefined;
  const resetsAt = normalizeResetsAt(input.resetsAt);
  const observedAt = normalizeObservedAt(input.observedAt) || new Date().toISOString();
  if (!status && !rateLimitType && utilization === undefined && !resetsAt) return null;
  const authMode = String(input.authMode || '').trim().toLowerCase();
  const source = String(input.source || '').trim();
  // A Claude API-key/provider session has no plan window: never store it as one.
  if (harness === 'claude' && authMode && authMode !== 'subscription') return null;
  // History records every accepted sampling, including an out-of-order reading
  // the last-snapshot upsert below may discard.
  appendHarnessPlanLimitHistory({
    ...planProfileFields(input),
    harness,
    status,
    rateLimitType,
    utilization,
    resetsAt,
    observedAt,
    model: input.model,
    authMode,
    source,
    dataDir: input.dataDir,
  });
  const snapshot: Record<string, any> = {
    ...planProfileFields(input),
    harness,
    ...(status ? { status } : {}),
    ...(utilization === undefined ? {} : { utilization }),
    ...(resetsAt ? { resetsAt } : {}),
    ...(rateLimitType ? { rateLimitType } : {}),
    ...(authMode ? { authMode } : {}),
    ...(source ? { source } : {}),
    observedAt,
  };
  const keyFor = (row) => `${String(row.harness || '').toLowerCase()}:${String(row.rateLimitType || '*')}:${planProfileKey(row)}`;
  const snapshotKey = keyFor(snapshot);
  const store = readPlanLimitStore(input.dataDir);
  const found = store.find((row) => keyFor(row) === snapshotKey);
  // A row recorded under another auth scope belongs to a different account
  // context: it is neither compared with nor merged into this reading.
  const previous = found && String(found.authMode || '') === authMode ? found : undefined;
  // Stale delivery: an older observation, or a reading for an earlier reset
  // window than the stored one, never replaces the newer snapshot.
  if (previous && Date.parse(previous.observedAt) > Date.parse(observedAt)) return previous;
  // Claude reports whole seconds, but older snapshots can contain fractional
  // seconds. Compare both sides at provider precision, including legacy rows.
  const resetKey = (iso: string) => harness === 'claude' ? Math.floor(Date.parse(iso) / 1000) : Date.parse(iso);
  const sameWindow = resetsAt && previous?.resetsAt && resetKey(resetsAt) === resetKey(previous.resetsAt);
  // A direct usage read is the login's current state, so a later reset stored
  // before it came from another login and must not block the reading.
  const directRead = source === 'claude-sdk-usage';
  if (!directRead && previous && resetsAt && previous.resetsAt && resetKey(resetsAt) < resetKey(previous.resetsAt)) return previous;
  // Samples belong to one reset window. Decreases/reset changes start a new
  // baseline; never turn token-ledger totals into a provider percentage.
  // A reading without a percentage keeps the last known value of the same
  // window with its own age; it never turns into 0% and never refreshes it.
  // An absent reset on either side is not window-boundary evidence, so an
  // unknown window carries forward too; only a declared new window starts over.
  const carriesUtilization = utilization === undefined && previous
    && Number.isFinite(Number(previous.utilization)) && previous.utilization != null
    && (sameWindow
      || (!resetsAt && (!previous.resetsAt || Date.parse(previous.resetsAt) > Date.parse(observedAt))));
  if (carriesUtilization) {
    snapshot.utilization = previous.utilization;
    snapshot.utilizationObservedAt = previous.utilizationObservedAt || previous.observedAt;
    snapshot.samples = Array.isArray(previous.samples) ? previous.samples : [];
  } else {
    const samples = sameWindow && utilization !== undefined && utilization >= previous?.utilization
      ? (Array.isArray(previous.samples) ? previous.samples : [previous]) : [];
    const series = [...samples.filter((row) => Date.parse(row.observedAt) < Date.parse(observedAt)),
      ...(utilization === undefined ? [] : [{ utilization, observedAt }])];
    snapshot.samples = (isWeeklyPlanWindow(rateLimitType) ? thinToHourly(series) : series)
      .slice(-PLAN_LIMIT_MAX_SAMPLES).map(({ utilization, observedAt }) => ({ utilization, observedAt }));
  }
  const next = store.filter(
    (row) => keyFor(row) !== snapshotKey
  );
  next.push(snapshot);
  try {
    writeJsonAtomic(resolvePlanLimitsFile(input.dataDir), next);
  } catch (error) {
    console.warn('[harness-health] plan-limit persist failed:', error?.message || error);
  }
  return snapshot;
}

/**
 * Rebuilds the reading series of one stored snapshot and delegates the percent,
 * forecast and confidence computation to the pure `forecastPlanWindows`. The
 * stored row is always the authoritative latest reading, so an older sample at
 * the same timestamp can never override it.
 *
 * @param {{ row: Record<string, any>, samples: unknown, now: number, tokenSamples: Record<string, any>[] }} input
 * @returns {Record<string, any>}
 */
function forecastWindowForRow(input) {
  const { row, samples, now, tokenSamples } = input;
  const base = {
    harness: row.harness,
    rateLimitType: row.rateLimitType,
    resetsAt: row.resetsAt,
  };
  const readings = [];
  // A carried-forward percentage keeps the age of its own observation.
  const readingAt = row.utilizationObservedAt || row.observedAt;
  const rowObservedMs = Date.parse(readingAt);
  for (const sample of Array.isArray(samples) ? samples : []) {
    if (!sample || typeof sample !== 'object') continue;
    const sampleMs = Date.parse(sample.observedAt);
    if (!Number.isFinite(sampleMs)) continue;
    // A sample newer than the snapshot is not part of its measured history.
    if (Number.isFinite(rowObservedMs) && sampleMs > rowObservedMs) continue;
    readings.push({ ...base, utilization: sample.utilization, observedAt: sample.observedAt });
  }
  readings.push({ ...base, utilization: row.utilization, observedAt: readingAt });
  const windows = forecastPlanWindows({ readings, tokenSamples, now });
  if (windows[0]) return windows[0];
  // No reading carried a parsable timestamp: keep the legacy classification
  // (stale, no percent, no forecast) instead of dropping the row.
  const resetMs = Date.parse(row.resetsAt);
  const expired = Number.isFinite(resetMs) && resetMs <= now;
  const knownUsage = row.utilization != null && row.utilization !== ''
    && Number.isFinite(Number(row.utilization));
  return {
    stale: true,
    expired,
    remainingPercent: !expired && knownUsage ? Math.max(0, 100 - Number(row.utilization)) : null,
    resetInMs: Number.isFinite(resetMs) ? Math.max(0, resetMs - now) : null,
    forecast: null,
    confidence: 'none',
    tokensInWindow: null,
  };
}

/**
 * @param {string} harness
 * @param {{ dataDir?: string, now?: number, tokenSamples?: Record<string, any>[] }} [options]
 * @returns {Record<string, any>[]}
 */
export function readHarnessPlanLimits(harness, options: Partial<{ dataDir?: string, now?: number, tokenSamples?: Record<string, any>[], authMode?: string, profiles?: Record<string, any> }> = {}) {
  const wanted = String(harness || '').trim().toLowerCase();
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const tokenSamples = Array.isArray(options.tokenSamples) ? options.tokenSamples : [];
  const currentAuthMode = String(options.authMode ?? (options.profiles && !String(options.profiles.claude?.credentialProfileId || options.profiles.claude?.id || '').startsWith('legacy:') ? (options.profiles.claude ? 'subscription' : '') : getClaudeAuthMode())).trim().toLowerCase();
  const subscription = currentAuthMode === 'subscription';
  return filterPlanRowsForProfiles(readPlanLimitStore(options.dataDir), options.profiles)
    .filter((row) => row.harness !== 'codex' || (options.profiles?.codex && !String(options.profiles.codex.credentialProfileId || options.profiles.codex.id || '').startsWith('legacy:')) || (getCodexAuthMode() === 'chatgpt' && hasCodexChatGptAuth()))
    .filter((row) => !wanted || String(row.harness || '').toLowerCase() === wanted)
    // Claude plan limits are a subscription concept: API-key/provider mode
    // shows none.
    .filter((row) => String(row.harness || '').toLowerCase() !== 'claude' || subscription)
    .map((row) => {
      const window = forecastWindowForRow({ row, samples: row.samples, now, tokenSamples });
      const { samples: _samples, ...snapshot } = row;
      const result = { ...snapshot, stale: window.stale, expired: window.expired,
        remainingPercent: window.remainingPercent, resetInMs: window.resetInMs,
        forecast: window.forecast, confidence: window.confidence,
        tokensInWindow: window.tokensInWindow };
      // A Claude row without a matching scope (legacy row or another auth
      // context) is not current: keep it visible as stale, drop the percent.
      if (String(row.harness || '').toLowerCase() === 'claude' && row.authMode !== currentAuthMode) {
        delete result.utilization;
        return { ...result, stale: true, scopeMismatch: true, remainingPercent: null,
          forecast: null, confidence: 'none' };
      }
      return result;
    })
    .sort((a, b) => String(b.observedAt || '').localeCompare(String(a.observedAt || '')));
}

/**
 * @param {unknown} value
 * @returns {string} YYYY-MM-DD or ''
 */
function normalizeDay(value) {
  const day = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return '';
  const date = new Date(`${day}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day ? '' : day;
}

/**
 * @param {string} from
 * @param {string} to
 * @returns {string[]}
 */
function enumerateDays(from, to) {
  const days = [];
  if (from > to) return days;
  const cursor = new Date(`${from}T00:00:00.000Z`);
  const last = new Date(`${to}T00:00:00.000Z`);
  while (cursor <= last) {
    days.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

/**
 * @param {Record<string, any>} event
 * @param {string} day
 * @returns {boolean}
 */
function isRunOnDay(event, day) {
  return String(event?.at || '').slice(0, 10) === day;
}

/** Input of {@link buildHarnessHealth}. */
export type HarnessHealthInput = {
  harness?: string;
  from?: string;
  to?: string;
  dataDir?: string;
  now?: number;
  events?: Record<string, any>[];
  contextSamples?: Record<string, any>[];
  profiles?: Record<string, any>;
};

/**
 * Builds the aggregate health payload for one harness.
 *
 * `events` optionally injects already range-filtered usage events so a caller
 * that builds health for every catalog harness reads the ledger only once.
 *
 * @param {{ harness?: string, from?: string, to?: string, dataDir?: string, now?: number, events?: Record<string, any>[], contextSamples?: Record<string, any>[] }} [input]
 * @returns {Record<string, any>|null}
 */
export function buildHarnessHealth(input: HarnessHealthInput = {}) {
  const harness = String(input.harness || '').trim().toLowerCase();
  if (!harness) return null;
  const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now();
  const to = normalizeDay(input.to) || new Date(now).toISOString().slice(0, 10);
  const from = normalizeDay(input.from) || to;

  const sourceEvents = Array.isArray(input.events)
    ? input.events
    : readUsageEvents({
      from,
      to: `${to}T23:59:59.999Z`,
      dataDir: input.dataDir,
    });
  // An explicitly pinned profile narrows every run metric to its own telemetry.
  const profile = input.profiles?.[harness];
  const profileId = normalizeProfileScope(profile)?.credentialProfileId || '';
  const events = sourceEvents.filter((event) => resolveUsageHarness(event) === harness
    && telemetryBelongsToProfile(event, profile));
  const summary = summarizeUsage(events);
  const runEvents = events.filter((event) => event?.eventType === 'run');
  const errorEvents = runEvents.filter((event) => (
    ['error', 'limit'].includes(String(event.outcome || '').trim().toLowerCase())
  ));

  const limitRows = readHarnessUsageLimitHistory({
    from,
    to,
    harness,
    dataDir: input.dataDir,
    limit: 5000,
  }).filter(row => lockoutAppliesToScope(row, input.profiles?.[harness]));
  /** @type {Record<string, number>} */
  const byDay = {};
  let lastAt = null;
  for (const row of limitRows) {
    const day = String(row.ts || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    byDay[day] = (byDay[day] || 0) + 1;
    if (!lastAt || String(row.ts) > lastAt) lastAt = String(row.ts);
  }

  const planHistory = readHarnessPlanLimitHistory({
    from,
    to,
    harness,
    dataDir: input.dataDir,
    limit: 5000,
  });
  const planLimitRows = input.profiles ? filterPlanRowsForProfiles(planHistory, input.profiles) : planHistory;
  let planLimitLastAt = null;
  for (const row of planLimitRows) {
    const at = String(row.observedAt || '');
    if (at && (!planLimitLastAt || at > planLimitLastAt)) planLimitLastAt = at;
  }

  const daily = enumerateDays(from, to).map((day) => {
    const dayRuns = runEvents.filter((event) => isRunOnDay(event, day));
    return {
      day,
      runs: dayRuns.length,
      errors: dayRuns.filter((event) => String(event.outcome || '').trim().toLowerCase() === 'error').length,
    };
  });

  return {
    harness,
    tokenUsage: {
      inputTokens: summary.tokens.textInput + summary.tokens.cachedInput + summary.tokens.cacheWrite,
      outputTokens: summary.tokens.textOutput + summary.tokens.reasoning,
      reasoningTokens: summary.tokens.reasoning,
      cacheReadTokens: summary.tokens.cachedInput,
      cacheWriteTokens: summary.tokens.cacheWrite,
      cacheHitPercent: (summary.tokens.textInput + summary.tokens.cachedInput + summary.tokens.cacheWrite) > 0
        ? summary.tokens.cachedInput / (summary.tokens.textInput + summary.tokens.cachedInput + summary.tokens.cacheWrite) * 100 : null,
    },
    contextUsage: summarizeHarnessContextSamples((Array.isArray(input.contextSamples)
      ? input.contextSamples.filter((row) => row.harness === harness)
      : readHarnessContextSamples({ harness, from, to, dataDir: input.dataDir }))
      .filter((row) => telemetryBelongsToProfile(row, profile))),
    // A single locked quota pool does not block the harness, but stays visible and unlockable here.
    activeLimit: getHarnessUsageLimit({ harness, dataDir: input.dataDir, credentialProfile: input.profiles?.[harness] })
      || listHarnessUsageLimits(input.dataDir, Date.now(), input.profiles)
        .find((row) => row.harness === harness && row.quotaPool) || null,
    planLimits: readHarnessPlanLimits(harness, { dataDir: input.dataDir, now, profiles: input.profiles }),
    planLimitHistory: { count: planLimitRows.length, lastAt: planLimitLastAt },
    limitHistory: { count: limitRows.length, lastAt, byDay },
    runs: summary.runs,
    okRuns: summary.okRuns,
    errorRuns: summary.errorRuns,
    limitHits: summary.limitHits,
    successRate: summary.successRate,
    p50LatencyMs: summary.p50LatencyMs,
    p95LatencyMs: summary.p95LatencyMs,
    lastErrors: errorEvents
      .slice()
      .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
      .slice(0, MAX_LAST_ERRORS)
      .map((event) => ({
        ts: event.at,
        errorCode: event.errorCode || null,
        model: event.model || '',
        ...((harness === 'codex' || harness === 'claude') && event.harnessRunPressure && typeof event.harnessRunPressure === 'object'
          ? { runPressure: event.harnessRunPressure }
          : {}),
      })),
    // Redacted, un-acknowledged signatures; "tool not found" is a separate compatibility
    // list that is display-only and never read by model-block logic.
    // Signatures are stored per harness without a profile, so a managed view cannot show them.
    unclassifiedErrors: profileId && !isLegacyProfileId(profileId)
      ? { items: [], compat: [] }
      : summarizeUnclassifiedForHealth(harness, input.dataDir),
    telemetryCoverage: buildTelemetryCoverage(runEvents),
    daily,
  };
}
