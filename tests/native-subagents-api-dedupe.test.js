/**
 * Front-end request dedupe for native subagents: many sidebar rows and components asking for
 * discovery at the same moment produce one network request, and an in-flight request is shared.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const calls = [];
const waiting = [];
/** Answers every request that is currently waiting. */
const release = () => { for (const resolve of waiting.splice(0)) resolve(); };

/** fetch stub that records URLs and answers every parent with one agent once released. */
globalThis.fetch = async (url) => {
  calls.push(String(url));
  await new Promise((resolve) => { waiting.push(resolve); });
  const parents = Object.fromEntries((new URL(String(url), 'http://x').searchParams.get('parents') || '').split(',').filter(Boolean)
    .map((id) => [id, [{ id: `nsa-${id}`, status: 'running' }]]));
  return { ok: true, status: 200, json: async () => ({ ok: true, parents, subagents: [] }) };
};
globalThis.document = { hidden: false, getElementById: () => null };

const { discoverNativeSubagents, listNativeSubagents } = await import('../app_front/features/native-subagents/nativeSubagentsApi.js');
const { subscribeNativeSubagentDiscovery } = await import('../app_front/features/native-subagents/nativeSubagentDiscovery.js');

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

test('N components subscribing to discovery at once share one network request', async () => {
  calls.length = 0;
  const seen = new Map();
  const unsubscribe = [];
  for (let i = 0; i < 12; i++) {
    const parent = `p${i % 6}`;
    unsubscribe.push(subscribeNativeSubagentDiscovery(parent, (agents) => seen.set(`${parent}#${i}`, agents)));
  }
  await tick();
  assert.equal(calls.length, 1, 'one discovery request for all mounted rows');
  assert.deepEqual(new URL(calls[0], 'http://x').searchParams.get('parents').split(',').sort(), ['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  release();
  await tick();
  assert.equal(seen.size, 12, 'every component received its parent projection');
  assert.equal(seen.get('p3#9')[0].id, 'nsa-p3');
  for (const off of unsubscribe) off();
});

test('concurrent discovery calls for the same parent set share one in-flight request', async () => {
  calls.length = 0;
  const pending = Array.from({ length: 8 }, (_, i) => discoverNativeSubagents(i % 2 ? ['b', 'a', 'a'] : ['a', 'b']));
  await tick();
  assert.equal(calls.length, 1);
  release();
  const results = await Promise.all(pending);
  assert.ok(results.every((r) => r === results[0]));
  // A settled result is never reused: the next call goes to the network again.
  const next = discoverNativeSubagents(['a', 'b']);
  await tick();
  assert.equal(calls.length, 2);
  release();
  await next;
});

test('concurrent per-chat lists share one request; a different parent gets its own', async () => {
  calls.length = 0;
  const pending = [listNativeSubagents('c1'), listNativeSubagents('c1'), listNativeSubagents('c2')];
  await tick();
  assert.equal(calls.length, 2);
  release();
  await Promise.all(pending);
});
