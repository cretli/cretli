import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createAccount, recordSnapshot, recordTransaction } from '../lib/credit-ledger/credit-ledger-store.ts';
import { createSubscription, updateSubscription } from '../lib/credit-ledger/subscriptions.ts';
import { allocateRemaining, readBillingSummary } from '../lib/credit-ledger/billing-summary.ts';
import { dispatchGrantExpiryAlerts } from '../lib/credit-ledger/grant-expiry-alerts.ts';
import { parseDecimal, formatDecimal } from '../lib/credit-ledger/decimal.ts';
import { parseIncludesText, buildSubscriptionInput } from '../app_front/features/usage/billingSubscriptions.js';
import { renderBillingSummary, formatCurrencyTotals } from '../app_front/features/usage/billingSummary.js';
import { templateToString } from './helpers/lit-template-string.js';

const t = (key, vars = {}) => `${key}${Object.keys(vars).length ? JSON.stringify(vars) : ''}`;
const d = (v) => parseDecimal(v);

function tempLedger() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-billing-summary-'));
  return path.join(dir, 'credit-ledger.json');
}

test('allocateRemaining: the earliest-expiring grant is consumed first', () => {
  const grants = [
    { id: 'soon', amount: d('100'), expiresAt: '2026-12-18T00:00:00.000Z' },
    { id: 'late', amount: d('52'), expiresAt: '2027-09-01T00:00:00.000Z' },
  ];
  const left = allocateRemaining(d('103.88'), grants);
  assert.equal(formatDecimal(left.get('late')), '52');
  assert.equal(formatDecimal(left.get('soon')), '51.88');
  const empty = allocateRemaining(d('-5'), grants);
  assert.equal(formatDecimal(empty.get('soon')), '0');
});

test('readBillingSummary: monthly subscription totals, includes and expiring wallet grants', () => {
  const filePath = tempLedger();
  const { account } = createAccount({ filePath, label: 'OpenAI API', walletCurrency: 'USD' });
  recordTransaction({ filePath, input: {
    accountId: account.id, type: 'grant', credit: { amount: '100', currency: 'USD' },
    occurredAt: '2026-11-18', expiresAt: '2026-12-18', source: 'test grant',
  } });
  recordTransaction({ filePath, input: {
    accountId: account.id, type: 'grant', credit: { amount: '52', currency: 'USD' },
    occurredAt: '2026-08-27', expiresAt: '2027-09-01', source: 'old grant',
  } });
  recordSnapshot({ filePath, input: {
    accountId: account.id, currency: 'USD', totalBalance: '103.88', observedAt: '2026-11-27T23:00:00Z', source: 'reading',
  } });
  const { subscription } = createSubscription({ ledgerPath: filePath, input: {
    label: 'Claude Ultra', provider: 'claude', plan: 'Ultra', harness: 'claude', price: { amount: '730.89', currency: 'PLN' },
    cycle: { interval: 'month', anchorDate: '2026-11-20' }, source: 'receipt',
    includes: [{ label: 'API credit', credit: { amount: '200', currency: 'USD' } }, { label: 'Claude Code' }],
  } });
  createSubscription({ ledgerPath: filePath, input: {
    label: 'Yearly tool', provider: 'x', plan: 'p', price: { amount: '120', currency: 'USD' },
    cycle: { interval: 'year', anchorDate: '2026-05-01' }, source: 'manual',
  } });
  assert.throws(() => updateSubscription({ ledgerPath: filePath, id: subscription.id, patch: { includes: 'nope' } }), /includes_invalid/);

  const planLimits = [
    { harness: 'claude', rateLimitType: 'seven_day', remainingPercent: 87, resetsAt: '2026-12-04T20:00:00Z', observedAt: '2026-11-28T00:00:00Z', stale: false },
    { harness: 'claude', rateLimitType: 'five_hour', remainingPercent: 0, expired: true },
    { harness: 'codex', rateLimitType: 'seven_day', remainingPercent: 50 },
  ];
  const summary = readBillingSummary({ ledgerPath: filePath, asOf: '2026-11-28T00:00:00Z', timeZone: 'UTC', planLimits });
  assert.deepEqual(summary.subscriptions.monthlyTotals, { PLN: '730.89' });
  assert.deepEqual(summary.subscriptions.yearlyTotals, { USD: '120' });
  assert.deepEqual(summary.subscriptions.includedCreditPerCycle, { USD: '200' });
  const claude = summary.subscriptions.rows.find((r) => r.label === 'Claude Ultra');
  assert.equal(claude.nextPaymentDate, '2026-12-20');
  assert.equal(claude.includes.length, 2);
  assert.deepEqual(claude.planWindows, [{ rateLimitType: 'seven_day', remainingPercent: 87, resetsAt: '2026-12-04T20:00:00Z', observedAt: '2026-11-28T00:00:00Z', stale: false }]);
  assert.deepEqual(summary.subscriptions.rows.find((r) => r.label === 'Yearly tool').planWindows, []);

  const wallet = summary.credits.wallets[0];
  assert.equal(wallet.balance, '103.88');
  assert.equal(wallet.balanceSource, 'snapshot');
  assert.equal(wallet.nextExpiry.estimatedRemaining, '51.88');
  assert.equal(wallet.nextExpiry.daysLeft, 21);
  assert.deepEqual(summary.credits.totals, { USD: '103.88' });
  assert.deepEqual(summary.credits.expiringSoon, { USD: '51.88' });
  assert.equal(wallet.nextExpiry.remainingSource, 'estimate');

  // A per-grant reading (OpenAI spends the older grant first) replaces the estimate.
  const dec18 = wallet.expiring.find((e) => e.expiresAt.startsWith('2026-12-18'));
  recordSnapshot({ filePath, input: {
    accountId: account.id, currency: 'USD', series: `grant:${dec18.transactionId}`, totalBalance: '98.97',
    observedAt: '2026-11-27T23:10:00Z', source: 'credit grants page',
  } });
  const read = readBillingSummary({ ledgerPath: filePath, asOf: '2026-11-28T00:00:00Z', timeZone: 'UTC' }).credits.wallets[0];
  assert.equal(read.balance, '103.88', 'a grant reading never becomes the wallet balance');
  assert.equal(read.nextExpiry.estimatedRemaining, '98.97');
  assert.equal(read.nextExpiry.remainingSource, 'reading');
  assert.equal(read.expiring.find((e) => e.expiresAt.startsWith('2027-09-01')).estimatedRemaining, '4.91');
});

