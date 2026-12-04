/**
 * One read model for "what do we pay, what do we have left": active
 * subscriptions with their monthly cost and bundled benefits, and every
 * prepaid wallet with its current balance and the grants that will expire.
 *
 * Amounts stay per currency (no exchange rates are invented). A grant's own
 * remaining balance can be recorded as a snapshot with series `grant:<txId>`
 * (providers such as OpenAI list it per grant); that reading wins. For grants
 * without one, which grant a provider spends first is not observable, so the
 * rest of the wallet balance is assigned under the usual rule that the credit
 * expiring first is consumed first (i.e. to the grants that expire last). The
 * rule differs per provider, hence the per-grant readings.
 */

import { buildViews, loadLedger, resolveCreditLedgerPath } from './credit-ledger-store.ts';
import type { LedgerDocument, LedgerSnapshot, LedgerTransaction } from './credit-ledger-store.ts';
import { activeRows } from './credit-ledger-store.ts';
import { addDecimal, formatDecimal, negateDecimal, parseDecimal } from './decimal.ts';
import type { Decimal } from './decimal.ts';
import { buildPaymentSchedule, loadSubscriptions, todayInZone } from './subscriptions.ts';
import type { Subscription } from './subscriptions.ts';
import { readProviderCosts } from './provider-costs.ts';
import type { ProviderCostEntry } from './provider-costs.ts';
import { readHarnessPlanLimits } from '../usage/harness-health.ts';
import path from 'node:path';

const ZERO: Decimal = { units: 0n, scale: 0 };
/** Snapshot series carrying the remaining balance of one grant transaction. */
export const GRANT_SERIES_PREFIX = 'grant:';
const EXPIRING_SOON_DAYS = 30;
const DAY_MS = 86_400_000;

function dec(value: unknown): Decimal {
  return parseDecimal(value) || ZERO;
}

/** Sign of a - b. */
function compare(a: Decimal, b: Decimal): number {
  const diff = addDecimal(a, negateDecimal(b));
  return diff.units === 0n ? 0 : diff.units > 0n ? 1 : -1;
}

function minDecimal(a: Decimal, b: Decimal): Decimal {
  return compare(a, b) <= 0 ? a : b;
}

function addTo(totals: Record<string, Decimal>, currency: string, amount: Decimal) {
  totals[currency] = addDecimal(totals[currency] || ZERO, amount);
}

function formatTotals(totals: Record<string, Decimal>): Record<string, string> {
  return Object.fromEntries(Object.entries(totals).map(([cur, v]) => [cur, formatDecimal(v)]));
}

function momentIso(moment: { at?: string | null; date?: string | null } | null | undefined): string {
  if (!moment) return '';
  if (moment.at) return moment.at;
  return moment.date ? `${moment.date}T23:59:59.999Z` : '';
}

function snapshotKey(s: LedgerSnapshot): string {
  return momentIso(s.observedAt);
}

/**
 * Remaining share per expiring grant, earliest-expiring-consumed-first.
 * Grants without an expiry are treated as the last to be spent.
 */
export function allocateRemaining(balance: Decimal, grants: Array<{ id: string; amount: Decimal; expiresAt: string | null }>) {
  const order = [...grants].sort((a, b) => {
    if (!a.expiresAt) return -1;
    if (!b.expiresAt) return 1;
    return b.expiresAt.localeCompare(a.expiresAt);
  });
  let left = compare(balance, ZERO) > 0 ? balance : ZERO;
  const remaining = new Map<string, Decimal>();
  for (const grant of order) {
    const share = minDecimal(grant.amount, left);
    remaining.set(grant.id, share);
    left = addDecimal(left, negateDecimal(share));
  }
  return remaining;
}

interface SummaryOptions {
  ledgerPath?: string;
  /** Data dir of the provider-cost cache; defaults to the ledger file's directory. */
  dataDir?: string;
  providerCosts?: Record<string, ProviderCostEntry>;
  asOf?: string;
  timeZone?: string | null;
  ledger?: LedgerDocument;
  subscriptions?: Subscription[];
  /** Stored plan-limit windows (`readHarnessPlanLimits('')` shape); read from the data dir when omitted. */
  planLimits?: Array<Record<string, any>>;
}

