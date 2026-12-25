import { requireCredentialProfile } from './integration-profiles/contract.js';
import { PLAN_WINDOW_HARD_FREE_PERCENT_DEFAULT, selectPlanWindows } from './model-pick-plan-window.js';
import { findActiveLockoutRow } from './model-pick-gate-primitives.js';
import { isAccountWeeklyWindow, projectPlanUnused } from './usage/plan-unused.ts';

/** Weekly quota that resets this soon with this much left is used before any other. */
export const EXPIRING_QUOTA_WINDOW_MS = 48 * 60 * 60 * 1000;
export const EXPIRING_QUOTA_MIN_UNUSED_PERCENT = 20;

/** Reset time (ms) of weekly quota about to go unused, or null. */
function expiringQuotaReset(windows, now) {
  const resets = windows
    .filter(({ row }) => isAccountWeeklyWindow(row.rateLimitType))
    .map(({ row }) => projectPlanUnused(row, now))
    .filter(quota => quota && quota.resetMs - now <= EXPIRING_QUOTA_WINDOW_MS
      && quota.unusedPercent >= EXPIRING_QUOTA_MIN_UNUSED_PERCENT)
    .map(quota => quota.resetMs);
  return resets.length ? Math.min(...resets) : null;
}

// Only compare equivalent, fresh windows. A missing weekly reading must not
// make a profile look unlimited. Preserve the chat's pin on a tie.
// Quota about to expire goes first, unless that account is locked or any of its
// windows (the five-hour one included) is at the hard free-quota threshold.
export function chooseDelegationProfile({ registry, pinned, model, now, readLimits, readLockouts,
  hardFreePercent = PLAN_WINDOW_HARD_FREE_PERCENT_DEFAULT }) {
  const harness = pinned.harness;
  const scores = [];
  for (const candidate of registry.profiles) {
    if (candidate.harness !== harness) continue;
    let profile;
    try {
      profile = requireCredentialProfile(registry, candidate.id, harness);
    } catch { continue; }
    const scope = {
      credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration,
      accountId: profile.billingAccountId || '', authMethod: profile.authMethod,
    };
    const profiles = { [harness]: scope };
    const windows = selectPlanWindows(readLimits(profiles), harness, model, scope)
      .filter(({ type }) => type === 'five_hour' || type.startsWith('seven_day'));
    const valid = windows.length && windows.every(({ row }) =>
      !row.stale && !row.expired && !row.scopeMismatch && Date.parse(row.resetsAt) > now &&
      typeof row.utilization === 'number' && Number.isFinite(row.utilization) && row.utilization >= 0);
    if (!valid) continue;
    scores.push({
      id: profile.id,
      keys: [...new Set(windows.map(w => w.limitId + ':' + w.type))].sort().join('|'),
      free: 100 - Math.max(...windows.map(w => Number(w.row.utilization))),
      expiringAt: expiringQuotaReset(windows, now),
      locked: !!findActiveLockoutRow(readLockouts(profiles), harness, model, now),
    });
  }
  const base = scores.find(s => s.id === pinned.id);
  if (!base) return pinned.id;
  const expiring = scores.filter(s => s.expiringAt !== null && s.keys === base.keys && !s.locked && s.free > hardFreePercent);
  if (expiring.length) {
    return expiring.reduce((first, s) => {
      if (s.expiringAt !== first.expiringAt) return s.expiringAt < first.expiringAt ? s : first;
      if (first.id === pinned.id) return first;
      return s.id === pinned.id || s.free > first.free ? s : first;
    }).id;
  }
  let best = base;
  for (const score of scores) {
    if (score.keys !== base.keys || score.locked || score.free <= 0) continue;
    if (best.locked || score.free > best.free) best = score;
  }
  return best.id;
}
