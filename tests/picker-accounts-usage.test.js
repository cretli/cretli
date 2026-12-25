import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { splitAccountsOfHarness } from '../app_front/features/accounts/accountsModel.js';
import { orderAccountsByUsage } from '../app_front/features/accounts/balancedAccounts.js';
import { recoveryChoices } from '../app_front/features/chat/harnessRecovery.js';
import { swipeNeighbour } from '../app_front/features/chat/modelSwipeNav.js';
import { buildNewChatModelOptions, decodeNewChatModelChoice, encodeNewChatModelChoice } from '../app_front/features/chat/newChatModelOptions.js';
import { readPickerUsage, refreshPickerUsage, setPickerUsageForTest } from '../app_front/features/chat/services/pickerUsage.js';
import { weeklyUsageMeters } from '../app_front/features/usage/weeklyUsage.js';
import { renderUsageMeters } from '../app_front/lib/usageMeters.js';

const t = (key) => key;
const HOUR = 3600e3;
const inHours = (hours) => new Date(Date.now() + hours * HOUR).toISOString();
const profile = (id, extra = {}) => ({ id, label: id, harness: 'claude', status: 'active', usable: true, identityGeneration: 1, ...extra });
const listing = (profiles, extra = {}) => ({ enabled: true, adapters: { claude: { managed: true } }, profiles, ...extra });
const models = ['claude-opus-5-5::effort=low', 'claude-opus-5-5::effort=high'].map((value) => ({ value, label: value }));

test('accounts are split only when at least two can run, default first', () => {
  const work = profile('profile:work');
  const home = profile('profile:home', { isDefault: true });
  assert.deepEqual(splitAccountsOfHarness(listing([work, home]), 'claude').map((p) => p.id), ['profile:home', 'profile:work']);
  assert.deepEqual(splitAccountsOfHarness(listing([home]), 'claude'), []);
  assert.deepEqual(splitAccountsOfHarness(listing([home, profile('profile:out', { usable: false })]), 'claude'), []);
  assert.deepEqual(splitAccountsOfHarness(listing([home, profile('profile:old', { status: 'archived' })]), 'claude'), []);
  assert.deepEqual(splitAccountsOfHarness(listing([work, home], { enabled: false }), 'claude'), []);
  assert.deepEqual(splitAccountsOfHarness(null, 'claude'), []);
});

test('each account is its own group with its own limit, variants and swipe path', () => {
  const lockouts = [{ harness: 'claude', model: '', code: 'usage_limit', resetAt: inHours(2) }];
  const accounts = [
    { id: 'a', label: 'Work', ready: true, checking: false, lockouts, meters: [{ percent: 100 }] },
    { id: 'b', label: 'Home', ready: true, checking: false, lockouts: [], meters: [{ percent: 5 }] },
  ];
  const harnesses = [{ id: 'claude', label: 'Claude', ready: true, models, accounts }];
  // The harness-wide lockouts belong to the selected login and must not leak into account groups.
  const rows = buildNewChatModelOptions(harnesses, lockouts, t);
  assert.deepEqual(rows.map((row) => [row.group, row.disabled]), [
    ['Claude · Work', true], ['Claude · Work', true], ['Claude · Home', false], ['Claude · Home', false]]);
  assert.equal(new Set(rows.map((row) => row.value)).size, 4);
  assert.equal(new Set(rows.map((row) => row.variantOf)).size, 2);
  assert.deepEqual(rows.map((row) => row.groupMeters[0].percent), [100, 100, 5, 5]);

  const low = models[0].value;
  const high = models[1].value;
  const next = swipeNeighbour(rows, 'claude', low, 'effort', 1, 'b');
  assert.deepEqual([next.model, next.account], [high, 'b']);

  const choices = (current, account) => recoveryChoices({ harnesses, options: rows }, current, account)
    .map((row) => decodeNewChatModelChoice(row.value).account);
  assert.deepEqual(choices('claude', 'a'), ['b', 'b'], 'a spent account offers the other one');
  assert.deepEqual(choices('claude', 'b'), [], 'the own account and a locked account are not alternatives');
});