/** Current usage windows of the harness a plan powers (subscription quota, not money). */
function planWindowsFor(harness: string | null | undefined, planLimits: Array<Record<string, any>>) {
  const id = String(harness || '').toLowerCase();
  if (!id) return [];
  return planLimits
    .filter((row) => String(row.harness || '').toLowerCase() === id && !row.expired)
    .map((row) => ({
      rateLimitType: row.rateLimitType || null,
      remainingPercent: Number.isFinite(row.remainingPercent) ? row.remainingPercent : null,
      resetsAt: row.resetsAt || null,
      observedAt: row.observedAt || null,
      stale: !!row.stale,
    }));
}

function buildWallets(doc: LedgerDocument, asOf: string, providerCosts: Record<string, ProviderCostEntry> = {}) {
  const nowMs = Date.parse(asOf);
  const views = buildViews(doc).accounts;
  const txs = activeRows(doc.transactions) as LedgerTransaction[];
  const totals: Record<string, Decimal> = {};
  const expiringSoon: Record<string, Decimal> = {};
  const wallets = views.map((account) => {
    const currency = account.walletCurrency;
    const latest = Object.values(account.latestSnapshots as Record<string, LedgerSnapshot>)
      .filter((s) => s.currency === currency && s.totalBalance);
    const snapshot = latest
      .filter((s) => !String(s.series || '').startsWith(GRANT_SERIES_PREFIX))
      .sort((a, b) => snapshotKey(b).localeCompare(snapshotKey(a)))[0] || null;
    const grantReadings = new Map<string, Decimal>();
    for (const s of latest) {
      const series = String(s.series || '');
      if (series.startsWith(GRANT_SERIES_PREFIX)) grantReadings.set(series.slice(GRANT_SERIES_PREFIX.length), dec(s.totalBalance?.value));
    }
    const booked = (account.creditBalances as Record<string, { posted: string }>)[currency]?.posted ?? '0';
    const balance = snapshot?.totalBalance ? dec(snapshot.totalBalance.value ?? snapshot.totalBalance) : dec(booked);
    const grants = txs
      .filter((t) => t.accountId === account.id && t.state === 'posted' && (t.type === 'grant' || t.type === 'topup'))
      .map((t) => ({ id: t.id, type: t.type, amount: dec(t.credit.value), expiresAt: momentIso(t.expiresAt) || null, occurredAt: momentIso(t.occurredAt), source: t.source }))
      .filter((g) => !g.expiresAt || Date.parse(g.expiresAt) > nowMs);
    // Grants with their own reading keep it; the rest of the balance is estimated for the others.
    const read = grants.filter((g) => grantReadings.has(g.id));
    let unexplained = balance;
    for (const g of read) unexplained = addDecimal(unexplained, negateDecimal(grantReadings.get(g.id) as Decimal));
    const remaining = allocateRemaining(unexplained, grants.filter((g) => !grantReadings.has(g.id)));
    for (const g of read) remaining.set(g.id, grantReadings.get(g.id) as Decimal);
    const expiring = grants.filter((g) => g.expiresAt)
      .sort((a, b) => String(a.expiresAt).localeCompare(String(b.expiresAt)))
      .map((g) => {
        const left = remaining.get(g.id) || ZERO;
        const daysLeft = Math.max(0, Math.ceil((Date.parse(String(g.expiresAt)) - nowMs) / DAY_MS));
        if (daysLeft <= EXPIRING_SOON_DAYS && compare(left, ZERO) > 0) addTo(expiringSoon, currency, left);
        return {
          transactionId: g.id,
          type: g.type,
          granted: formatDecimal(g.amount),
          estimatedRemaining: formatDecimal(left),
          remainingSource: grantReadings.has(g.id) ? 'reading' : 'estimate',
          expiresAt: g.expiresAt,
          daysLeft,
          source: g.source,
        };
      });
    // Admin API cost since the reading turns the reading into a current estimate.
    const cost = providerCosts[account.id] || null;
    const observedAt = snapshot ? snapshotKey(snapshot) : null;
    const costApplies = !!(cost && cost.spentUsd !== null && currency === 'USD' && observedAt && cost.since === observedAt);
    const projected = costApplies
      ? addDecimal(balance, negateDecimal(dec((cost as ProviderCostEntry).spentUsd!.toFixed(2))))
      : null;
    addTo(totals, currency, projected || balance);
    return {
      providerCost: cost ? {
        provider: cost.provider,
        spentSinceReading: costApplies ? (cost as ProviderCostEntry).spentUsd!.toFixed(2) : null,
        approximate: costApplies ? !!(cost as ProviderCostEntry).approximate : false,
        fetchedAt: cost.fetchedAt,
        error: cost.error || (cost.since && cost.since !== observedAt ? 'stale_reading' : null),
      } : null,
      projectedBalance: projected ? formatDecimal(projected) : null,
      accountId: account.id,
      label: account.label,
      currency,
      balance: formatDecimal(balance),
      balanceSource: snapshot ? 'snapshot' : 'ledger',
      observedAt: snapshot ? snapshotKey(snapshot) : null,
      expiring,
      nextExpiry: expiring.find((e) => compare(dec(e.estimatedRemaining), ZERO) > 0) || null,
    };
  });
  return { wallets, totals: formatTotals(totals), expiringSoon: formatTotals(expiringSoon) };
}