test('parseIncludesText: amount + currency becomes a credit, the rest a perk', () => {
  assert.deepEqual(parseIncludesText('200 USD API credit; YouTube Premium;; 40,5 usd'), [
    { label: 'API credit', credit: { amount: '200', currency: 'USD' } },
    { label: 'YouTube Premium' },
    { label: '40,5 usd', credit: { amount: '40.5', currency: 'USD' } },
  ]);
  const built = buildSubscriptionInput({ label: 'A', provider: 'p', plan: 'x', amount: '1', currency: 'PLN', anchorDate: '2026-01-01', includes: 'Perk' });
  assert.deepEqual(built.input.includes, [{ label: 'Perk' }]);
  assert.equal('includes' in buildSubscriptionInput({ label: 'A', provider: 'p', plan: 'x', amount: '1', currency: 'PLN', anchorDate: '2026-01-01' }).input, false);
});

test('renderBillingSummary: KPIs per currency, expiring grant highlighted, HTML escaped', () => {
  const out = templateToString(renderBillingSummary({
    expiringSoonDays: 30,
    subscriptions: {
      rows: [{ id: 's1', label: '<b>Ultra</b>', provider: 'claude', plan: 'Ultra', price: { value: '730.89', currency: 'PLN' }, interval: 'month', nextPaymentDate: '2026-12-20', includes: [{ label: 'API credit', credit: { value: '200', currency: 'USD' } }],
        planWindows: [{ rateLimitType: 'seven_day', remainingPercent: 13, resetsAt: '2026-12-04T20:00:00Z', stale: false }] }],
      monthlyTotals: { PLN: '730.89' }, yearlyTotals: {}, includedCreditPerCycle: { USD: '200' },
    },
    credits: {
      wallets: [{ accountId: 'a1', label: 'OpenAI', currency: 'USD', balance: '103.88', observedAt: '2026-11-27T23:00:00Z',
        expiring: [{ estimatedRemaining: '51.88', expiresAt: '2026-12-18T00:00:00.000Z', daysLeft: 21 }],
        nextExpiry: { estimatedRemaining: '51.88', expiresAt: '2026-12-18T00:00:00.000Z', daysLeft: 21 } }],
      totals: { USD: '103.88' }, expiringSoon: { USD: '51.88' },
    },
  }, { t }));
  assert.match(out, /730\.89 PLN/);
  assert.match(out, /billing\.summaryExpiry/);
  assert.match(out, /billing-summary-soon/);
  assert.ok(!out.includes('<b>Ultra</b>'));
  assert.match(out, /billing\.summaryLimitLeft/);
  assert.match(out, /billing\.summaryColLimits/);
  assert.equal(formatCurrencyTotals({ USD: '1', PLN: '2' }), '1 USD + 2 PLN');
});

