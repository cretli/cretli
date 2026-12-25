/**
 * Antigravity plan tier, quota windows and active quota-lockout view.
 *
 * Antigravity ACP does not expose live 5-hour or weekly quota percentages: it
 * reports the account tier (`_meta.antigravity.tier`) on session start and a
 * reset countdown only when a turn is refused. The CLI slash command
 * `agy -p /usage` prints the remaining share of every quota window without a
 * model turn, so that is read (bounded, cached) and stored as plan-limit
 * readings like the Codex app-server quotas.
 */

import { execFile } from 'node:child_process';
import { listHarnessUsageLimits } from '../../lib/harness-usage-limits.js';
import { noteHarnessPlanLimit, readHarnessPlanLimits } from '../../lib/usage/harness-health.ts';
import { isAntigravityCliFound, resolveAntigravityCli } from './antigravity-config.js';

export const ANTIGRAVITY_USAGE_SOURCE = 'antigravity-cli-usage';
const USAGE_CACHE_MS = 60_000;
const USAGE_TIMEOUT_MS = 30_000;

/**
 * Parse `agy -p /usage` output: one tab-separated row per window,
 * `<pool>\t<window label>\t<remaining>%\t<reset ISO>`. Unknown rows are skipped.
 *
 * @param {string} stdout
 * @returns {Array<{ pool: string, rateLimitType: string, remainingPercent: number, utilization: number, resetsAt?: string }>}
 */
export function parseAntigravityUsage(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const cols = line.split('\t').map((col) => col.trim());
    if (cols.length < 3) continue;
    const [poolLabel, windowLabel, percentText, resetText = ''] = cols;
    const match = /^(\d{1,3}(?:\.\d+)?)%$/.exec(percentText);
    if (!match || !poolLabel) continue;
    const remaining = Number(match[1]);
    if (!(remaining >= 0 && remaining <= 100)) continue;
    const window = /week/i.test(windowLabel) ? 'seven_day' : /five|5[- ]?hour/i.test(windowLabel) ? 'five_hour' : '';
    if (!window) continue;
    // Pool labels ("Gemini Models", "Claude and GPT models") become stable ids.
    const pool = poolLabel.toLowerCase().replace(/\bmodels?\b/g, '').replace(/\band\b/g, ' ')
      .replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'models';
    const resetMs = Date.parse(resetText);
    rows.push({
      pool,
      rateLimitType: `${pool}:${window}`,
      remainingPercent: remaining,
      utilization: Math.round((100 - remaining) * 100) / 100,
      ...(Number.isFinite(resetMs) ? { resetsAt: new Date(resetMs).toISOString() } : {}),
    });
  }
  return rows;
}

/**
 * @param {string} bin
 * @returns {Promise<string>}
 */
function runUsageCommand(bin) {
  return new Promise((resolve, reject) => {
    execFile(bin, ['-p', '/usage', '--print-timeout', '25s'], {
      timeout: USAGE_TIMEOUT_MS, maxBuffer: 256 * 1024, windowsHide: true,
    }, (error, stdout) => (error ? reject(new Error('Antigravity usage read failed.')) : resolve(String(stdout || ''))));
  });
}

/** @type {{ at: number, value: any } | null} */
let usageCache = null;
/** @type {Promise<any> | null} */
let usagePending = null;

/**
 * Read the quota windows through the CLI and store them as plan-limit readings.
 * Coalesces concurrent callers and caches the result for a minute.
 *
 * @param {{ dataDir?: string, run?: (bin: string) => Promise<string>, now?: number, force?: boolean }} [options]
 */
export async function refreshAntigravityPlanLimits({ dataDir, run = runUsageCommand, now = Date.now(), force = false } = {}) {
  if (!force && usageCache && now - usageCache.at < USAGE_CACHE_MS) return usageCache.value;
  if (usagePending) return usagePending;
  usagePending = (async () => {
    let value;
    try {
      if (!isAntigravityCliFound()) {
        value = { available: false, reason: 'missing-cli' };
      } else {
        const rows = parseAntigravityUsage(await run(resolveAntigravityCli()));
        const observedAt = new Date().toISOString();
        for (const row of rows) {
          noteHarnessPlanLimit({
            harness: 'antigravity', authMode: 'subscription', source: ANTIGRAVITY_USAGE_SOURCE,
            rateLimitType: row.rateLimitType, utilization: row.utilization, resetsAt: row.resetsAt, observedAt, dataDir,
          });
        }
        value = rows.length ? { available: true, observedAt, windows: rows } : { available: false, reason: 'no-usage-rows' };
      }
    } catch (error) {
      value = { available: false, reason: 'read-failed', error: /** @type {Error} */ (error).message };
    }
    usageCache = { at: Date.now(), value };
    return value;
  })();
  try { return await usagePending; } finally { usagePending = null; }
}

