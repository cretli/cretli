/**
 * Periodic usage telemetry maintenance.
 *
 * Runs at server startup and then on fixed intervals:
 *   1. journal retention (`pruneUsageJournal` + ledger key pruning),
 *   2. optional usage alerts (plan window / unused weekly limit / lockout / budget),
 *   3. optional credit-balance forecast alerts,
 *   4. reminders of offers with a deadline and their optional local feed,
 *   5. "API credit expires unused" alerts for grants with an expiry date.
 *
 * Alerts are polled more often than retention so a plan window crossing or a
 * fresh lockout is surfaced promptly, while the alert state file still makes
 * each crossing notify at most once per period. Both steps are best effort: a
 * failure is logged and never breaks the server.
 */

import { getUsageSettings, normalizeUsageSettings } from './usage-settings.ts';
import { runUsageRetention } from './usage-retention.ts';
import { dispatchUsageAlerts } from './usage-alerts.ts';
import { refreshStalePlanAccounts, trackPlanUnusedWindows } from './plan-unused.ts';
import { pollOffersFeed, dispatchOfferReminders } from './limit-offers.ts';
import { dispatchBalanceForecastAlerts } from '../credit-ledger/balance-forecast.ts';
import { dispatchGrantExpiryAlerts } from '../credit-ledger/grant-expiry-alerts.ts';
import { dispatchIncludedCreditReminders } from '../credit-ledger/included-credit-reminders.ts';
import { dispatchPaymentReminders } from '../credit-ledger/subscription-payment-reminders.ts';
import { PROVIDER_COST_REFRESH_MS, dispatchAdminKeyExpiryAlerts, getCostLinks, refreshProviderCosts } from '../credit-ledger/provider-costs.ts';
import { readBillingSummary } from '../credit-ledger/billing-summary.ts';

/** Journal/key retention changes slowly; six hours is plenty. */
export const USAGE_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** Alert polling cadence; the per-period throttle prevents spam. */
export const USAGE_ALERT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * @param {{ dataDir?: unknown, settings?: unknown }} [input]
 * @returns {Record<string, any>|null}
 */
export function runUsageRetentionMaintenance(input: Partial<{ dataDir?: unknown, settings?: unknown }> = {}) {
  const settings = input.settings ? normalizeUsageSettings(input.settings) : getUsageSettings();
  try {
    return runUsageRetention({ dataDir: input.dataDir, settings });
  } catch (error) {
    console.warn('[usage-maintenance] retention failed:', error?.message || error);
    return null;
  }
}

/** Data directories whose alert run has not finished; a slow account refresh must not overlap the next tick. */
const alertRuns = new Set<string>();

/**
 * @param {{ dataDir?: unknown, settings?: unknown, now?: unknown, refreshAccounts?: typeof refreshStalePlanAccounts }} [input]
 * @returns {Promise<Record<string, any>|null>} null also when the previous run is still going
 */
export async function runUsageAlertsMaintenance(input: Partial<{ dataDir?: unknown, settings?: unknown, now?: unknown, refreshAccounts?: typeof refreshStalePlanAccounts }> = {}) {
  const runKey = String(input.dataDir || '');
  if (alertRuns.has(runKey)) return null;
  const settings = input.settings ? normalizeUsageSettings(input.settings) : getUsageSettings();
  alertRuns.add(runKey);
  try {
    const now = input.now !== undefined && Number.isFinite(Number(input.now)) ? Number(input.now) : undefined;
    try {
      if (settings.alerts.planUnused) await (input.refreshAccounts || refreshStalePlanAccounts)({ dataDir: input.dataDir, now });
      // The weekly history is kept with the alert off as well; the alert signals track it otherwise.
      else trackPlanUnusedWindows({ dataDir: input.dataDir, now });
    } catch (error) {
      console.warn('[usage-maintenance] unused plan limits failed:', error?.message || error);
    }
    return await dispatchUsageAlerts({ dataDir: input.dataDir, now: input.now, settings });
  } catch (error) {
    console.warn('[usage-maintenance] alerts failed:', error?.message || error);
    return null;
  } finally {
    alertRuns.delete(runKey);
  }
}

