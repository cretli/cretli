/**
 * "Subscription payment not confirmed" reminders.
 *
 * A provider charge can fail (card declined, plan paused) without anything in
 * Cretli noticing. The only signal Cretli owns is the payment schedule: each
 * renewal date is expected to be confirmed (`subscription_payment`). When a
 * renewal is still unconfirmed a few days later, or a plan is marked
 * `past_due`, Cretli reminds once per subscription and due date.
 *
 * Due dates before the first run of this check are not reported, so turning
 * it on does not flood past renewals nobody recorded.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { buildPaymentSchedule, loadSubscriptions, todayInZone } from './subscriptions.ts';
import type { Subscription } from './subscriptions.ts';

/** Days after the renewal before an unconfirmed payment is reported. */
export const PAYMENT_GRACE_DAYS = 3;
const DAY_MS = 86_400_000;
const ACTION_URL = '/?panel=settings&tab=usage';

interface ReminderState { version: number; activeFrom: string | null; sent: Record<string, string> }

export interface PaymentReminder {
  key: string;
  subscriptionId: string;
  label: string;
  dueDate: string;
  price: string;
  pastDue: boolean;
}

function statePath(dataDir?: unknown): string {
  const root = String(dataDir || '').trim() || resolveDataPath();
  return path.join(root, 'usage', 'subscription-payment-reminder-state.json');
}

function readState(dataDir?: unknown): ReminderState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return {
      version: 1,
      activeFrom: typeof parsed?.activeFrom === 'string' ? parsed.activeFrom : null,
      sent: parsed?.sent && typeof parsed.sent === 'object' ? parsed.sent : {},
    };
  } catch {
    return { version: 1, activeFrom: null, sent: {} };
  }
}

function shiftDay(day: string, days: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/**
 * Pure selection of the reminders due on `today` (YYYY-MM-DD).
 *
 * @param activeFrom first day this check ran; earlier due dates are ignored
 */
export function selectPaymentReminders(
  { subscriptions, today, activeFrom, sent = {} }: { subscriptions: Subscription[]; today: string; activeFrom: string; sent?: Record<string, string> },
): PaymentReminder[] {
  const out: PaymentReminder[] = [];
  for (const sub of subscriptions) {
    if (sub.state !== 'active' && sub.state !== 'past_due') continue;
    const pending = buildPaymentSchedule(sub, today).awaitingConfirmation;
    const pastDue = sub.state === 'past_due';
    if (!pending && !pastDue) continue;
    const dueDate = pending?.dueDate || today;
    if (!pastDue && (dueDate < activeFrom || today < shiftDay(dueDate, PAYMENT_GRACE_DAYS))) continue;
    const key = pastDue && !pending ? `${sub.id}:past_due:${(sub.stateHistory || []).at(-1)?.at?.slice(0, 10) || today}` : `${sub.id}:${dueDate}`;
    if (sent[key]) continue;
    out.push({
      key,
      subscriptionId: sub.id,
      label: sub.label || sub.plan || sub.provider,
      dueDate,
      price: `${sub.price.value} ${sub.price.currency}`,
      pastDue,
    });
  }
  return out;
}

function reminderText(r: PaymentReminder) {
  if (r.pastDue) {
    return {
      title: 'Subscription payment overdue',
      body: `${r.label} (${r.price}) is marked past due. Check the provider's billing page; the plan may be paused until the payment goes through.`,
    };
  }
  return {
    title: 'Subscription payment not confirmed',
    body: `${r.label}: the ${r.price} payment due ${r.dueDate} is not confirmed. If the charge failed, the plan may be paused; otherwise confirm the payment in Billing.`,
  };
}

/**
 * Deliver due reminders and record them. Channels are injectable for tests; a
 * failed in-app publish leaves the key unsent so the next tick retries.
 */
export async function dispatchPaymentReminders(input: Partial<{
  dataDir: string;
  ledgerPath: string;
  now: number;
  timeZone: string | null;
  publish: (notification: Record<string, unknown>) => Promise<unknown> | unknown;
  push: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
}> = {}): Promise<{ notified: string[] }> {
  const asOf = new Date(input.now ?? Date.now()).toISOString();
  const today = todayInZone(asOf, input.timeZone);
  const ledgerPath = input.ledgerPath || (input.dataDir ? path.join(input.dataDir, 'credit-ledger.json') : undefined);
  const { subscriptions } = loadSubscriptions(ledgerPath);
  const state = readState(input.dataDir);
  const file = statePath(input.dataDir);
  if (!state.activeFrom) {
    state.activeFrom = today;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeJsonAtomic(file, state);
  }
  const due = selectPaymentReminders({ subscriptions, today, activeFrom: state.activeFrom, sent: state.sent });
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
    try {
      await publish({ category: 'system', severity: 'warning', title, body, actionUrl: ACTION_URL, fingerprint: `subscription-payment:${reminder.key}` });
    } catch {
      continue;
    }
    try {
      await push({ title: `Cretli — ${title}`, body, tag: `subscription-payment-${reminder.key}`, data: { type: 'balance-alert', url: ACTION_URL } });
    } catch { /* push is best effort; the in-app notification is the record */ }
    state.sent[reminder.key] = asOf;
    notified.push(reminder.key);
  }
  const cutoff = Date.parse(asOf) - 400 * DAY_MS;
  for (const [key, at] of Object.entries(state.sent)) if (Date.parse(at) < cutoff) delete state.sent[key];
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, state);
  return { notified };
}
