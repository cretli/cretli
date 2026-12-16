import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { consoleCapture, perfCapture, resourceSizes, startNetworkCapture } from '../extensions/cretli-chrome/diagnostics.js';
import { sanitizeResult, ERROR_CODES, SAFE_MESSAGES } from '../lib/browser/cretli-extension-bridge.js';
import { createFixture, ctxFor, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';

const commands = ['console_capture', 'network_capture', 'perf_metrics'];

test('AC1/5: diagnostics defaults off per owner; every disabled attempt and toggle is audited; state persists', async () => {
  const fx = await createFixture();
  try {
    assert.equal(fx.store.isDiagnosticsEnabled(OWNER), false);
    for (const name of commands) {
      const denied = await fx.bridge.execute(ctxFor(), name, { tabId: 7 });
      assert.equal(denied.error.code, 'E_DEBUG_DISABLED');
      assert.equal(denied.error.message, SAFE_MESSAGES.E_DEBUG_DISABLED);
    }
    fx.store.setDiagnosticsEnabled(OWNER, true);
    assert.equal(fx.store.isDiagnosticsEnabled(OWNER), true);
    assert.equal(fx.store.isDiagnosticsEnabled('another-owner'), false);
    assert.equal(JSON.parse(fs.readFileSync(`${fx.store.dir}/state.json`)).diagnostics[OWNER], true);
    const rows = fx.store.readAudit(OWNER);
    assert.deepEqual(rows.map((r) => r.tool), ['diagnostics_setting', 'chrome_ext_perf', 'chrome_ext_network', 'chrome_ext_console']);
    assert.ok(rows.every((r) => r.at && r.owner === OWNER && r.result));
    fs.appendFileSync(`${fx.store.dir}/audit.jsonl`, JSON.stringify({ owner: OWNER, file: 'old.pdf', result: 'ok' }) + '\n');
    assert.equal(fx.store.readAudit(OWNER)[0].file, 'old.pdf');
  } finally { await fx.close(); }
});

test('AC1/5: enabled commands enforce domain, tab, duration, timeout; errors and success audited', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    await openShopTab(fx, client);
    fx.store.setDiagnosticsEnabled(OWNER, true);
    client.respondWith((cmd) => cmd.name === 'network_capture'
      ? { ok: false, error: { code: 'E_OPTIONAL_PERMISSION', message: 'untrusted' } }
      : { ok: true, data: { entries: [] } });
    assert.equal((await fx.bridge.execute(ctxFor(), 'network_capture', { tabId: 7 })).error.code, 'E_OPTIONAL_PERMISSION');
    for (const name of commands) {
      assert.equal((await fx.bridge.execute(ctxFor(), name, { tabId: 99 })).error.code, 'E_NO_TAB');
      for (const duration_ms of [999, 30001, '5000', 1000.5]) {
        assert.equal((await fx.bridge.execute(ctxFor(), name, { tabId: 7, duration_ms })).error.code, 'E_INVALID_ARGS');
      }
    }
    await fx.bridge.execute(ctxFor(), 'console_capture', { tabId: 7 });
    assert.equal(client.seen.at(-1).timeoutMs, 10000);
    assert.equal(client.seen.at(-1).args.duration_ms, 5000);
    await fx.bridge.execute(ctxFor(), 'perf_metrics', { tabId: 7, duration_ms: 30000, timeoutMs: 1 });
    assert.equal(client.seen.at(-1).timeoutMs, 35000);
    fx.store.removeDomain(OWNER, 'shop.example.com');
    assert.equal((await fx.bridge.execute(ctxFor(), 'console_capture', { tabId: 7 })).error.code, 'E_DOMAIN_NOT_ALLOWED');
    assert.ok(fx.store.readAudit(OWNER).some((r) => r.tool === 'chrome_ext_console' && r.result === 'ok' && r.domain === 'shop.example.com' && r.chatId === 'chat-1'));
    for (const code of ['E_DEBUG_DISABLED', 'E_OPTIONAL_PERMISSION']) { assert.ok(ERROR_CODES.includes(code)); assert.ok(SAFE_MESSAGES[code]); }
  } finally { await fx.close(); }
});

