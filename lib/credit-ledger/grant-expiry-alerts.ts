/**
 * "Credit is about to expire unused" alerts.
 *
 * Reads the billing summary (wallet grants with `expiresAt` and the reading or
 * estimate of what remains) and notifies once per grant and stage: 7 days and
 * 2 days before expiry, only while a meaningful share is left. Delivery goes to
 * the in-app notification centre and, best effort, as a web push. A small state
 * file records sent stages so a restart or a repeated tick never re-sends.
 */

import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { readBillingSummary } from './billing-summary.ts';

/** Days before expiry at which an alert fires (largest first). */
export const GRANT_EXPIRY_STAGES_DAYS = Object.freeze([7, 2]);
/** Ignore leftovers below this share of the grant (rounding noise, nearly spent grants). */
const MIN_REMAINING_SHARE = 0.05;
const ACTION_URL = '/?panel=settings&tab=usage';

interface AlertState { version: number; sent: Record<string, string> }

export interface GrantExpiryAlert {
  key: string;
  accountLabel: string;
  currency: string;
  remaining: string;
  granted: string;
  expiresAt: string;
  daysLeft: number;
  stageDays: number;
  remainingSource: string;
}

function statePath(dataDir?: unknown): string {
  const root = String(dataDir || '').trim() || resolveDataPath();
  return path.join(root, 'usage', 'grant-expiry-alert-state.json');
}

function readState(dataDir?: unknown): AlertState {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dataDir), 'utf8'));
    return { version: 1, sent: parsed?.sent && typeof parsed.sent === 'object' ? parsed.sent : {} };
  } catch {
    return { version: 1, sent: {} };
  }
}

/**
 * Pure selection of the alerts due now (no I/O besides the given summary).
 *
 * @param summary `readBillingSummary()` result
 * @param sent keys already delivered
 */
export function selectGrantExpiryAlerts(summary: ReturnType<typeof readBillingSummary>, sent: Record<string, string> = {}): GrantExpiryAlert[] {
  const out: GrantExpiryAlert[] = [];
  for (const wallet of summary.credits.wallets) {
    for (const grant of wallet.expiring) {
      const remaining = Number(grant.estimatedRemaining);
      const granted = Number(grant.granted);
      if (!(remaining > 0) || (granted > 0 && remaining / granted < MIN_REMAINING_SHARE)) continue;
      // The tightest stage reached; earlier stages are skipped once a later one is due.
      const stage = [...GRANT_EXPIRY_STAGES_DAYS].reverse().find((days) => grant.daysLeft <= days);
      if (stage === undefined) continue;
      const key = `${grant.transactionId}:${stage}d`;
      if (sent[key]) continue;
      out.push({
        key,
        accountLabel: wallet.label || wallet.accountId,
        currency: wallet.currency,
        remaining: grant.estimatedRemaining,
        granted: grant.granted,
        expiresAt: String(grant.expiresAt).slice(0, 10),
        daysLeft: grant.daysLeft,
        stageDays: stage,
        remainingSource: grant.remainingSource,
      });
    }
  }
  return out;
}

function alertText(alert: GrantExpiryAlert) {
  const approx = alert.remainingSource === 'reading' ? '' : '~';
  const when = alert.daysLeft <= 0 ? 'today' : alert.daysLeft === 1 ? 'tomorrow' : `in ${alert.daysLeft} days`;
  return {
    title: `API credit expires ${when}`,
    body: `${alert.accountLabel}: ${approx}${alert.remaining} ${alert.currency} of ${alert.granted} ${alert.currency} expires on ${alert.expiresAt}.`,
  };
}

/**
 * Deliver due alerts and record them. Channels are injectable for tests; a
 * failed in-app publish leaves the key unsent so the next tick retries.
 */
export async function dispatchGrantExpiryAlerts(input: Partial<{
  dataDir: string;
  ledgerPath: string;
  now: number;
  publish: (notification: Record<string, unknown>) => Promise<unknown> | unknown;
  push: (payload: Record<string, unknown>) => Promise<unknown> | unknown;
}> = {}): Promise<{ notified: string[] }> {
  const asOf = new Date(input.now ?? Date.now()).toISOString();
  const ledgerPath = input.ledgerPath || (input.dataDir ? path.join(input.dataDir, 'credit-ledger.json') : undefined);
  const summary = readBillingSummary({ ledgerPath, asOf });
  const state = readState(input.dataDir);
  const due = selectGrantExpiryAlerts(summary, state.sent);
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
  for (const alert of due) {
    const { title, body } = alertText(alert);
    try {
      await publish({ category: 'system', severity: 'warning', title, body, actionUrl: ACTION_URL, fingerprint: `grant-expiry:${alert.key}` });
    } catch {
      continue;
    }
    try {
      await push({ title: `Cretli — ${title}`, body, tag: `grant-expiry-${alert.key}`, data: { type: 'balance-alert', url: ACTION_URL } });
    } catch { /* push is best effort; the in-app notification is the record */ }
    state.sent[alert.key] = asOf;
    notified.push(alert.key);
  }
  // Keep the state small: drop keys older than a year.
  const cutoff = Date.parse(asOf) - 366 * 86_400_000;
  for (const [key, at] of Object.entries(state.sent)) if (Date.parse(at) < cutoff) delete state.sent[key];
  fs.mkdirSync(path.dirname(statePath(input.dataDir)), { recursive: true });
  writeJsonAtomic(statePath(input.dataDir), state);
  return { notified };
}