/**
 * Deadline offers: read the optional local feed, then send due reminders.
 *
 * @param {{ dataDir?: unknown, now?: unknown, settings?: unknown }} [input]
 */
export async function runLimitOffersMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown, settings?: unknown }> = {}) {
  const now = input.now !== undefined && Number.isFinite(Number(input.now)) ? Number(input.now) : undefined;
  try {
    const settings = input.settings ? normalizeUsageSettings(input.settings) : getUsageSettings();
    await pollOffersFeed({ dataDir: input.dataDir, now, feedUrl: settings.offers.feedUrl });
    return await dispatchOfferReminders({ dataDir: input.dataDir, now });
  } catch (error) {
    console.warn('[usage-maintenance] limit offers failed:', error?.message || error);
    return null;
  }
}

/**
 * Balance forecast crossings use the same alert loop; the ledger read and the
 * alert-state dedup make a repeated tick a no-op.
 *
 * @param {{ dataDir?: unknown, now?: unknown }} [input]
 * @returns {Promise<Record<string, any>|null>}
 */
export async function runBalanceForecastAlertsMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown }> = {}) {
  try {
    return await dispatchBalanceForecastAlerts({ dataDir: input.dataDir, now: input.now });
  } catch (error) {
    console.warn('[usage-maintenance] balance forecast alerts failed:', error?.message || error);
    return null;
  }
}

/**
 * Grant expiry alerts (7 and 2 days before a grant expires with credit left).
 *
 * @param {{ dataDir?: unknown, now?: unknown }} [input]
 */
export async function runGrantExpiryAlertsMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown }> = {}) {
  try {
    return await dispatchGrantExpiryAlerts({
      dataDir: input.dataDir ? String(input.dataDir) : undefined,
      now: Number.isFinite(Number(input.now)) && input.now !== undefined ? Number(input.now) : undefined,
    });
  } catch (error) {
    console.warn('[usage-maintenance] grant expiry alerts failed:', error?.message || error);
    return null;
  }
}

/**
 * Reminder when a plan's bundled credit for the current cycle is not in its
 * wallet a few days after the renewal (e.g. an unapplied Google credit).
 *
 * @param {{ dataDir?: unknown, now?: unknown }} [input]
 */
export async function runIncludedCreditRemindersMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown }> = {}) {
  try {
    return await dispatchIncludedCreditReminders({
      dataDir: input.dataDir ? String(input.dataDir) : undefined,
      now: Number.isFinite(Number(input.now)) && input.now !== undefined ? Number(input.now) : undefined,
    });
  } catch (error) {
    console.warn('[usage-maintenance] included credit reminders failed:', error?.message || error);
    return null;
  }
}

/**
 * Reminder when a subscription renewal is still unconfirmed a few days later
 * (a failed provider charge) or a plan is marked past due.
 *
 * @param {{ dataDir?: unknown, now?: unknown }} [input]
 */
export async function runPaymentRemindersMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown }> = {}) {
  try {
    return await dispatchPaymentReminders({
      dataDir: input.dataDir ? String(input.dataDir) : undefined,
      now: Number.isFinite(Number(input.now)) && input.now !== undefined ? Number(input.now) : undefined,
    });
  } catch (error) {
    console.warn('[usage-maintenance] subscription payment reminders failed:', error?.message || error);
    return null;
  }
}

/**
 * Admin API cost since each linked wallet's latest reading (hourly; no-op
 * without links).
 *
 * @param {{ dataDir?: unknown }} [input]
 */
export async function runProviderCostMaintenance(input: Partial<{ dataDir?: unknown }> = {}) {
  try {
    if (!Object.keys(getCostLinks()).length) return null;
    const dataDir = input.dataDir ? String(input.dataDir) : undefined;
    const summary = readBillingSummary({ dataDir, providerCosts: {} });
    const readingAt = Object.fromEntries(summary.credits.wallets.map((w) => [w.accountId, w.observedAt]));
    return await refreshProviderCosts({ dataDir, readingAt });
  } catch (error) {
    console.warn('[usage-maintenance] provider cost refresh failed:', error?.message || error);
    return null;
  }
}