test('grant expiry alerts: once per stage, only with a meaningful remainder, retried on publish failure', async () => {
  const filePath = tempLedger();
  const dataDir = path.dirname(filePath);
  const { account } = createAccount({ filePath, label: 'Anthropic API', walletCurrency: 'USD' });
  recordTransaction({ filePath, input: {
    accountId: account.id, type: 'grant', credit: { amount: '200', currency: 'USD' },
    occurredAt: '2026-11-20', expiresAt: '2026-12-23', source: 'plan credit',
  } });
  recordSnapshot({ filePath, input: { accountId: account.id, currency: 'USD', totalBalance: '199.99', observedAt: '2026-12-01T00:00:00Z', source: 'reading' } });
  const published = [];
  const pushed = [];
  const run = (now, publish = (n) => { published.push(n); return { created: true, id: 'n' }; }) => dispatchGrantExpiryAlerts({
    dataDir, now: Date.parse(now), publish, push: (p) => { pushed.push(p); },
  });
  assert.deepEqual((await run('2026-12-10T00:00:00Z')).notified, [], 'too early');
  assert.deepEqual((await run('2026-12-17T00:00:00Z', () => { throw new Error('down'); })).notified, [], 'failed publish is not recorded');
  const first = await run('2026-12-17T00:00:00Z');
  assert.equal(first.notified.length, 1);
  assert.match(published[0].body, /~199\.99 USD of 200 USD expires on 2026-12-23/);
  assert.equal(pushed.length, 1);
  assert.deepEqual((await run('2026-12-18T00:00:00Z')).notified, [], 'same stage is not repeated');
  assert.equal((await run('2026-12-22T00:00:00Z')).notified[0].endsWith(':2d'), true);
  recordSnapshot({ filePath, input: { accountId: account.id, currency: 'USD', totalBalance: '3', observedAt: '2026-12-22T00:30:00Z', source: 'reading' } });
  const fresh = path.join(dataDir, 'usage', 'grant-expiry-alert-state.json');
  fs.rmSync(fresh);
  assert.deepEqual((await run('2026-12-22T01:00:00Z')).notified, [], 'nearly spent grant does not alert');
});

test('provider costs: Anthropic cents and OpenAI dollars, projected wallet balance', async () => {
  const { fetchProviderCostUsd, refreshProviderCosts } = await import('../lib/credit-ledger/provider-costs.ts');
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    if (url.includes('anthropic.com')) {
      return { ok: true, status: 200, json: async () => (url.includes('page=p2')
        ? { data: [{ results: [{ amount: '250', currency: 'USD' }] }], has_more: false }
        : { data: [{ results: [{ amount: '1234.5', currency: 'USD' }] }], has_more: true, next_page: 'p2' }) };
    }
    return { ok: true, status: 200, json: async () => ({ data: [{ results: [{ amount: { value: 1.5, currency: 'usd' } }, { amount: { value: 0.25, currency: 'usd' } }] }], has_more: false }) };
  };
  assert.equal(await fetchProviderCostUsd('anthropic', { since: new Date('2026-11-27T23:40:00Z'), adminKey: 'sk-ant-admin-x', fetchFn }), 14.85);
  assert.match(seen[0].url, /starting_at=2026-11-27T00%3A00%3A00\.000Z/);
  assert.equal(seen[0].init.headers['x-api-key'], 'sk-ant-admin-x');
  assert.equal(await fetchProviderCostUsd('openai', { since: new Date('2026-11-27T12:00:00Z'), adminKey: 'sk-admin-y', fetchFn }), 1.75);

  const filePath = tempLedger();
  const dataDir = path.dirname(filePath);
  const { account } = createAccount({ filePath, label: 'Anthropic API', walletCurrency: 'USD' });
  recordSnapshot({ filePath, input: { accountId: account.id, currency: 'USD', totalBalance: '199.99', observedAt: '2026-11-27T23:40:00Z', source: 'reading' } });
  const readingAt = { [account.id]: '2026-11-27T23:40:00.000Z' };
  const settings = { anthropicAdminApiKey: 'sk-ant-admin-x', billingCostLinks: { [account.id]: 'anthropic', bogus: 'nope' } };
  const costs = await refreshProviderCosts({ dataDir, readingAt, settings, fetchFn });
  assert.equal(costs[account.id].spentUsd, 14.85);
  assert.equal(Object.keys(costs).length, 1, 'unknown providers are ignored');
  const wallet = readBillingSummary({ ledgerPath: filePath, asOf: '2026-11-28T10:00:00Z' }).credits.wallets[0];
  assert.equal(wallet.projectedBalance, '185.14');
  assert.equal(wallet.providerCost.spentSinceReading, '14.85');
  const noKey = await refreshProviderCosts({ dataDir, readingAt, settings: { billingCostLinks: { [account.id]: 'anthropic' } }, fetchFn });
  assert.equal(noKey[account.id].error, 'no_admin_key');
});