function buildSubscriptionRows(subs: Subscription[], asOfDay: string, planLimits: Array<Record<string, any>> = []) {
  const monthly: Record<string, Decimal> = {};
  const yearly: Record<string, Decimal> = {};
  const includedCreditPerCycle: Record<string, Decimal> = {};
  const rows = subs.filter((s) => s.state === 'active' || s.state === 'past_due').map((sub) => {
    const price = dec(sub.price.value);
    addTo(sub.cycle.interval === 'year' ? yearly : monthly, sub.price.currency, price);
    const includes = (sub.includes || []).map((inc) => {
      if (inc.credit) addTo(includedCreditPerCycle, inc.credit.currency, dec(inc.credit.value));
      return inc;
    });
    const schedule = buildPaymentSchedule(sub, asOfDay);
    return {
      id: sub.id,
      label: sub.label,
      provider: sub.provider,
      plan: sub.plan,
      harness: sub.harness,
      state: sub.state,
      price: sub.price,
      interval: sub.cycle.interval,
      nextPaymentDate: schedule.nextPayment?.dueDate || null,
      includes,
      planWindows: planWindowsFor(sub.harness, planLimits),
    };
  }).sort((a, b) => String(a.nextPaymentDate || '').localeCompare(String(b.nextPaymentDate || '')));
  return {
    rows,
    monthlyTotals: formatTotals(monthly),
    yearlyTotals: formatTotals(yearly),
    includedCreditPerCycle: formatTotals(includedCreditPerCycle),
  };
}

/** Full billing summary for Settings → Usage → Billing and `billing_summary`. */
export function readBillingSummary(options: SummaryOptions = {}) {
  const asOf = options.asOf || new Date().toISOString();
  const doc = options.ledger || loadLedger(resolveCreditLedgerPath(options.ledgerPath));
  const subs = options.subscriptions || loadSubscriptions(options.ledgerPath).subscriptions;
  const costDir = options.dataDir || (options.ledgerPath ? path.dirname(options.ledgerPath) : undefined);
  const credits = buildWallets(doc, asOf, options.providerCosts || readProviderCosts(costDir));
  let planLimits = options.planLimits;
  if (!planLimits) {
    try { planLimits = readHarnessPlanLimits('', { dataDir: costDir }); } catch { planLimits = []; }
  }
  const subscriptions = buildSubscriptionRows(subs, todayInZone(asOf, options.timeZone), planLimits);
  return {
    asOf,
    estimate: 'earliest_expiring_consumed_first',
    expiringSoonDays: EXPIRING_SOON_DAYS,
    subscriptions,
    credits,
  };
}
