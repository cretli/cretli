/**
 * Order of the accounts of one harness by plan usage, so that several subscriptions run down
 * evenly. Pure: no DOM and no network.
 */
import { resolveNewChatUsageLimit } from '../chat/newChatUsageLimit.js';
import { weeklyUsageMeters } from '../usage/weeklyUsage.js';

/** A session window this full would stop a new chat soon, whatever the weekly usage is. */
const SESSION_NEARLY_FULL = 90;

/**
 * @param {{ planLimits: any[], lockouts: any[] }} usage stored readings of one account
 * @param {string} harness
 * @param {number} now
 * @returns {{ blocked: boolean, percent: number | null }} `percent` is null without a current weekly reading
 */
function accountLoad({ planLimits, lockouts }, harness, now) {
  const weekly = weeklyUsageMeters(planLimits, harness, (key) => key, now).map((meter) => meter.percent);
  const percent = weekly.length ? Math.max(...weekly) : null;
  // Rows are ordered newest first, so only the first session reading counts.
  const session = planLimits.find((row) => row.rateLimitType === 'five_hour' && row.expired !== true && row.scopeMismatch !== true);
  const sessionFull = Number(session?.utilization) >= SESSION_NEARLY_FULL && Date.parse(session.resetsAt) > now;
  return { percent, blocked: sessionFull || (percent ?? 0) >= 100 || !!resolveNewChatUsageLimit(lockouts, harness, '') };
}

/**
 * Least used account first, then accounts without a reading, then exhausted ones. Ties keep the
 * given order. When the first (default) account has no reading there is nothing to compare it
 * with, so the order stays as it is.
 *
 * @template {{ id: string }} T
 * @param {T[]} profiles usable accounts, the default one first
 * @param {string} harness
 * @param {(id: string) => { planLimits: any[], lockouts: any[] }} usageOf
 * @param {number} [now]
 * @returns {{ profiles: T[], known: boolean, key: string }} `key` changes when an account becomes exhausted or recovers
 */
export function orderAccountsByUsage(profiles, harness, usageOf, now = Date.now()) {
  const rows = profiles.map((profile) => ({ profile, ...accountLoad(usageOf(profile.id), harness, now) }));
  const key = rows.map((row) => `${row.profile.id}:${row.blocked}`).join('|');
  const known = rows.length > 1 && (rows[0].blocked || rows[0].percent !== null);
  if (!known) return { profiles, known, key };
  const rank = (row) => (row.blocked ? 2 : row.percent === null ? 1 : 0);
  rows.sort((a, b) => rank(a) - rank(b) || (rank(a) === 0 ? a.percent - b.percent : 0));
  return { profiles: rows.map((row) => row.profile), known, key };
}
