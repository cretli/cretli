import { computePace, paceState } from './planPace.js';
import { formatPlanDuration } from './planLimitsView.js';

/**
 * Weekly plan usage of one login, reduced to small meters for harness/model pickers.
 * Pure: takes the stored `planLimits` rows of that login, no DOM and no network.
 */

/** Antigravity splits its weekly quota into model pools; each pool gets its own meter. */
const POOL_LABELS = Object.freeze({ gemini: 'Gemini', claude_gpt: 'Claude/GPT' });

/** @typedef {{ state: string, elapsed: number, text: string }} UsageMeterPace */
/** @typedef {{ percent: number, tone: 'ok' | 'warn' | 'danger', label: string, title: string, pace: UsageMeterPace | null }} UsageMeter */

/** @param {number} percent */
function meterTone(percent) {
  if (percent >= 90) return 'danger';
  return percent >= 70 ? 'warn' : 'ok';
}

/**
 * Signed distance from an even burn rate: "+12" is over pace, "−12" is budget to spare.
 *
 * @returns {{ pace: UsageMeterPace, title: string } | null}
 */
function meterPace(row, reset, now, t) {
  // An old reading against the current time would look like spare budget.
  if (row.stale === true) return null;
  const pace = computePace({ type: row.rateLimitType, resetMs: reset, now, used: row.utilization });
  if (!pace) return null;
  const state = paceState(pace);
  const points = Math.round(Math.abs(pace.slack));
  const delta = state === 'even' ? '±0' : `${state === 'behind' ? '+' : '−'}${points}`;
  return {
    pace: { state, elapsed: pace.elapsed, text: t('chat.weeklyUsagePace', { delta }) },
    title: t(`chat.contextPlanPace_${state}`, { points }),
  };
}

/**
 * Model-specific weekly windows (Opus only, a Codex side bucket) are skipped: they do not describe
 * the whole harness. A window without a percentage, or past its reset, yields no meter instead of a guess.
 *
 * @param {any[] | null | undefined} planLimits rows ordered newest first
 * @param {string} harness
 * @param {(key: string, vars?: object) => string} t
 * @param {number} [now]
 * @returns {UsageMeter[]}
 */
export function weeklyUsageMeters(planLimits, harness, t, now = Date.now()) {
  const meters = new Map();
  for (const row of Array.isArray(planLimits) ? planLimits : []) {
    if (row?.harness !== harness || row.expired === true || row.scopeMismatch === true) continue;
    const type = String(row.rateLimitType || '');
    const pool = type.endsWith(':seven_day') ? type.slice(0, -':seven_day'.length) : '';
    if (type !== 'seven_day' && !Object.hasOwn(POOL_LABELS, pool)) continue;
    if (meters.has(pool) || typeof row.utilization !== 'number' || !Number.isFinite(row.utilization)) continue;
    const reset = row.resetsAt ? Date.parse(row.resetsAt) : Number.NaN;
    if (reset <= now) continue;
    const percent = Math.round(Math.min(100, Math.max(0, row.utilization)));
    const label = POOL_LABELS[pool] || '';
    const remaining = Number.isFinite(reset) ? formatPlanDuration(reset - now, t) : '';
    const pace = meterPace(row, reset, now, t);
    meters.set(pool, {
      percent, label, tone: meterTone(percent), pace: pace?.pace ?? null,
      title: [label, t('chat.weeklyUsage', { percent }), pace?.title, remaining && t('chat.weeklyUsageReset', { time: remaining })]
        .filter(Boolean).join(' · '),
    });
  }
  return [...meters.values()];
}
