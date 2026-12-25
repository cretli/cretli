import assert from 'node:assert/strict';
import {
  NEW_CHAT_HARNESS_FRESH_MS,
  NEW_CHAT_HARNESS_MAX_AGE_MS,
  NEW_CHAT_HARNESS_MAX_ENTRY_CHARS,
  NEW_CHAT_HARNESS_PERSIST_KEY,
  createNewChatHarnessPersist,
} from '../app_front/features/chat/newChatHarnessPersist.js';
import { createNewChatCatalogCache } from '../app_front/features/chat/newChatHarnessStatus.js';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    map,
  };
}

let clock = 1_000_000;
const storage = memoryStorage();
const persist = createNewChatHarnessPersist({ storage, now: () => clock });
const catalog = { ok: true, models: [{ id: 'm1' }] };

// Readiness: only positive results are kept; a failure revokes them.
persist.writeReadiness('claude', true);
assert.equal(persist.isFresh('claude'), true);
assert.deepEqual([...persist.freshHarnesses()], ['claude']);
assert.deepEqual(persist.read('claude'), { ready: true, checkedAt: clock });
persist.writeReadiness('claude', false);
assert.equal(persist.isFresh('claude'), false);
assert.equal(persist.read('claude'), null);

// Catalog survives a failed status (it only feeds the picker), readiness does not.
persist.writeReadiness('codex', true);
persist.writeCatalog('codex', catalog);
persist.writeReadiness('codex', false);
assert.deepEqual(persist.read('codex'), { catalog, catalogAt: clock });

// Managed catalogs must never hydrate a host, another account or a later login.
const profile = { credentialProfileId: 'profile:a', credentialProfileGeneration: 1 };
persist.writeCatalog('codex', catalog, profile);
assert.equal(persist.read('codex'), null);
assert.equal(persist.read('codex', { ...profile, credentialProfileId: 'profile:b' }), null);
assert.equal(persist.read('codex', { ...profile, credentialProfileGeneration: 2 }), null);
assert.deepEqual(persist.read('codex', profile)?.catalog, catalog);
persist.writeCatalog('codex', catalog);
assert.equal(persist.read('codex', profile), null);

persist.writeReadiness('codex', true, undefined, profile);
assert.equal(persist.isFresh('codex', profile), true);
assert.equal(persist.isFresh('codex'), false);
assert.equal(persist.isFresh('codex', { ...profile, credentialProfileGeneration: 2 }), false);
assert.equal(persist.read('codex', { ...profile, credentialProfileId: 'profile:b' })?.ready, undefined);
assert.equal(persist.freshHarnesses(() => profile).has('codex'), true);
assert.equal(persist.freshHarnesses().has('codex'), false);

// Freshness window and maximum age.
persist.writeReadiness('qwen', true);
persist.writeCatalog('qwen', catalog);
clock += NEW_CHAT_HARNESS_FRESH_MS + 1;
assert.equal(persist.isFresh('qwen'), false, 'older than the fresh window must be rechecked');
assert.equal(persist.read('qwen')?.ready, true, 'but still hydrates the UI');
clock += NEW_CHAT_HARNESS_MAX_AGE_MS;
assert.equal(persist.read('qwen'), null, 'expired snapshots are ignored');

// Oversized catalogs are not persisted.
persist.writeCatalog('openrouter', { ok: true, models: ['x'.repeat(NEW_CHAT_HARNESS_MAX_ENTRY_CHARS)] });
assert.equal(persist.read('openrouter'), null);

// Corrupt storage and a throwing storage never break the caller.
storage.setItem(NEW_CHAT_HARNESS_PERSIST_KEY, '{not json');
assert.equal(persist.read('codex'), null);
assert.deepEqual(persist.harnesses(), []);
const throwing = createNewChatHarnessPersist({
  storage: { getItem() { throw new Error('denied'); }, setItem() { throw new Error('quota'); } },
});
throwing.writeReadiness('claude', true);
assert.equal(throwing.read('claude'), null);
assert.equal(createNewChatHarnessPersist({ storage: null }).isFresh('claude'), false);

// Clear one harness or all.
persist.writeReadiness('claude', true);
persist.writeReadiness('codex', true);
persist.clear('claude');
assert.deepEqual(persist.harnesses(), ['codex']);
persist.clear();
assert.deepEqual(persist.harnesses(), []);

// Catalog cache: a seeded (stale) catalog is visible but revalidated once; hooks mirror storage.
{
  const stored = [];
  const cleared = [];
  const cache = createNewChatCatalogCache({
    onStore: (h, d) => stored.push([h, d]),
    onClear: (h) => cleared.push(h),
  });
  cache.seedStale('claude', catalog);
  assert.equal(cache.get('claude'), catalog);
  assert.equal(cache.isStale('claude'), true);
  assert.deepEqual(stored, [], 'seeding from storage must not write it back');

  const fresh = { ok: true, models: [{ id: 'm2' }] };
  let calls = 0;
  const got = await cache.fetchDeduped('claude', async () => { calls += 1; return fresh; });
  assert.equal(got, fresh);
  assert.equal(calls, 1, 'a stale catalog is refetched');
  assert.equal(cache.isStale('claude'), false);
  assert.deepEqual(stored, [['claude', fresh]]);
  await cache.fetchDeduped('claude', async () => { calls += 1; return fresh; });
  assert.equal(calls, 1, 'a revalidated catalog is served from memory');

  // A failed revalidation keeps the stale catalog on screen and stays retryable.
  cache.seedStale('codex', catalog);
  const failed = await cache.fetchDeduped('codex', async () => ({ ok: false }));
  assert.deepEqual(failed, { ok: false });
  assert.equal(cache.get('codex'), catalog);
  assert.equal(cache.isStale('codex'), true);

  // seedStale never replaces a catalog fetched in this page.
  cache.seedStale('claude', catalog);
  assert.equal(cache.get('claude'), fresh);

  cache.clear('claude');
  cache.clear();
  assert.deepEqual(cleared, ['claude', undefined]);
  assert.equal(cache.isStale('codex'), false);
}

console.log('new-chat-harness-persist: ok');