/**
 * Run all maintenance steps once (startup / tests).
 *
 * @param {{ dataDir?: unknown, now?: unknown, settings?: unknown }} [input]
 * @returns {Promise<{ retention: Record<string, any>|null, alerts: Record<string, any>|null, balanceAlerts: Record<string, any>|null }>}
 */
export async function runUsageMaintenance(input: Partial<{ dataDir?: unknown, now?: unknown, settings?: unknown }> = {}) {
  const settings = input.settings ? normalizeUsageSettings(input.settings) : getUsageSettings();
  return {
    retention: runUsageRetentionMaintenance({ dataDir: input.dataDir, settings }),
    alerts: await runUsageAlertsMaintenance({ dataDir: input.dataDir, now: input.now, settings }),
    balanceAlerts: await runBalanceForecastAlertsMaintenance({ dataDir: input.dataDir, now: input.now }),
  };
}

/**
 * Start the maintenance loops. Returns a stop function (also used by tests).
 * The first run of each loop is deferred so startup never blocks on the ledger
 * lock or the journal scan.
 *
 * @param {{ dataDir?: unknown, retentionIntervalMs?: number, alertIntervalMs?: number }} [input]
 * @returns {() => void}
 */
export function startUsageMaintenance(input: Partial<{ dataDir?: unknown, retentionIntervalMs?: number, alertIntervalMs?: number, initialDelayMs?: number }> = {}) {
  const initialDelayMs = Math.max(0, Number(input.initialDelayMs) || 0);
  const retentionIntervalMs = Number.isFinite(Number(input.retentionIntervalMs)) && Number(input.retentionIntervalMs) > 0
    ? Number(input.retentionIntervalMs)
    : USAGE_RETENTION_INTERVAL_MS;
  const alertIntervalMs = Number.isFinite(Number(input.alertIntervalMs)) && Number(input.alertIntervalMs) > 0
    ? Number(input.alertIntervalMs)
    : USAGE_ALERT_INTERVAL_MS;
  const timers = [];
  const schedule = (fn, delayMs) => {
    const timer = setTimeout(fn, delayMs);
    timer.unref?.();
    timers.push(timer);
    return timer;
  };
  const startLoop = (fn, intervalMs) => {
    schedule(fn, initialDelayMs);
    const timer = setInterval(fn, intervalMs);
    timer.unref?.();
    timers.push(timer);
  };
  startLoop(() => {
    runUsageRetentionMaintenance({ dataDir: input.dataDir });
  }, retentionIntervalMs);
  startLoop(() => {
    void runUsageAlertsMaintenance({ dataDir: input.dataDir });
  }, alertIntervalMs);
  startLoop(() => {
    void runLimitOffersMaintenance({ dataDir: input.dataDir });
  }, alertIntervalMs);
  startLoop(() => {
    void runBalanceForecastAlertsMaintenance({ dataDir: input.dataDir });
  }, alertIntervalMs);
  startLoop(() => {
    void runGrantExpiryAlertsMaintenance({ dataDir: input.dataDir });
    void runIncludedCreditRemindersMaintenance({ dataDir: input.dataDir });
    void runPaymentRemindersMaintenance({ dataDir: input.dataDir });
    void dispatchAdminKeyExpiryAlerts({ dataDir: input.dataDir ? String(input.dataDir) : undefined })
      .catch((error) => console.warn('[usage-maintenance] admin key expiry alerts failed:', error?.message || error));
  }, alertIntervalMs);
  startLoop(() => {
    void runProviderCostMaintenance({ dataDir: input.dataDir });
  }, PROVIDER_COST_REFRESH_MS);
  return () => {
    for (const timer of timers) clearTimeout(timer);
  };
}
