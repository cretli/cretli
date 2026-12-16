/**
 * Caller → setHarnessHealthProfile integration: the account listing drives the real health card
 * module, and both the health GET and the unlock POST carry the managed selector (never a host
 * fallback). Only `fetch` is faked; no DOM is needed for these paths.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';

const calls = [];
/** Account listing served by the fake server; null makes the listing request fail. */
let listing = null;
let intercept = null;
globalThis.fetch = async (url, init = {}) => {
  const intercepted = intercept?.(String(url), init);
  if (intercepted) return intercepted;
  calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
  const u = new URL(String(url), 'http://localhost');
  if (u.pathname === '/api/integration-profiles') {
    const failed = listing === null;
    const payload = failed ? { ok: false, error: 'x' } : { ok: true, ...listing };
    return { ok: !failed, status: failed ? 500 : 200, headers: { get: () => 'application/json' }, json: async () => payload, text: async () => JSON.stringify(payload) };
  }
  const refused = u.searchParams.get('credentialProfileGeneration') === '9';
  const body = refused
    ? { ok: false, error: 'profile_identity_generation_stale' }
    : { ok: true, removed: 1, from: 'a', to: 'b', harnesses: { claude: { scoped: u.searchParams.has('credentialProfileId') }, codex: { scoped: false } } };
  return { ok: !refused, status: refused ? 409 : 200, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) };
};

const {
  beginHealthProfileTransaction,
  isCurrentHealthProfileTransaction,
  markHarnessHealthContextUnavailable,
  syncHarnessHealthProfiles,
} = await import('../app_front/features/accounts/healthProfileSync.js');
const { getHarnessHealthProfile, fetchHealthWithProfiles, clearHarnessLimitForCard, setHarnessHealthProfile, attachHarnessHealthRow } = await import('../app_front/features/harness-health/harnessHealthCard.js');

const row = (id, harness, extra = {}) => ({ id, harness, legacy: id.startsWith('legacy:'), status: 'active', identityGeneration: 1, isDefault: false, ...extra });