test('setting revocation cancels the active diagnostic command and rechecks after authorization', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient(); await openShopTab(fx, client);
    fx.store.setDiagnosticsEnabled(OWNER, true);
    client.respondWith(() => null);
    const pending = fx.bridge.execute(ctxFor(), 'console_capture', { tabId: 7 });
    while (!client.seen?.some((c) => c.name === 'console_capture')) await new Promise((resolve) => setTimeout(resolve, 5));
    fx.bridge.setDiagnosticsEnabled(OWNER, false);
    assert.equal((await pending).error.code, 'E_DEBUG_DISABLED');
    fx.store.setDiagnosticsEnabled(OWNER, true);
    let authorizations = 0;
    const outcome = await fx.bridge.execute(ctxFor({ authorize: async () => { if (++authorizations === 2) fx.store.setDiagnosticsEnabled(OWNER, false); } }), 'perf_metrics', { tabId: 7 });
    assert.equal(outcome.error.code, 'E_DEBUG_DISABLED');
  } finally { await fx.close(); }
});

const event = () => {
  const listeners = new Set();
  return { listeners, addListener(fn, filter, extra) { assert.equal(extra, undefined); assert.equal(filter.tabId, 7); listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); }, fire(e) { for (const fn of listeners) fn(e); } };
};

test('AC2: network filters tabs, strips URL secrets and headers/bodies twice, bounds entries and nulls opaque sizes', () => {
  const api = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  const capture = startNetworkCapture(api, 7);
  api.onBeforeRequest.fire({ tabId: 8, requestId: 'foreign', url: 'https://other.example/secret' });
  const req = { tabId: 7, requestId: 'r', method: 'GET', type: 'fetch', timeStamp: 10, url: 'https://user:pass@cdn.example/a?token=secret#private', requestHeaders: ['secret'], requestBody: 'secret' };
  api.onBeforeRequest.fire(req);
  api.onCompleted.fire({ ...req, statusCode: 200, timeStamp: 35, fromCache: true });
  const ctx = { URL, location: { href: 'https://shop.example.com/', origin: 'https://shop.example.com' }, performance: { timeOrigin: 0, getEntriesByType: () => [{ name: req.url, startTime: 10, transferSize: 0, encodedBodySize: 0 }] } };
  const sizes = vm.runInNewContext(`(${resourceSizes.toString()})(requests, 0, 100)`, { ...ctx, requests: capture.requests() });
  const raw = capture.result(sizes);
  assert.equal(raw.entries.length, 1);
  assert.deepEqual(raw.entries[0], { method: 'GET', url: 'https://cdn.example/a', status: 200, type: 'fetch', duration_ms: 25, fromCache: true, error: '', transferSize: null, encodedBodySize: null });
  const clean = sanitizeResult('network_capture', { entries: [{ ...raw.entries[0], url: req.url, headers: ['secret'], body: 'secret' }] });
  assert.deepEqual(clean, raw);
  assert.ok(!JSON.stringify(clean).match(/secret|private|pass|headers|body/));
  for (let i = 0; i < 400; i++) api.onBeforeRequest.fire({ ...req, requestId: String(i) });
  assert.equal(capture.result().entries.length, 300);
  capture.stop(); assert.ok(Object.values(api).every((e) => e.listeners.size === 0));
});

function consolePage({ failListener = false } = {}) {
  const listeners = new Map(), timers = new Map(); let seq = 0;
  const original = Object.fromEntries(['error', 'warn', 'info', 'log'].map((level) => [level, () => {}]));
  const context = vm.createContext({ console: { ...original }, URL,
    setTimeout: (fn) => { timers.set(++seq, fn); return seq; }, clearTimeout: (id) => timers.delete(id),
    addEventListener: (type, fn) => { if (failListener) throw new Error('registration failed'); listeners.set(type, fn); }, removeEventListener: (type) => listeners.delete(type),
  });
  const call = (action = 'start') => vm.runInContext(`(${consoleCapture.toString()})('${action}', 'token', 1000)`, context);
  return { context, original, listeners, timers, call };
}

