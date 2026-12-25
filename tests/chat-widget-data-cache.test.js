import assert from 'node:assert/strict';
import {
  WidgetReadError,
  createWidgetDataCache,
  isTransientWidgetError,
  retryWidgetRead,
} from '../app_front/features/chat/widgets/widgetDataCache.js';

const noSleep = async () => {};

// Concurrent reads of one key share a request; the value is then fresh for a short time.
let clock = 0;
const cache = createWidgetDataCache({ now: () => clock, freshMs: 100, maxEntries: 2 });
let calls = 0;
const loader = async () => ({ value: ++calls });
assert.deepEqual(await Promise.all([cache.read('a', loader), cache.read('a', loader)]), [1, 1]);
assert.equal(cache.peek('a'), 1);
assert.equal(cache.isFresh('a'), true);
clock = 100;
assert.equal(cache.isFresh('a'), false, 'old values are re-read');
assert.equal(cache.peek('a'), 1, 'but still paint');

// A change expires every value and stops new readers from joining the older request.
await cache.read('a', loader);
cache.expireAll();
assert.equal(cache.isFresh('a'), false);
/** @type {(v: any) => void} */
let releaseOld = () => {};
const old = cache.read('a', () => new Promise((resolve) => { releaseOld = resolve; }));
await Promise.resolve();
cache.expireAll();
const newer = cache.read('a', async () => ({ value: 'newer' }));
assert.equal(await newer, 'newer');
releaseOld({ value: 'older' });
await old;
assert.equal(cache.peek('a'), 'newer', 'a slow earlier read never overwrites a newer one');

// A failed read keeps the last value; a partial value is never fresh.
await assert.rejects(cache.read('a', async () => { throw new Error('boom'); }, { force: true }));
assert.equal(cache.peek('a'), 'newer');
await cache.read('p', async () => ({ value: 'part', partial: true }));
assert.equal(cache.isFresh('p'), false);

// Bounded size drops the least recently stored key.
await cache.read('q', loader);
assert.equal(cache.peek('a'), undefined);

// Transient failures are retried, definitive answers are not.
let attempts = 0;
assert.equal(await retryWidgetRead(async () => {
  attempts += 1;
  if (attempts < 3) throw new WidgetReadError('busy', { status: 503 });
  return 'ok';
}, { sleep: noSleep }), 'ok');
assert.equal(attempts, 3);
attempts = 0;
await assert.rejects(retryWidgetRead(async () => {
  attempts += 1;
  throw new WidgetReadError('not_found', { status: 404 });
}, { sleep: noSleep }), /not_found/);
assert.equal(attempts, 1);

// A hanging attempt is aborted and times out even if it ignores the signal.
/** @type {AbortSignal[]} */
const signals = [];
await assert.rejects(
  retryWidgetRead((signal) => { signals.push(signal); return new Promise(() => {}); }, { timeoutMs: 5, retryDelaysMs: [0], sleep: noSleep }),
  /widget_timeout/,
);
assert.equal(signals.length, 2);
assert.ok(signals.every((signal) => signal.aborted));
assert.equal(isTransientWidgetError(new TypeError('Failed to fetch')), true);

// Data of a combined response still paints after an invalidation, but is never fresh; a direct read wins.
for (const invalidate of [true, false]) {
  const page = createWidgetDataCache();
  const host = page.read('host', async (seed) => {
    if (invalidate) page.expireAll();
    else await page.read('rows', async () => ({ value: 'direct' }));
    seed('rows', 'old');
    return { value: 'metadata' };
  });
  await host;
  assert.equal(page.peek('rows'), invalidate ? 'old' : 'direct');
  assert.equal(page.isFresh('rows'), !invalidate);
}

console.log('chat-widget-data-cache: ok');