/** Test-only reset for the usage read cache. */
export function resetAntigravityUsageCacheForTests() {
  usageCache = null;
  usagePending = null;
}

/** @type {{ id: string | null, name: string | null, observedAt: string } | null} */
let lastObservedTier = null;

/**
 * Extract safe, non-secret tier metadata (`id`, `name`) from an ACP session
 * response (`_meta.antigravity.tier`).
 *
 * @param {unknown} raw
 * @returns {{ id: string | null, name: string | null } | null}
 */
export function readAntigravityTier(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const tier = /** @type {Record<string, unknown>} */ (raw);
  const name = typeof tier.name === 'string' ? tier.name.trim().slice(0, 120) : '';
  const id = typeof tier.id === 'string' ? tier.id.trim().slice(0, 120) : '';
  if (!name && !id) return null;
  return { id: id || null, name: name || null };
}

/**
 * Remember the last tier advertised by an Antigravity ACP session.
 *
 * @param {unknown} raw
 * @param {string} [observedAt]
 */
export function noteAntigravityTier(raw, observedAt = new Date().toISOString()) {
  const tier = readAntigravityTier(raw);
  if (!tier) return null;
  lastObservedTier = { ...tier, observedAt };
  return lastObservedTier;
}

/** Test-only reset for the in-memory tier cache. */
export function resetAntigravityTierForTests() {
  lastObservedTier = null;
}

/**
 * Build the plan-limits payload for Antigravity in the shared modal shape.
 *
 * @param {{ dataDir?: string, now?: number, cliFound?: boolean }} [options]
 */
export function getAntigravityPlanLimits({ dataDir, now = Date.now(), cliFound = isAntigravityCliFound() } = {}) {
  if (!cliFound) {
    return { available: false, reason: 'missing-cli' };
  }
  const observedAt = new Date(now).toISOString();
  const lockouts = listHarnessUsageLimits(dataDir)
    .filter((row) => String(row?.harness || '').trim().toLowerCase() === 'antigravity');
  const windows = lockouts.map((row) => {
    const model = String(row.model || '').trim();
    const pool = String(row.quotaPool || '').trim();
    const limitType = String(row.rateLimitType || '').trim() || 'quota';
    const rateLimitType = pool ? `${pool}:${limitType}` : limitType;
    const resetMs = Date.parse(String(row.resetAt || ''));
    return {
      harness: 'antigravity',
      source: 'error-text',
      observedAt: row.notedAt || observedAt,
      rateLimitType: model && model !== '*' ? `${model}:${rateLimitType}` : rateLimitType,
      status: 'rejected',
      utilization: 100,
      ...(Number.isFinite(resetMs) ? { resetsAt: new Date(resetMs).toISOString() } : {}),
    };
  });
  // Quota windows read from `agy /usage` (stored readings; refreshAntigravityPlanLimits updates them).
  const usageWindows = readHarnessPlanLimits('antigravity', { dataDir })
    .filter((row) => row?.source === ANTIGRAVITY_USAGE_SOURCE && !row.expired)
    .map((row) => ({
      harness: 'antigravity',
      source: ANTIGRAVITY_USAGE_SOURCE,
      observedAt: row.observedAt,
      rateLimitType: row.rateLimitType,
      ...(typeof row.utilization === 'number' ? { utilization: row.utilization } : {}),
      ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
    }));
  return {
    available: true,
    observedAt: lastObservedTier?.observedAt || observedAt,
    planType: lastObservedTier?.name || null,
    tierId: lastObservedTier?.id || null,
    quotaViaCliOnly: usageWindows.length === 0,
    windows: [...usageWindows, ...windows],
  };
}