test('AC3: console only captures window logs, redacts URLs, caps text/count and restores on finish, error and fallback', () => {
  const p = consolePage();
  p.context.console.log('earlier'); p.call();
  p.context.console.warn('https://site.example/a?secret=yes#fragment');
  p.listeners.get('error')({ message: 'window error' });
  p.listeners.get('unhandledrejection')({ reason: 'rejected' });
  for (let i = 0; i < 210; i++) p.context.console.log('x'.repeat(600));
  const result = JSON.parse(JSON.stringify(p.call('finish')));
  assert.equal(result.entries.length, 200); assert.equal(result.entries[0].text, 'https://site.example/a');
  assert.equal(result.entries[1].text, 'window error'); assert.equal(result.entries[2].text, 'rejected');
  assert.equal(result.entries[3].text, '[redacted]');
  assert.deepEqual(p.context.console, p.original); assert.equal(p.listeners.size, 0); assert.equal(p.timers.size, 0);
  p.call(); [...p.timers.values()][0](); assert.deepEqual(p.context.console, p.original);
  const bad = consolePage({ failListener: true }); assert.throws(() => bad.call(), /registration failed/); assert.deepEqual(bad.context.console, bad.original);
  const sanitized = sanitizeResult('console_capture', { entries: [{ level: 'error', time: 1, text: 'https://a.example/x?secret=y#z' }] });
  assert.equal(sanitized.entries[0].text, 'https://a.example/x');
});

function measure(entries, interactionCount, { initialInteractions = 0 } = {}) {
  const observers = [], observed = [], timers = new Map();
  class Observer {
    static supportedEntryTypes = ['largest-contentful-paint', 'layout-shift', 'event', 'first-input', 'longtask'];
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(options) { this.type = options.type; observed.push(options); }
    takeRecords() { return entries.filter((e) => e.entryType === this.type); }
    disconnect() { this.disconnected = true; }
  }
  const performance = { interactionCount: initialInteractions, now: () => 100,
    getEntriesByType: () => [{ responseStart: 250, activationStart: 0, domContentLoadedEventEnd: 700, loadEventEnd: 900 }] };
  const ctx = vm.createContext({ PerformanceObserver: Observer, performance, setTimeout: (fn) => { timers.set(1, fn); return 1; }, clearTimeout: (id) => timers.delete(id) });
  vm.runInContext(`(${perfCapture.toString()})('start', 'token', 1000)`, ctx);
  performance.interactionCount = interactionCount;
  const result = JSON.parse(JSON.stringify(vm.runInContext(`(${perfCapture.toString()})('finish', 'token', 1000)`, ctx)));
  assert.ok(observers.every((o) => o.disconnected)); assert.equal(timers.size, 0);
  assert.ok(observed.every((o) => o.buffered)); assert.equal(observed.find((o) => o.type === 'event').durationThreshold, 16);
  return result;
}
const timing = (interactionId, duration, startTime = 200) => ({ entryType: 'event', interactionId, duration, startTime });

test('AC4: CLS session windows, grouped INP max, 120-interaction trimming, last LCP and long tasks', () => {
  const entries = [
    ...[[0, .1], [700, .2], [1800, .4], [2000, .2]].map(([startTime, value]) => ({ entryType: 'layout-shift', startTime, value })),
    { entryType: 'layout-shift', startTime: 1900, value: 9, hadRecentInput: true },
    timing(1, 200), timing(1, 500), timing(2, 400), timing(3, 300), timing(4, 20),
    { entryType: 'largest-contentful-paint', startTime: 300 }, { entryType: 'largest-contentful-paint', startTime: 950 },
    { entryType: 'longtask', duration: 90 }, { entryType: 'longtask', duration: 70 },
  ];
  const result = measure(entries, 120);
  assert.ok(Math.abs(result.cls - .6) < 1e-10); assert.equal(result.inp, 300); assert.equal(result.lcp, 950);
  assert.equal(result.longtask_count, 2); assert.equal(result.longtask_duration, 160); assert.equal(result.ttfb, 250);
  assert.equal(measure([timing(1, 80), timing(1, 160), timing(2, 120)], 2).inp, 160);
});

