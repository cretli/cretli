// Shared effect verification: view differences, the short-lived view cache and
// the wait that never sends input. Fictitious data only.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  awaitEffect, createGuiViewCache, diffViews, GUI_DIFF_LIMIT, parseExpect, publicChanges, validateResult, viewEntries,
} from '../lib/gui-use/index.js';

const SECRET = 'hunter2-secret';
const element = (key, label, extra = {}) => ({ key, role: 'button', label, state: { enabled: true }, ...extra });
const view = (elements, partial = false) => ({ entries: viewEntries(elements), partial });

test('a diff lists added, changed and removed elements; a move is no change', () => {
  const before = viewEntries([element('a', 'Save'), element('b', 'Draft'), element('c', 'Old')]);
  const after = viewEntries([element('n', 'New'), element('x', 'Save'), element('b', 'Sent')]);
  const changes = publicChanges(diffViews(before, after), (index) => `gui_${index}`);
  assert.deepEqual(changes.added, [{ id: 'gui_0', role: 'button', label: 'New', state: { enabled: true } }]);
  assert.deepEqual(changes.changed, [{ id: 'gui_2', role: 'button', label: 'Sent', state: { enabled: true }, fields: ['label'] }]);
  assert.deepEqual(changes.removed, [{ role: 'button', label: 'Old', state: { enabled: true } }]);
  assert.equal(changes.truncated, false);
  validateResult({ schemaVersion: 1, status: 'confirmed', effect: { met: true, waitedMs: 0, changes } });
});

test('a diff cannot carry values, digests or unknown flags, and redaction covers both sides', () => {
  const raw = { ...element('a', `Saved ${SECRET}`), value: SECRET, valueDigest: 'abc', valueLength: 14, state: { enabled: true, value: SECRET } };
  const redact = (text) => (text.includes(SECRET) ? '' : text);
  const before = viewEntries([raw], redact);
  assert.ok(!JSON.stringify(before).includes(SECRET) && !JSON.stringify(before).includes('abc'));
  // A changed value alone is not a difference.
  const after = viewEntries([{ ...raw, value: 'other', valueDigest: 'def', valueLength: 5 }], redact);
  assert.deepEqual(publicChanges(diffViews(before, after)), { added: [], changed: [], removed: [], truncated: false });
  assert.throws(() => validateResult({ schemaVersion: 1, status: 'dispatched', effect: { met: true, waitedMs: 0, value: SECRET } }), { code: 'invalid-contract' });
  const leaky = { added: [{ role: 'textbox', label: '', state: {}, value: SECRET }], changed: [], removed: [], truncated: false };
  assert.throws(() => validateResult({ schemaVersion: 1, status: 'dispatched', effect: { met: true, waitedMs: 0, changes: leaky } }), { code: 'invalid-contract' });
});

test('a long diff is cut and says so', () => {
  const after = viewEntries(Array.from({ length: GUI_DIFF_LIMIT + 1 }, (_, index) => element(`k${index}`, `Row ${index}`)));
  const changes = publicChanges(diffViews([], after));
  assert.equal(changes.added.length, GUI_DIFF_LIMIT);
  assert.equal(changes.truncated, true);
});

const scope = {
  chatId: 'c1', workspace: '/w', platform: 'android', targetId: 'emu', context: 'app', generation: 1, windowId: 'w1', stamp: 'lease:0',
};

