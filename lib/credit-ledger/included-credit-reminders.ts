/**
 * "This cycle's plan credit is not in the wallet" reminders.
 *
 * A subscription can bundle API credit per billing cycle (`includes[].credit`)
 * that lands in a ledger wallet (`includes[].accountId`). Some providers grant
 * it on their own; the Google Developer Program credit that comes with Google
 * AI Pro/Ultra must be applied by hand to a billing account, or it never works
 * and later expires. Neither is observable through an API, so the ledger is
 * the signal: when no grant or top-up was booked on that wallet a few days
 * after the renewal, Cretli reminds once per subscription, credit and cycle.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { activeRows, loadLedger, resolveCreditLedgerPath } from './credit-ledger-store.ts';
import type { LedgerDocument, LedgerTransaction } from './credit-ledger-store.ts';
import { currentCycleStart, loadSubscriptions, todayInZone } from './subscriptions.ts';
import type { Subscription } from './subscriptions.ts';

/** Days after the renewal before a missing credit is reported (providers grant with a delay). */
export const INCLUDED_CREDIT_GRACE_DAYS = 3;
/** A grant booked this many days before the renewal still counts for the new cycle. */
const EARLY_GRANT_DAYS = 3;
const DAY_MS = 86_400_000;
const ACTION_URL = '/?panel=settings&tab=usage';
/** Where a provider's included credit has to be applied by hand. */
const MANUAL_APPLY_URLS: Record<string, string> = {
  antigravity: 'https://developers.google.com/profile/benefits',
  google: 'https://developers.google.com/profile/benefits',
};

interface ReminderState { version: number; sent: Record<string, string> }

export interface IncludedCreditReminder {
  key: string;
  subscriptionId: string;
  subscriptionLabel: string;
  includeLabel: string;
  amount: string;
  currency: string;
  accountId: string;
  accountLabel: string;
  cycleStart: string;
  applyUrl: string | null;
}

function statePath(dataDir?: unknown): string {
  const root = String(dataDir || '').trim() || resolveDataPath();
  return path.join(root, 'usage', 'included-credit-reminder-state.json');
}

function readState(dataDir?: unknown): ReminderState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return { version: 1, sent: parsed?.sent && typeof parsed.sent === 'object' ? parsed.sent : {} };
  } catch {
    return { version: 1, sent: {} };
  }
}

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

function txDay(tx: LedgerTransaction): string {
  const moment = tx.occurredAt as { at?: string | null; date?: string | null } | null | undefined;
  return String(moment?.date || moment?.at || '').slice(0, 10);
}

/**
 * Pure selection of the reminders due on `today` (YYYY-MM-DD).
 *
 * @param sent keys already delivered
 */
export function selectIncludedCreditReminders(
  { ledger, subscriptions, today, sent = {} }: { ledger: LedgerDocument; subscriptions: Subscription[]; today: string; sent?: Record<string, string> },
): IncludedCreditReminder[] {
  const txs = activeRows(ledger.transactions) as LedgerTransaction[];
  const accounts = new Map((ledger.accounts || []).map((a: any) => [a.id, a]));
  const out: IncludedCreditReminder[] = [];
  for (const sub of subscriptions) {
    if (sub.state !== 'active' && sub.state !== 'past_due') continue;
    const cycleStart = currentCycleStart(sub.cycle.anchorDate, sub.cycle.interval, today);
    if (!cycleStart || today < shiftDay(cycleStart, INCLUDED_CREDIT_GRACE_DAYS)) continue;
    (sub.includes || []).forEach((inc, index) => {
      if (!inc.credit || !inc.accountId || !accounts.has(inc.accountId)) return;
      const key = `${sub.id}:${index}:${cycleStart}`;
      if (sent[key]) return;
      const from = shiftDay(cycleStart, -EARLY_GRANT_DAYS);
      // Any posted grant/top-up in the window counts: providers book it in the wallet
      // currency (Google turns the USD credit into PLN), so amounts are not compared.
      const booked = txs.some((t) => t.accountId === inc.accountId && t.state === 'posted'
        && (t.type === 'grant' || t.type === 'topup') && txDay(t) >= from);
      if (booked) return;
      const account: any = accounts.get(inc.accountId);
      const harness = String(sub.harness || sub.provider || '').toLowerCase();
      out.push({
        key,
        subscriptionId: sub.id,
        subscriptionLabel: sub.label || sub.plan || sub.provider,
        includeLabel: inc.label,
        amount: inc.credit.value,
        currency: inc.credit.currency,
        accountId: inc.accountId,
        accountLabel: account?.label || inc.accountId,
        cycleStart,
        applyUrl: MANUAL_APPLY_URLS[harness] || null,
      });
    });
  }
  return out;
}