test('AC4: empty interactions, unavailable count and pre-window entries mark partial results', () => {
  assert.equal(measure([], 0).inp, null); assert.equal(measure([], 0).inp_reason, 'no_interaction');
  assert.equal(measure([timing(1, 50)], undefined).inp_partial, true);
  assert.equal(measure([timing(1, 50, 10)], 1).inp_partial, true);
  assert.equal(measure([], 2, { initialInteractions: 2 }).inp_partial, true);
  assert.equal(measure([timing(1, 50)], 1).inp_partial, false);
  assert.ok(!JSON.stringify(measure([], 0)).includes('url'));
});


function requestSizes(requests, entries, windowStart = 1000, windowEnd = 2000) {
  return JSON.parse(JSON.stringify(vm.runInNewContext(`(${resourceSizes.toString()})(requests, windowStart, windowEnd)`, {
    requests, windowStart, windowEnd, URL, location: { href: 'https://shop.example.com/', origin: 'https://shop.example.com' },
    performance: { timeOrigin: 1000, getEntriesByType: () => entries },
  })));
}

test('R2A1-F1: full URL and nearest window timing distinguish query variants and repeated requests without leaking URLs', () => {
  const api = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
  const capture = startNetworkCapture(api, 7);
  const url = 'https://shop.example.com/api/x?page=';
  for (const [requestId, page, timeStamp] of [['one', 1, 1100], ['two', 2, 1200], ['again', 1, 1300], ['missing', 1, 1400]]) {
    api.onBeforeRequest.fire({ tabId: 7, requestId, url: url + page, timeStamp, type: 'fetch', method: 'GET' });
  }
  const entries = [
    { name: url + 1, startTime: -100, transferSize: 999, encodedBodySize: 999 },
    { name: url + 1, startTime: 301, transferSize: 33, encodedBodySize: 3 },
    { name: url + 2, startTime: 201, transferSize: 22, encodedBodySize: 2 },
    { name: url + 1, startTime: 101, transferSize: 11, encodedBodySize: 1 },
    { name: url + 1, startTime: 1001, transferSize: 888, encodedBodySize: 888 },
  ];
  const sizes = requestSizes(capture.requests(), entries);
  assert.ok(!JSON.stringify(sizes).includes('page='), 'even the page return contains no URLs');
  const result = capture.result(sizes);
  assert.deepEqual(result.entries.map((e) => e.transferSize), [11, 22, 33, null]);
  assert.deepEqual(result.entries.map((e) => e.encodedBodySize), [1, 2, 3, null]);
  assert.ok(result.entries.every((e) => e.url === 'https://shop.example.com/api/x'));
  assert.ok(!JSON.stringify(result).match(/page=|requestUrl|requestId|started/));
  capture.stop();
});

test('R2A1-F1: a full resource timing buffer or an out-of-window entry yields null sizes', () => {
  const request = { requestId: 'r', url: 'https://shop.example.com/a?secret=1', started: 1200 };
  const stale = { name: request.url, startTime: -1, transferSize: 99, encodedBodySize: 90 };
  const full = Array.from({ length: 250 }, (_, i) => ({ ...stale, startTime: i }));
  for (const entries of [[stale], full]) {
    assert.deepEqual(requestSizes([request], entries), [{ requestId: 'r', transferSize: null, encodedBodySize: null }]);
  }
});

test('R2A1-F2: main-frame navigation and document replacement stop capture before recording; queued callbacks are inert', () => {
  for (const navigation of [{ type: 'main_frame' }, { type: 'fetch', frameId: 0, documentId: 'new-document' }]) {
    const api = { onBeforeRequest: event(), onCompleted: event(), onErrorOccurred: event() };
    let invalidated = 0;
    const capture = startNetworkCapture(api, 7, { documentId: 'original', onInvalidated: () => { invalidated++; } });
    const before = [...api.onBeforeRequest.listeners][0];
    const done = [...api.onCompleted.listeners][0];
    const request = { tabId: 7, requestId: 'r', url: 'https://shop.example.com/a', method: 'GET', type: 'fetch', timeStamp: 1100 };
    before(request);
    before({ ...request, requestId: 'navigation', ...navigation });
    assert.equal(invalidated, 1);
    assert.ok(Object.values(api).every((e) => e.listeners.size === 0));
    before({ ...request, requestId: 'after', url: 'https://unapproved.example/secret' });
    done({ ...request, timeStamp: 1200, statusCode: 200 });
    assert.equal(capture.result().entries.length, 1);
    assert.equal(capture.result().entries[0].status, null, 'queued completions cannot mutate the result after stop');
  }
});