test('the cache keeps sanitized entries for one chat and target, with TTL and limits', () => {
  let time = 0;
  const cache = createGuiViewCache({ now: () => time, ttlMs: 100, maxViews: 2, maxElements: 3, maxChars: 20 });
  const token = cache.put(scope, { elements: [{ ...element('a', 'Save'), value: SECRET }], partial: false });
  const hit = cache.get(token, scope);
  assert.equal(hit.ok, true);
  assert.ok(!JSON.stringify(hit).includes(SECRET));
  for (const other of [{ chatId: 'c2' }, { workspace: '/x' }, { targetId: 'other' }, { context: 'other' }]) {
    assert.deepEqual(cache.get(token, { ...scope, ...other }), { ok: false, reason: 'no-base' });
  }
  assert.equal(cache.get(token, scope).ok, true, 'a foreign request does not drop the base');
  time = 100;
  assert.equal(cache.get(token, scope).reason, 'expired');
  assert.equal(cache.size(), 0);

  assert.equal(cache.put(scope, { elements: Array.from({ length: 4 }, (_, i) => element(`k${i}`, 'x')), partial: false }), '');
  assert.equal(cache.put(scope, { elements: [element('a', 'x'.repeat(21))], partial: false }), '');
  for (const targetId of ['one', 'two', 'three']) cache.put({ ...scope, targetId }, { elements: [], partial: false });
  assert.equal(cache.size(), 2);
});

test('the cache drops a base on another window, generation or access stamp, and on invalidation', () => {
  const cache = createGuiViewCache();
  const put = () => cache.put(scope, { elements: [element('a', 'Save')], partial: false });
  for (const [change, reason] of [[{ windowId: 'w2' }, 'window-changed'], [{ generation: 2 }, 'generation-changed'], [{ stamp: 'lease:1' }, 'access-changed']]) {
    const token = put();
    assert.equal(cache.get(token, { ...scope, ...change }).reason, reason);
    assert.equal(cache.get(token, scope).reason, 'no-base', 'the base is gone for good');
  }
  const token = put();
  cache.invalidate({ chatId: 'c2' });
  assert.equal(cache.get(token, scope).ok, true);
  cache.invalidate({ chatId: 'c1', targetId: 'emu' });
  assert.equal(cache.get(token, scope).ok, false);
});

test('expect is validated before anything else happens', () => {
  assert.equal(parseExpect(undefined), null);
  assert.deepEqual(parseExpect({ query: ' Done ' }), { query: 'Done', state: 'appear' });
  for (const bad of [{}, { query: '' }, { query: 'a', state: 'change' }, { query: 'a', extra: 1 }, 'a']) {
    assert.throws(() => parseExpect(bad), { code: 'invalid-contract' });
  }
});

/** A clock the wait advances itself. */
function run(expect, before, looks, { timeout = 2000 } = {}) {
  let time = 0, count = 0;
  return awaitEffect({
    expect: parseExpect(expect), before, deadline: timeout, now: () => time,
    sleep: async (ms) => { time += ms; },
    observe: async () => {
      const next = looks[Math.min(count, looks.length - 1)];
      count += 1;
      if (next instanceof Error) throw next;
      return next;
    },
  }).then((outcome) => ({ ...outcome, looks: count }));
}

test('confirmed only when the condition did not already hold', async () => {
  const empty = view([element('a', 'Save')]), done = view([element('a', 'Saved')]);
  assert.equal((await run({ query: 'Saved' }, empty, [empty, done])).status, 'confirmed');
  const held = await run({ query: 'Saved' }, done, [done]);
  assert.deepEqual([held.status, held.met, held.heldBefore, held.looks], ['dispatched', true, true, 1]);
  assert.equal((await run({ query: 'Saved' }, view([], true), [done])).status, 'dispatched', 'a partial view before proves nothing');
  assert.equal((await run({ query: 'Save', state: 'disappear' }, empty, [view([])])).status, 'confirmed');
  assert.equal((await run({ query: 'Ghost', state: 'disappear' }, empty, [empty])).status, 'dispatched');
});

test('a timeout or a failure is unknown, and absence from a partial view does not count', async () => {
  const before = view([element('a', 'Save')]);
  const late = await run({ query: 'Saved' }, before, [before]);
  assert.deepEqual([late.status, late.met, late.error], ['unknown', false, null]);
  assert.equal(late.waitedMs, 2000);
  assert.equal((await run({ query: 'Save', state: 'disappear' }, before, [view([], true)])).status, 'unknown');
  const failed = await run({ query: 'Saved' }, before, [new Error('lost')]);
  assert.equal(failed.status, 'unknown');
  assert.equal(failed.error.message, 'lost');
});