test('choices without an account keep the two-part value', () => {
  assert.equal(encodeNewChatModelChoice('claude', 'm'), '["claude","m"]');
  assert.deepEqual(decodeNewChatModelChoice(encodeNewChatModelChoice('claude', 'm', 'a')), { harness: 'claude', model: 'm', account: 'a' });
  assert.equal(decodeNewChatModelChoice('["a","b","c","d"]'), null);
});

test('weekly meters use only known, current, harness-wide windows', () => {
  const row = (rateLimitType, utilization, extra = {}) => ({ harness: 'x', rateLimitType, utilization, resetsAt: inHours(30), ...extra });
  const percents = (rows) => weeklyUsageMeters(rows, 'x', t).map((m) => [m.label, m.percent, m.tone]);
  assert.deepEqual(percents([row('five_hour', 80), row('seven_day_opus', 80), row('side:seven_day', 80)]), []);
  assert.deepEqual(percents([row('seven_day', null), row('seven_day', 62.4)]), [['', 62, 'ok']]);
  assert.deepEqual(percents([row('seven_day', 50, { expired: true })]), []);
  assert.deepEqual(percents([row('seven_day', 50, { resetsAt: inHours(-1) })]), []);
  assert.deepEqual(percents([row('seven_day', 50, { harness: 'y' })]), []);
  assert.deepEqual(percents([row('gemini:seven_day', 100), row('claude_gpt:seven_day', 0)]), [['Gemini', 100, 'danger'], ['Claude/GPT', 0, 'ok']]);
  assert.deepEqual(percents([row('seven_day', 70)]), [['', 70, 'warn']]);
  assert.deepEqual(weeklyUsageMeters(null, 'x', t), []);
});

test('weekly meters compare usage with the elapsed part of the week', () => {
  const now = Date.now();
  // Half of the week is left.
  const pace = (utilization, extra = {}) => weeklyUsageMeters([{ harness: 'x', rateLimitType: 'seven_day', utilization,
    resetsAt: new Date(now + 84 * HOUR).toISOString(), ...extra }], 'x', (key, vars) => vars?.delta ?? key, now)[0].pace;
  assert.deepEqual(pace(71), { state: 'behind', elapsed: 50, text: '+21' });
  assert.deepEqual(pace(8), { state: 'ahead', elapsed: 50, text: '−42' });
  assert.equal(pace(51).text, '±0');
  assert.equal(pace(50, { rateLimitType: 'gemini:seven_day' }).state, 'even');
  assert.equal(pace(8, { stale: true }), null, 'an old reading has no pace');
  assert.equal(pace(8, { resetsAt: null }), null);
  const markup = renderUsageMeters([{ percent: 71, pace: pace(71) }]);
  assert.ok(markup.includes('left:50.0%') && markup.includes('data-pace="behind">+21<'));
  assert.ok(!renderUsageMeters([{ percent: 71, pace: null }]).includes('<i'));
});

test('usage of an unknown account never falls back to the host', () => {
  const hostRow = { harness: 'claude', rateLimitType: 'seven_day', utilization: 10 };
  setPickerUsageForTest({ planLimits: [hostRow], lockouts: [], accounts: [] });
  assert.deepEqual(readPickerUsage('claude', 'legacy:claude').planLimits, [hostRow]);
  assert.deepEqual(readPickerUsage('claude', 'profile:new').planLimits, []);
  setPickerUsageForTest(null);
});

test('opening a list refreshes every login once, not on each open', async () => {
  const urls = [];
  const account = { harness: 'claude', credentialProfileId: 'p', credentialProfileGeneration: 1, planLimits: [], lockouts: [] };
  const reading = { harness: 'claude', rateLimitType: 'seven_day', utilization: 44 };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input?.url || input), 'http://localhost');
    urls.push(url.search);
    const body = url.searchParams.has('credentialProfileId') ? { ok: true, status: 'ok', planLimits: [reading], lockouts: [] }
      : { ok: true, accounts: [account], planLimits: [], lockouts: [] };
    return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    let changes = 0;
    await refreshPickerUsage(['claude', 'sdk'], () => { changes += 1; });
    assert.equal(urls.length, 3, 'snapshot, managed account, host login');
    assert.equal(changes, 3);
    assert.equal(readPickerUsage('claude', 'p').planLimits[0].utilization, 44);
    await refreshPickerUsage(['claude', 'sdk'], () => { changes += 1; });
    assert.equal(urls.length, 3);
  } finally { globalThis.fetch = originalFetch; setPickerUsageForTest(null); }
});