test('O-F3: diagnostic audit preserves known authorization rejection codes and rethrows the original error', async () => {
  const fx = await createFixture();
  try {
    for (const code of ['E_DOMAIN_NOT_ALLOWED', 'E_DEBUG_DISABLED', 'UNKNOWN_CODE']) {
      const error = Object.assign(new Error('private rejection detail'), { code });
      await assert.rejects(fx.bridge.execute(ctxFor({ authorize: async () => { throw error; } }), 'console_capture', { tabId: 7 }), (thrown) => thrown === error);
      assert.equal(fx.store.readAudit(OWNER)[0].result, ERROR_CODES.includes(code) ? code : 'E_INTERNAL');
      assert.ok(!JSON.stringify(fx.store.readAudit(OWNER)).includes('private rejection detail'));
    }
  } finally { await fx.close(); }
});

test('O-F4: console hook and bridge redact WS(S), absolute and relative query/fragment URLs', () => {
  const text = 'wss://user:pass@socket.example/live?token=secret#frag ws://socket.example/p#secret /api/x?page=secret#frag ../api/y?secret=2 api/z#secret https://site.example/a?secret=3';
  const expected = 'wss://socket.example/live ws://socket.example/p /api/x ../api/y api/z https://site.example/a';
  const page = consolePage(); page.call(); page.context.console.log(text);
  assert.equal(page.call('finish').entries[0].text, expected);
  assert.equal(sanitizeResult('console_capture', { entries: [{ level: 'log', text }] }).entries[0].text, expected);
});

// Run the serialized MAIN-world function, not an imported helper stub.
test('R1A1-F1: console hook redacts free-text credentials before storing entries', async () => {
  const { consoleSecretVectors, consoleArgumentVectors } = await import('./helpers/chrome-ext-console-secrets.js');
  for (const [text, expected] of [...consoleSecretVectors, ...consoleArgumentVectors.map(([args, expected]) => [args.join(' '), expected])]) {
    const page = consolePage(); page.call(); page.context.console.log(text);
    assert.equal(page.context.__cretliConsoleCapture.finish().entries[0].text, expected, text);
  }
  for (const [args, expected] of consoleArgumentVectors) {
    const page = consolePage(); page.call(); page.context.console.log(...args);
    assert.equal(page.call('finish').entries[0].text, expected);
  }
  const page = consolePage(); page.call();
  vm.runInContext(`console.error(new Error('password=messageSecret'))`, page.context);
  page.listeners.get('unhandledrejection')({ reason: 'token=rejectionSecret' });
  const result = JSON.stringify(page.call('finish'));
  assert.ok(!/messageSecret|rejectionSecret/.test(result));
});

test('R1A1-F1: console hook bounds oversized and adversarial input', () => {
  const started = performance.now();
  for (const text of ['a-'.repeat(8000) + ':', 'password="' + '\\'.repeat(16000), 'password="' + 'a '.repeat(8000), 'x'.repeat(1_000_000)]) {
    const page = consolePage(); page.call(); page.context.console.log(text);
    assert.ok(page.call('finish').entries[0].text.length <= 500);
  }
  assert.ok(performance.now() - started < 2000);
});

test('R1A1-F1: sensitive key arguments redact the next argument entirely before joining', () => {
  for (const [key, value] of [
    ['password', 'two words secret'], ['token:', 'two words secret'],
    ['Authorization', 'Bearer x'], ['client_secret =', 'first\nsecond; third'],
    ['password', { toString() { throw new Error('must not inspect'); } }],
  ]) {
    const page = consolePage(); page.call(); page.context.console.log(key, value, 'count=3');
    assert.equal(page.call('finish').entries[0].text, `${key} [redacted] count=3`);
  }
});