test('one-shot completions record tokens with their feature in the usage ledger', async () => {
  const providers = await import('../lib/chat-title-providers.js');
  const { readUsageEvents } = await import('../lib/persist/usage-persist.js');
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({
    choices: [{ message: { content: '["Tak"]' } }],
    usage: { prompt_tokens: 120, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 20 } },
  }) });
  process.env.GEMINI_API_KEY = 'AQ.TESTKEYTESTKEYTESTKEYTESTKEY';
  try {
    const gemini = providers.getTitleProviderAdapter('gemini');
    assert.equal(await gemini.generate({ prompt: 'p', model: 'gemini-flash-lite-latest', feature: 'quick-replies' }), '["Tak"]');
    let event = null;
    for (let i = 0; i < 50 && !event; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      const events = await readUsageEvents({});
      event = (Array.isArray(events) ? events : events?.events || []).find((e) => e.feature === 'quick-replies');
    }
    assert.ok(event, 'usage event recorded');
    assert.equal(event.provider, 'google');
    assert.equal(event.tokens.textInput, 100);
    assert.equal(event.tokens.cachedInput, 20);
    assert.equal(event.tokens.textOutput, 8);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.GEMINI_API_KEY;
  }
});

test('harness billing links: https only, every label translated, shown on subscription rows', async () => {
  const { HARNESS_BILLING_LINKS, billingLinksFor } = await import('../app_front/features/settings/harnessBillingLinks.js');
  const { en } = await import('../app_front/i18n/en.js');
  const { pl } = await import('../app_front/i18n/pl.js');
  for (const links of Object.values(HARNESS_BILLING_LINKS)) {
    for (const link of links) {
      assert.match(link.url, /^https:\/\//);
      const key = link.labelKey.split('.')[1];
      assert.ok(en.billingLinks[key], `en ${key}`);
      assert.ok(pl.billingLinks[key], `pl ${key}`);
    }
  }
  assert.ok(billingLinksFor('Claude').length > 0);
  assert.deepEqual(billingLinksFor('unknown'), []);
  const out = templateToString(renderBillingSummary({
    subscriptions: { rows: [{ id: 's1', label: 'Plan', provider: 'anthropic', harness: 'claude', price: { value: '1', currency: 'USD' }, interval: 'month', includes: [], planWindows: [] }] },
    credits: { wallets: [] },
  }, { t }));
  assert.match(out, /claude\.ai\/settings\/usage/);
  assert.match(out, /rel="noopener noreferrer"/);
});

test('included credit reminders: after the grace days, once per cycle, cleared by a booked grant', async () => {
  const { dispatchIncludedCreditReminders, selectIncludedCreditReminders } = await import('../lib/credit-ledger/included-credit-reminders.ts');
  const { currentCycleStart } = await import('../lib/credit-ledger/subscriptions.ts');
  assert.equal(currentCycleStart('2026-11-27', 'month', '2026-11-26'), null);
  assert.equal(currentCycleStart('2026-11-27', 'month', '2026-12-27'), '2026-12-27');
  assert.equal(currentCycleStart('2026-11-27', 'month', '2027-01-10'), '2026-12-27');
  assert.equal(currentCycleStart('2026-01-31', 'month', '2026-03-01'), '2026-02-28');

  const filePath = tempLedger();
  const dataDir = path.dirname(filePath);
  const { account } = createAccount({ filePath, label: 'Gemini API', walletCurrency: 'PLN' });
  createSubscription({ ledgerPath: filePath, input: {
    label: 'Google AI Ultra', provider: 'google', plan: 'Ultra', harness: 'antigravity', price: { amount: '469.99', currency: 'PLN' },
    cycle: { interval: 'month', anchorDate: '2026-11-27' }, source: 'receipt',
    includes: [{ label: 'Developer Program credit', credit: { amount: '40', currency: 'USD' }, accountId: account.id }, { label: 'Storage' }],
  } });
  recordTransaction({ filePath, input: {
    accountId: account.id, type: 'grant', credit: { amount: '158.17', currency: 'PLN' },
    occurredAt: '2026-11-28', expiresAt: '2027-11-28', source: 'November credit',
  } });

  const published = [];
  const run = (now, publish = (n) => { published.push(n); }) => dispatchIncludedCreditReminders({
    dataDir, ledgerPath: filePath, now: Date.parse(now), timeZone: 'UTC', publish, push: () => {},
  });
  // November credit is booked; December is still inside the grace days.
  assert.deepEqual((await run('2026-12-01T12:00:00Z')).notified, []);
  assert.deepEqual((await run('2026-12-29T12:00:00Z')).notified, []);
  // A failed publish is retried on the next tick.
  assert.deepEqual((await run('2026-12-30T12:00:00Z', () => { throw new Error('down'); })).notified, []);
  const due = await run('2026-12-30T13:00:00Z');
  assert.equal(due.notified.length, 1);
  assert.match(published[0].body, /Developer Program credit \(40 USD\).*2026-12-27/);
  assert.match(published[0].body, /developers\.google\.com\/profile\/benefits/);
  assert.equal(published[0].actionUrl.startsWith('/'), true);
  assert.deepEqual((await run('2027-01-05T12:00:00Z')).notified, [], 'once per cycle');

  // A grant booked shortly before the renewal counts for the new cycle; non-manual providers get a plain text.
  recordTransaction({ filePath, input: {
    accountId: account.id, type: 'grant', credit: { amount: '160', currency: 'PLN' },
    occurredAt: '2027-01-25', expiresAt: '2028-01-25', source: 'January credit',
  } });
  const { loadLedger } = await import('../lib/credit-ledger/credit-ledger-store.ts');
  const { loadSubscriptions } = await import('../lib/credit-ledger/subscriptions.ts');
  const ledger = loadLedger(filePath);
  const subs = loadSubscriptions(filePath).subscriptions;
  assert.deepEqual(selectIncludedCreditReminders({ ledger, subscriptions: subs, today: '2027-01-31' }), []);
  const plain = selectIncludedCreditReminders({ ledger, subscriptions: subs.map((s) => ({ ...s, harness: 'claude', provider: 'anthropic' })), today: '2027-03-02' });
  assert.equal(plain.length, 1);
  assert.equal(plain[0].applyUrl, null);
});

test('provider costs: the reading day is pro-rated by time, later days count in full', async () => {
  const { fetchProviderCost } = await import('../lib/credit-ledger/provider-costs.ts');
  const day = Date.parse('2026-11-27T00:00:00Z') / 1000;
  const openai = async () => ({ ok: true, status: 200, json: async () => ({ data: [
    { start_time: day, results: [{ amount: { value: 4, currency: 'usd' } }] },
    { start_time: day + 86400, results: [{ amount: { value: 1, currency: 'usd' } }] },
  ], has_more: false }) });
  // Reading at 18:00: a quarter of the reading day is after it -> 1 + 4 * 0.25.
  assert.deepEqual(await fetchProviderCost('openai', { since: new Date('2026-11-27T18:00:00Z'), adminKey: 'k', fetchFn: openai, now: Date.parse('2026-11-28T12:00:00Z') }),
    { spentUsd: 2, approximate: true });
  // Today's reading: the share is of the time elapsed so far (06:00 of 12:00 -> half).
  const anthropic = async () => ({ ok: true, status: 200, json: async () => ({ data: [
    { starting_at: '2026-11-28T00:00:00Z', results: [{ amount: '300', currency: 'USD' }] },
  ], has_more: false }) });
  assert.deepEqual(await fetchProviderCost('anthropic', { since: new Date('2026-11-28T06:00:00Z'), adminKey: 'k', fetchFn: anthropic, now: Date.parse('2026-11-28T12:00:00Z') }),
    { spentUsd: 1.5, approximate: true });
  // A reading at midnight needs no estimate.
  assert.deepEqual(await fetchProviderCost('openai', { since: new Date('2026-11-27T00:00:00Z'), adminKey: 'k', fetchFn: openai, now: Date.parse('2026-11-28T12:00:00Z') }),
    { spentUsd: 5, approximate: false });
});

test('subscription payment reminders: unconfirmed renewal after the grace days, never for dates before activation', async () => {
  const { dispatchPaymentReminders, selectPaymentReminders } = await import('../lib/credit-ledger/subscription-payment-reminders.ts');
  const { loadSubscriptions } = await import('../lib/credit-ledger/subscriptions.ts');
  const filePath = tempLedger();
  const dataDir = path.dirname(filePath);
  createSubscription({ ledgerPath: filePath, input: {
    label: 'Claude Ultra', provider: 'claude', plan: 'Ultra', price: { amount: '730.89', currency: 'PLN' },
    cycle: { interval: 'month', anchorDate: '2026-11-20' }, source: 'receipt',
  } });
  const published = [];
  const run = (now) => dispatchPaymentReminders({ dataDir, ledgerPath: filePath, now: Date.parse(now), timeZone: 'UTC', publish: (n) => { published.push(n); }, push: () => {} });
  // First run on 2026-11-28 activates the check; the unconfirmed 2026-11-20 renewal is older and stays quiet.
  assert.deepEqual((await run('2026-11-28T12:00:00Z')).notified, []);
  assert.deepEqual((await run('2026-12-21T12:00:00Z')).notified, [], 'inside the grace days');
  const due = await run('2026-12-23T12:00:00Z');
  assert.equal(due.notified.length, 1);
  assert.match(published[0].body, /730\.89 PLN payment due 2026-12-20 is not confirmed/);
  assert.deepEqual((await run('2026-12-28T12:00:00Z')).notified, [], 'once per due date');

  const subs = loadSubscriptions(filePath).subscriptions;
  const pastDue = selectPaymentReminders({ subscriptions: subs.map((s) => ({ ...s, state: 'past_due' })), today: '2026-12-21', activeFrom: '2026-12-25' });
  assert.equal(pastDue.length, 1);
  assert.equal(pastDue[0].pastDue, true);
  const confirmed = subs.map((s) => ({ ...s, payments: [{ dueDate: '2026-12-20' }] }));
  assert.deepEqual(selectPaymentReminders({ subscriptions: confirmed, today: '2026-12-23', activeFrom: '2026-11-28' }), []);
});

test('admin key expiry: warns at 14, 3 and 0 days once each, only for a configured key', async () => {
  const { selectAdminKeyExpiryAlerts, dispatchAdminKeyExpiryAlerts, getAdminKeyMeta } = await import('../lib/credit-ledger/provider-costs.ts');
  const settings = { openaiAdminApiKey: 'sk-admin-x', billingCostKeyExpiry: { openai: '2027-02-26', anthropic: '2027-02-27', bogus: '2027-01-01' } };
  assert.equal(getAdminKeyMeta(settings).openai.expiresAt, '2027-02-26');
  assert.deepEqual(selectAdminKeyExpiryAlerts({ settings, today: '2027-02-01' }), []);
  const at14 = selectAdminKeyExpiryAlerts({ settings, today: '2027-02-12' });
  assert.deepEqual(at14.map((a) => [a.provider, a.stageDays, a.daysLeft]), [['openai', 14, 14]], 'anthropic has no key configured');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-key-expiry-'));
  const published = [];
  const run = (day) => dispatchAdminKeyExpiryAlerts({ dataDir, settings, now: Date.parse(`${day}T09:00:00Z`), publish: (n) => { published.push(n); }, push: () => {} });
  assert.equal((await run('2027-02-12')).notified.length, 1);
  assert.equal((await run('2027-02-13')).notified.length, 0, 'once per stage');
  assert.equal((await run('2027-02-24')).notified.length, 1);
  assert.equal((await run('2027-02-26')).notified.length, 1);
  assert.match(published[2].body, /expires today/);
  assert.equal(JSON.stringify(published).includes('sk-admin-x'), false, 'the key never appears in a notification');
});