function reminderText(r: IncludedCreditReminder) {
  const what = `${r.includeLabel} (${r.amount} ${r.currency})`;
  const body = r.applyUrl
    ? `${r.subscriptionLabel}: ${what} for the cycle from ${r.cycleStart} is not in "${r.accountLabel}". This credit has to be applied to a billing account by hand (${r.applyUrl}); then record it as a grant.`
    : `${r.subscriptionLabel}: ${what} for the cycle from ${r.cycleStart} is not recorded in "${r.accountLabel}". Check the provider's billing page and record the grant.`;
  return { title: r.applyUrl ? 'Plan credit not applied yet' : 'Plan credit not recorded', body };
}

/**
 * Deliver due reminders and record them. Channels are injectable for tests; a
 * failed in-app publish leaves the key unsent so the next tick retries.
 */
export async function dispatchIncludedCreditReminders(input: Partial<{
  dataDir: string;
  ledgerPath: string;
  now: number;
  timeZone: string | null;
  publish: (notification: Record<string, unknown>) => Promise<unknown> | unknown;
  push: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
}> = {}): Promise<{ notified: string[] }> {
  const asOf = new Date(input.now ?? Date.now()).toISOString();
  const ledgerPath = input.ledgerPath || (input.dataDir ? path.join(input.dataDir, 'credit-ledger.json') : undefined);
  const ledger = loadLedger(resolveCreditLedgerPath(ledgerPath));
  const { subscriptions } = loadSubscriptions(ledgerPath);
  const state = readState(input.dataDir);
  const due = selectIncludedCreditReminders({ ledger, subscriptions, today: todayInZone(asOf, input.timeZone), sent: state.sent });
  if (!due.length) return { notified: [] };
  const publish = input.publish || (async (notification: Record<string, unknown>) => {
    const { publishNotification } = await import('../notifications/notification-store.ts');
    const options = input.dataDir ? { storePath: path.join(input.dataDir, 'notification-center.json') } : {};
    return publishNotification(notification, options);
  });
  const push = input.push || (async (payload: Record<string, unknown>) => {
    const { broadcastPush } = await import('../push.js');
    return broadcastPush(payload);
  });
  const notified: string[] = [];
  for (const reminder of due) {
    const { title, body } = reminderText(reminder);
    // Notifications only accept in-app links; the provider page is in the body and on the billing tab.
    const actionUrl = ACTION_URL;
    try {
      await publish({ category: 'system', severity: 'warning', title, body, actionUrl, fingerprint: `included-credit:${reminder.key}` });
    } catch {
      continue;
    }
    try {
      await push({ title: `Cretli — ${title}`, body, tag: `included-credit-${reminder.key}`, data: { type: 'balance-alert', url: actionUrl } });
    } catch { /* push is best effort; the in-app notification is the record */ }
    state.sent[reminder.key] = asOf;
    notified.push(reminder.key);
  }
  const cutoff = Date.parse(asOf) - 400 * DAY_MS;
  for (const [key, at] of Object.entries(state.sent)) if (Date.parse(at) < cutoff) delete state.sent[key];
  fs.mkdirSync(path.dirname(statePath(input.dataDir)), { recursive: true });
  writeJsonAtomic(statePath(input.dataDir), state);
  return { notified };
}
