import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAccountListing, syncNewChatAccountRow, readHarnessAccountSelector, readNewChatAccountFields, resetNewChatAccountChoice } from '../app_front/features/accounts/newChatAccount.js';

test('account generation changes dispatch a new scope; transient listing failure preserves the selected account', async () => {
  const originalFetch = globalThis.fetch;
  const originalDocument = globalThis.document;
  const events = [];
  const select = { value: '', dataset: {} };
  const row = { hidden: true };
  let generation = 1;
  let unavailable = false;
  const elements = { 'chat-new-account': select, 'chat-new-account-row': row, 'chat-new-account-hint': { textContent: '' } };
  globalThis.document = { documentElement: { lang: 'en' }, getElementById: id => elements[id] || null, dispatchEvent: event => { events.push(event.detail); } };
  globalThis.fetch = async () => ({ status: unavailable ? 503 : 200, json: async () => unavailable ? { ok: false } : { ok: true, enabled: true, defaults: { claude: 'profile:b' }, adapters: { claude: { managed: true } }, profiles: [{ id: 'profile:b', label: 'B', harness: 'claude', identityGeneration: generation, status: 'active', state: 'ready', usable: true, isDefault: true }] } });
  try {
    resetNewChatAccountChoice();
    await loadAccountListing({ force: true });
    syncNewChatAccountRow('claude');
    await Promise.resolve();
    assert.equal(events.length, 1);
    assert.equal(readHarnessAccountSelector('claude').credentialProfileGeneration, 1);
    generation = 2;
    await loadAccountListing({ force: true });
    syncNewChatAccountRow('claude');
    await Promise.resolve();
    assert.equal(events.length, 2, 'same account id with a new generation must invalidate status/model requests');
    assert.equal(readHarnessAccountSelector('claude').credentialProfileGeneration, 2);
    unavailable = true;
    await loadAccountListing({ force: true });
    syncNewChatAccountRow('claude');
    assert.equal(row.hidden, true);
    assert.deepEqual(readNewChatAccountFields('claude'), { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
    assert.deepEqual(readHarnessAccountSelector('claude'), { credentialProfileId: 'profile:b', credentialProfileGeneration: 2 });
  } finally { globalThis.fetch = originalFetch; globalThis.document = originalDocument; }
});