test('meter markup escapes labels and clamps the width', () => {
  const markup = renderUsageMeters([{ percent: 140, label: '<b>', title: '"x"' }]);
  assert.ok(markup.includes('width:100%') && markup.includes('&lt;b&gt;') && markup.includes('&quot;x&quot;') && !markup.includes('<b>'));
  assert.equal(renderUsageMeters([]), '');
});

test('accounts are ordered by weekly usage, exhausted ones last', () => {
  const usage = (weekly, session = 0, lockouts = []) => ({ lockouts, planLimits: [
    ...(weekly === null ? [] : [{ harness: 'claude', rateLimitType: 'seven_day', utilization: weekly, resetsAt: inHours(30) }]),
    { harness: 'claude', rateLimitType: 'five_hour', utilization: session, resetsAt: inHours(2) }] });
  const order = (readings) => orderAccountsByUsage(Object.keys(readings).map((id) => ({ id })), 'claude', (id) => readings[id])
    .profiles.map((row) => row.id).join('');
  const limit = [{ harness: 'claude', model: '', code: 'usage_limit', resetAt: inHours(2) }];
  assert.equal(order({ a: usage(70), b: usage(4) }), 'ba');
  assert.equal(order({ a: usage(20), b: usage(20) }), 'ab', 'a tie keeps the default first');
  assert.equal(order({ a: usage(70), b: usage(4, 95) }), 'ab', 'a nearly full session goes last');
  assert.equal(order({ a: usage(70), b: usage(4, 0, limit) }), 'ab');
  assert.equal(order({ a: usage(70), b: usage(null), c: usage(80) }), 'acb', 'an unknown reading is not zero');
  assert.equal(order({ a: usage(null), b: usage(4) }), 'ab', 'an unknown default cannot be compared');
  assert.equal(order({ a: usage(100), b: usage(null) }), 'ba');
});

test('a new chat preselects the least used account; a pick and the default setting win', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  const store = new Map();
  const weekly = (utilization) => [{ harness: 'claude', rateLimitType: 'seven_day', utilization, resetsAt: inHours(30) }];
  const profiles = [profile('legacy:claude', { legacy: true, isDefault: true }), profile('profile:b')];
  globalThis.document = /** @type {any} */ ({ documentElement: {}, getElementById: () => null });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)) } });
  globalThis.fetch = async (input) => {
    const usage = String(input?.url || input).includes('plan-limits');
    const body = usage ? { ok: true, planLimits: weekly(70), lockouts: [], accounts: [{ harness: 'claude', credentialProfileId: 'profile:b', planLimits: weekly(4), lockouts: [] }] }
      : listing(profiles, { ok: true, defaults: { claude: 'legacy:claude' } });
    return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
  };
  try {
    const accounts = await import('../app_front/features/accounts/newChatAccount.js');
    assert.deepEqual(await accounts.autoAccountFields('claude'), { credentialProfileId: 'profile:b', credentialProfileGeneration: 1 });
    assert.equal(accounts.readHarnessAccountId('claude'), 'profile:b');
    assert.deepEqual(accounts.getPickerAccounts('claude').map((row) => row.id), ['profile:b', 'legacy:claude']);
    accounts.pickNewChatAccount('claude', 'legacy:claude');
    assert.equal(accounts.readHarnessAccountId('claude'), 'legacy:claude');
    accounts.resetNewChatAccountChoice();
    store.set('cretli-picker-balance-accounts', '0');
    assert.equal(accounts.readHarnessAccountId('claude'), 'legacy:claude');
    assert.deepEqual(await accounts.autoAccountFields('claude'), {});
  } finally {
    globalThis.fetch = originalFetch;
    delete globalThis.document;
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: originalStorage });
    setPickerUsageForTest(null);
  }
});