test('account listing selects the managed default for the health card and unlock', async () => {
  // Navigation order: the Harness tab loads health first; the Accounts tab was never opened.
  listing = { enabled: true, profiles: [row('legacy:claude', 'claude'), row('profile:a', 'claude', { isDefault: true, identityGeneration: 3 }), row('legacy:codex', 'codex', { isDefault: true })] };
  assert.equal(getHarnessHealthProfile('claude'), null);

  calls.length = 0;
  const health = await fetchHealthWithProfiles({ from: '2026-01-01', to: '2026-01-07', fresh: true });
  const scoped = calls.find((c) => c.url.includes('credentialProfileId=profile%3Aa'));
  assert.ok(scoped, 'scoped health GET carries the selector');
  assert.match(scoped.url, /credentialProfileGeneration=3/);
  assert.match(scoped.url, /harness=claude/);
  assert.equal(health.harnesses.claude.scoped, true);
  assert.equal(health.harnesses.codex.scoped, false);
  assert.deepEqual(getHarnessHealthProfile('claude'), { credentialProfileId: 'profile:a', credentialProfileGeneration: 3 });
  assert.equal(getHarnessHealthProfile('codex'), null, 'legacy default keeps the unscoped view');

  // A default change is picked up by the next load, and the Accounts-side sync agrees with it.
  listing = { enabled: true, profiles: [row('profile:a', 'claude', { identityGeneration: 3 }), row('profile:b', 'claude', { isDefault: true, identityGeneration: 2 })] };
  await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  assert.deepEqual(getHarnessHealthProfile('claude'), { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
  syncHarnessHealthProfiles(listing);
  assert.equal(getHarnessHealthProfile('claude').credentialProfileId, 'profile:b');

  calls.length = 0;
  await clearHarnessLimitForCard('claude', 'm1');
  assert.deepEqual(calls[0].body, { model: 'm1', credentialProfileId: 'profile:b', credentialProfileGeneration: 2 }, 'unlock follows the changed default');
  calls.length = 0;
  await clearHarnessLimitForCard('codex', '');
  assert.deepEqual(calls[0].body, {}, 'legacy unlock sends no selector');
});

test('a refused selection stays null and never falls back to host data; feature off drops the selection', async () => {
  listing = { enabled: true, profiles: [row('profile:a', 'claude', { isDefault: true, identityGeneration: 9 })] };
  const health = await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  assert.equal(health.harnesses.claude, null);
  listing = { enabled: false, profiles: [row('profile:a', 'claude', { isDefault: true })] };
  await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  assert.equal(getHarnessHealthProfile('claude'), null);

  // Legacy defaults are explicitly unscoped. A failed listing is unknown context and must block.
  listing = { enabled: true, profiles: [row('profile:a', 'claude', { isDefault: true })] };
  await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  assert.ok(getHarnessHealthProfile('claude'));
  listing = { enabled: true, profiles: [row('legacy:claude', 'claude', { isDefault: true })] };
  await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  assert.equal(getHarnessHealthProfile('claude'), null);
  listing = { enabled: true, profiles: [row('profile:a', 'claude', { isDefault: true })] };
  await fetchHealthWithProfiles({ from: 'a', to: 'b' });
  calls.length = 0;
  listing = null;
  await assert.rejects(() => fetchHealthWithProfiles({ from: 'a', to: 'b' }), /context unavailable/);
  assert.deepEqual(getHarnessHealthProfile('claude'), { credentialProfileId: 'profile:a', credentialProfileGeneration: 1 });
  assert.equal(calls.some((call) => call.url.includes('/api/harnesses/health')), false, 'listing failure must not issue a host health GET');
  await assert.rejects(() => clearHarnessLimitForCard('claude', ''), /context unavailable/);
  assert.equal(calls.some((call) => call.method === 'POST'), false, 'listing failure must not issue a legacy clear');
});

test('Accounts and Harness transactions share ordering and preserve B after late Accounts A', () => {
  const accountsA = beginHealthProfileTransaction('accounts');
  const harnessB = beginHealthProfileTransaction('harness');
  setHarnessHealthProfile('claude', { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
  assert.equal(isCurrentHealthProfileTransaction(accountsA), false);
  assert.equal(syncHarnessHealthProfiles(managed('profile:a'), undefined, accountsA), false);
  assert.equal(markHarnessHealthContextUnavailable(accountsA), false);
  assert.deepEqual(getHarnessHealthProfile('claude'), { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
  assert.equal(isCurrentHealthProfileTransaction(harnessB), true);
});


function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = () => new Promise(resolve => setImmediate(resolve));
const response = body => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => body });
const managed = (id, generation = 1) => ({ enabled: true, profiles: [row(id, 'claude', { isDefault: true, identityGeneration: generation })] });

for (const [id, generation] of [['profile:b', 2], ['profile:a', 2]]) {
  test(`late listing cannot replace explicit selection ${id}/${generation}`, async () => {
    listing = managed('profile:a');
    const gate = deferred();
    intercept = url => url.includes('/integration-profiles') ? gate.promise : null;
    const pending = fetchHealthWithProfiles({ from: 'a', to: 'b', fresh: true }).catch(() => null);
    await flush();
    setHarnessHealthProfile('claude', { credentialProfileId: id, credentialProfileGeneration: generation });
    gate.resolve(response({ ok: true, ...listing }));
    await pending;
    intercept = null;
    assert.deepEqual(getHarnessHealthProfile('claude'), { credentialProfileId: id, credentialProfileGeneration: generation });
  });
}

test('newer listing wins when two listings complete in reverse order', async () => {
  const gates = [deferred(), deferred()];
  let index = 0;
  intercept = url => url.includes('/integration-profiles') ? gates[index++].promise : null;
  const first = fetchHealthWithProfiles({ from: 'a', to: 'b', fresh: true }).catch(() => null);
  const second = fetchHealthWithProfiles({ from: 'a', to: 'b', fresh: true });
  await flush();
  gates[1].resolve(response({ ok: true, ...managed('profile:b', 2) }));
  await second;
  gates[0].resolve(response({ ok: true, ...managed('profile:a') }));
  await first;
  intercept = null;
  assert.equal(getHarnessHealthProfile('claude').credentialProfileId, 'profile:b');
});

for (const failure of [false, true]) {
  test(`late scoped GET A ${failure ? 'error' : 'success'} is discarded after selection B`, async () => {
    listing = managed('profile:a');
    const gate = deferred();
    intercept = url => url.includes('credentialProfileId=profile%3Aa') ? gate.promise : null;
    const pending = fetchHealthWithProfiles({ from: 'a', to: 'b', fresh: true });
    await flush();
    setHarnessHealthProfile('claude', { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
    if (failure) gate.reject(new Error('late A')); else gate.resolve(response({ ok: true, harnesses: { claude: { runs: 99 } } }));
    assert.equal(await pending, null);
    intercept = null;
    assert.equal(getHarnessHealthProfile('claude').credentialProfileId, 'profile:b');
  });
}

// A small DOM surface exercises the production attach -> cache -> render -> unlock caller.
// Rendering stays real; the fake only records HTML and dispatches native-style clicks.
class NodeElement {
  children = [];
  dataset = {};
  classList = { add() {}, toggle() {} };
  listeners = new Map();
  innerHTML = '';
  attrs = new Map();
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.append(node); }
  setAttribute(key, value) { this.attrs.set(key, value); }
  getAttribute(key) { return this.attrs.get(key); }
  querySelector() { return null; }
  addEventListener(name, fn) { this.listeners.set(name, fn); }
  click(target = this) { this.listeners.get('click')?.({ target, preventDefault() {} }); }
  closest(selector) { return selector === '[data-action]' ? this : null; }
}

test('actual first Harness entry renders initialized managed scope and blocks unlock after scope changes during confirm', async () => {
  globalThis.HTMLElement = NodeElement;
  globalThis.Element = NodeElement;
  globalThis.HTMLButtonElement = NodeElement;
  globalThis.document = { createElement: () => new NodeElement(), getElementById: () => null };
  const freshCard = await import('../app_front/features/harness-health/harnessHealthCard.js?first-entry');
  assert.equal(freshCard.getHarnessHealthProfile('claude'), null);
  const confirmation = deferred();
  globalThis.window = { location: { search: '', pathname: '/' }, addEventListener() {}, confirm: () => confirmation.promise };
  intercept = url => url.includes('/api/credit-ledger') ? Promise.resolve(response({ ok: false })) : null;
  listing = managed('profile:first', 3);
  calls.length = 0;
  const item = new NodeElement();
  freshCard.attachHarnessHealthRow(item, 'claude', 'Claude');
  item.children[0].click();
  await flush();
  const card = item.children[2];
  assert.match(card.innerHTML, /harness-health-body/);
  assert.doesNotMatch(card.innerHTML, /harness-health-loading|harness-health-error/);
  assert.ok(calls.some(call => call.url.includes('credentialProfileId=profile%3Afirst')));
  const action = new NodeElement();
  action.setAttribute('data-action', 'unlock');
  card.click(action);
  listing = managed('profile:b', 2);
  freshCard.setHarnessHealthProfile('claude', { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
  confirmation.resolve(true);
  await flush();
  assert.equal(calls.some(call => call.method === 'POST'), false, 'confirmation of visible A cannot clear B');
  await flush();
  assert.doesNotMatch(card.innerHTML, /harness-health-loading|harness-health-error/);
  assert.equal(freshCard.getHarnessHealthProfile('claude').credentialProfileId, 'profile:b');
  delete globalThis.document;
  delete globalThis.window;
});


for (const failure of [false, true]) {
  test(`actual card keeps B rendered after late A ${failure ? 'error' : 'success'}`, async () => {
    globalThis.HTMLElement = NodeElement;
    globalThis.Element = NodeElement;
    globalThis.HTMLButtonElement = NodeElement;
    globalThis.document = { createElement: () => new NodeElement(), getElementById: () => null };
    globalThis.window = { location: { search: '', pathname: '/' }, addEventListener() {}, confirm: () => true };
    const cardModule = await import(`../app_front/features/harness-health/harnessHealthCard.js?card-race-${failure}`);
    const gate = deferred();
    let started = false;
    intercept = url => {
      if (url.includes('/api/credit-ledger')) return Promise.resolve(response({ ok: false }));
      if (url.includes('credentialProfileId=profile%3Aa')) { started = true; return gate.promise; }
      return null;
    };
    listing = managed('profile:a');
    const item = new NodeElement();
    cardModule.attachHarnessHealthRow(item, 'claude', 'Claude');
    item.children[0].click();
    await flush();
    assert.equal(started, true);
    listing = managed('profile:b', 2);
    cardModule.setHarnessHealthProfile('claude', { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
    await flush();
    const card = item.children[2];
    const renderedB = card.innerHTML;
    assert.match(renderedB, /harness-health-body/);
    if (failure) gate.reject(new Error('late A')); else gate.resolve(response({ ok: true, harnesses: { claude: { runs: 99 } } }));
    await flush();
    assert.equal(card.innerHTML, renderedB);
    calls.length = 0;
    const action = new NodeElement();
    action.setAttribute('data-action', 'unlock');
    card.click(action);
    await flush();
    const post = calls.find(call => call.method === 'POST');
    assert.equal(post?.body.credentialProfileId, 'profile:b');
    assert.equal(post?.body.credentialProfileGeneration, 2);
    delete globalThis.document;
    delete globalThis.window;
  });
}

for (const mode of ['rejected', 'not ok']) {
  test(`first health GET ${mode} after selecting a managed scope renders the error state`, async () => {
    globalThis.HTMLElement = NodeElement;
    globalThis.Element = NodeElement;
    globalThis.HTMLButtonElement = NodeElement;
    globalThis.document = { createElement: () => new NodeElement(), getElementById: () => null };
    globalThis.window = { location: { search: '', pathname: '/' }, addEventListener() {}, confirm: () => true };
    const cardModule = await import(`../app_front/features/harness-health/harnessHealthCard.js?first-failure-${mode.replace(' ', '-')}`);
    intercept = url => {
      if (url.includes('/api/credit-ledger')) return Promise.resolve(response({ ok: false }));
      if (!url.includes('/api/harnesses/health')) return null;
      return mode === 'rejected' ? Promise.reject(new Error('down')) : Promise.resolve(response({ ok: false, error: 'down' }));
    };
    listing = managed('profile:a');
    const item = new NodeElement();
    cardModule.attachHarnessHealthRow(item, 'claude', 'Claude');
    item.children[0].click();
    await flush();
    await flush();
    const card = item.children[2];
    assert.equal(cardModule.getHarnessHealthProfile('claude').credentialProfileId, 'profile:a');
    assert.match(card.innerHTML, /harness-health-error/);
    assert.doesNotMatch(card.innerHTML, /harness-health-loading/);
    intercept = null;
    delete globalThis.document;
    delete globalThis.window;
  });
}

test('initial unknown listing failure issues neither host GET nor legacy POST', async () => {
  intercept = null;
  listing = null;
  const fresh = await import('../app_front/features/harness-health/harnessHealthCard.js?unknown-entry');
  calls.length = 0;
  await assert.rejects(() => fresh.fetchHealthWithProfiles({ from: 'a', to: 'b' }), /context unavailable/);
  await assert.rejects(() => fresh.clearHarnessLimitForCard('claude', ''), /context unavailable/);
  assert.equal(calls.some(call => call.url.includes('/harnesses/health') || call.method === 'POST'), false);
});
