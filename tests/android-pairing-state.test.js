import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AndroidPairingState,
  pairingErrorInfo,
  pairingRemaining,
  parseSafeQrSvg,
} from '../app_front/features/devices/androidPairingState.js';
import { createAndroidLabApi } from '../app_front/core/api/androidLab.js';
import { fleetTile } from '../app_front/features/devices/androidLabModel.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

function lookupKey(dict, key) {
  return key.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), dict);
}

function makeFakeTimers() {
  let nextId = 1;
  /** @type {Map<number, { fn: () => void, ms: number }>} */
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async flush() {
      const pending = [...timers.values()];
      timers.clear();
      for (const entry of pending) {
        entry.fn();
      }
      await Promise.resolve();
      await Promise.resolve();
    },
    count() { return timers.size; },
  };
}

function makeSession(overrides = {}) {
  return {
    id: 'sess-1',
    mode: 'code',
    state: 'waiting-input',
    errorCode: null,
    host: null,
    device: null,
    warnings: [],
    createdAt: '2026-12-05T20:00:00.000Z',
    updatedAt: '2026-12-05T20:00:00.000Z',
    expiresAt: '2026-12-05T20:03:00.000Z',
    ...overrides,
  };
}

test('code mode transitions through polling to done, clears code on submit, and invokes onPaired once', async () => {
  const timers = makeFakeTimers();
  const pairedDevices = [];
  let resolvePair;
  const pollStates = ['pairing', 'connecting', 'switching-tcp', 'registering'];
  const calls = [];
  const fakeApi = {
    createPairing: async (mode) => { calls.push(['create', mode]); return { ok: true, session: makeSession({ mode }) }; },
    submitPairingCode: (id, body) => {
      calls.push(['pair', id, body]);
      return new Promise((resolve) => { resolvePair = resolve; });
    },
    getPairing: async (id) => {
      calls.push(['get', id]);
      const next = pollStates.shift() || 'registering';
      return { ok: true, session: makeSession({ id, state: next }) };
    },
    cancelPairing: async (id) => { calls.push(['cancel', id]); return { ok: true }; },
  };

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    onPaired: (d) => pairedDevices.push(d),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => Date.parse('2026-12-05T20:00:30.000Z'),
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  assert.equal(vm.open, true);
  assert.equal(vm.mode, 'code');

  vm.host = '192.168.1.50';
  vm.pairPort = '37123';
  vm.code = '654321';
  vm.connectPort = '41234';

  const submitPromise = vm.submitCode();
  // Code must be cleared from state immediately upon submit, before the request finishes.
  assert.equal(vm.code, '');

  // Let createPairing resolve and schedule polling while POST /:id/pair is in flight.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(timers.count(), 1);

  await timers.flush();
  assert.equal(vm.session?.state, 'pairing');
  await timers.flush();
  assert.equal(vm.session?.state, 'connecting');
  await timers.flush();
  assert.equal(vm.session?.state, 'switching-tcp');
  await timers.flush();
  assert.equal(vm.session?.state, 'registering');

  const device = { id: 'dev-1', name: 'Pixel 9', host: '192.168.1.50', port: 5555, personal: true, testPool: false };
  resolvePair({ ok: true, session: makeSession({ state: 'done', device }) });
  await submitPromise;

  assert.equal(vm.session?.state, 'done');
  assert.equal(vm.code, '');
  assert.equal(vm.busy, false);
  assert.equal(timers.count(), 0);
  assert.deepEqual(pairedDevices, [device]);
  assert.deepEqual(calls[1], ['pair', 'sess-1', { host: '192.168.1.50', pairPort: 37123, code: '654321', connectPort: 41234 }]);
});

test('code is cleared on validation error, server error, and wizard close (cancel DELETE)', async () => {
  const timers = makeFakeTimers();
  const cancelled = [];
  const fakeApi = {
    createPairing: async () => ({ ok: true, session: makeSession({ id: 'sess-err' }) }),
    submitPairingCode: async () => {
      throw Object.assign(new Error('pair-failed'), { code: 'pair-failed', status: 400 });
    },
    getPairing: async () => ({ ok: true, session: makeSession({ id: 'sess-err', state: 'pairing' }) }),
    cancelPairing: async (id) => { cancelled.push(id); return { ok: true }; },
  };
  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();

  // Validation error clears code.
  vm.host = '192.168.1.50';
  vm.pairPort = '37123';
  vm.code = '12345'; // Invalid: 5 digits.
  await vm.submitCode();
  assert.equal(vm.code, '');
  assert.equal(vm.errorCode, 'invalid-pairing-code');

  // Server error clears code.
  vm.code = '123456';
  await vm.submitCode();
  assert.equal(vm.code, '');
  assert.equal(vm.errorCode, 'pair-failed');
  assert.equal(timers.count(), 0);

  // Close clears code and sends DELETE for active non-terminal session.
  vm.code = '999999';
  vm.close();
  assert.equal(vm.open, false);
  assert.equal(vm.code, '');
  assert.equal(vm.qrSvg, '');
  assert.deepEqual(cancelled, ['sess-err']);
});

test('paired-needs-connect-port continues with /connect without re-entering code', async () => {
  const timers = makeFakeTimers();
  const connectCalls = [];
  const pairedDevices = [];
  const device = { id: 'dev-2', name: 'Tab S9', host: '10.0.0.8', port: 5555, personal: true, testPool: false };
  const fakeApi = {
    createPairing: async () => ({ ok: true, session: makeSession({ id: 'sess-cont' }) }),
    submitPairingCode: async () => ({ ok: true, session: makeSession({ id: 'sess-cont', state: 'paired-needs-connect-port', host: '10.0.0.8' }) }),
    connectPairing: async (id, connectPort) => {
      connectCalls.push({ id, connectPort });
      return { ok: true, session: makeSession({ id, state: 'done', host: '10.0.0.8', device }) };
    },
    getPairing: async () => ({ ok: true, session: makeSession({ id: 'sess-cont', state: 'connecting' }) }),
    cancelPairing: async () => ({ ok: true }),
  };

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    onPaired: (d) => pairedDevices.push(d),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  vm.host = '10.0.0.8';
  vm.pairPort = '37111';
  vm.code = '112233';
  await vm.submitCode();

  assert.equal(vm.session?.state, 'paired-needs-connect-port');
  assert.equal(vm.code, '');
  assert.equal(timers.count(), 0);

  // Connect without code.
  vm.connectPort = '42999';
  await vm.submitConnectPort();

  assert.deepEqual(connectCalls, [{ id: 'sess-cont', connectPort: 42999 }]);
  assert.equal(vm.session?.state, 'done');
  assert.deepEqual(pairedDevices, [device]);
});

test('QR mdns-unavailable sets error without qrSvg and switches cleanly to code mode', async () => {
  const timers = makeFakeTimers();
  const fakeApi = {
    createPairing: async (mode) => {
      if (mode === 'qr') {
        return { ok: true, session: makeSession({ id: 'sess-mdns', mode: 'qr', state: 'failed', errorCode: 'mdns-unavailable' }) };
      }
      return { ok: true, session: makeSession({ id: 'sess-code', mode: 'code' }) };
    },
    cancelPairing: async () => ({ ok: true }),
  };

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  await vm.switchMode('qr');

  assert.equal(vm.mode, 'qr');
  assert.equal(vm.session?.state, 'failed');
  assert.equal(vm.errorCode, 'mdns-unavailable');
  assert.equal(vm.qrSvg, '');
  assert.equal(timers.count(), 0);
  assert.equal(pairingErrorInfo(vm.errorCode)?.showMdnsHelp, true);
  assert.equal(pairingErrorInfo(vm.errorCode)?.showUseCode, true);

  // Switching to code mode clears the error and keeps qrSvg empty.
  await vm.switchMode('code');
  assert.equal(vm.mode, 'code');
  assert.equal(vm.errorCode, '');
  assert.equal(vm.qrSvg, '');
});

test('QR SVG is held only while waiting-scan and cleared on expiry, scan transition, and close', async () => {
  const timers = makeFakeTimers();
  let nowMs = Date.parse('2026-12-05T20:00:00.000Z');
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>';
  let pollState = 'waiting-scan';
  const fakeApi = {
    createPairing: async () => ({
      ok: true,
      session: makeSession({ id: 'sess-qr', mode: 'qr', state: 'waiting-scan', expiresAt: '2026-12-05T20:03:00.000Z' }),
      qrSvg: svg,
    }),
    getPairing: async () => ({
      ok: true,
      session: makeSession({ id: 'sess-qr', mode: 'qr', state: pollState, expiresAt: '2026-12-05T20:03:00.000Z' }),
    }),
    cancelPairing: async () => ({ ok: true }),
  };

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => nowMs,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  await vm.switchMode('qr');

  assert.equal(vm.qrSvg, svg);
  assert.equal(pairingRemaining(vm.session?.expiresAt, nowMs)?.label, '3:00');

  // Local expiry tick clears SVG immediately.
  nowMs = Date.parse('2026-12-05T20:03:01.000Z');
  vm.tick();
  assert.equal(vm.qrSvg, '');

  // Fresh QR session clears SVG when server advances from waiting-scan to pairing.
  nowMs = Date.parse('2026-12-05T20:00:00.000Z');
  await vm.retry();
  assert.equal(vm.qrSvg, svg);
  pollState = 'pairing';
  await timers.flush();
  assert.equal(vm.session?.state, 'pairing');
  assert.equal(vm.qrSvg, '');
});

test('stale responses are dropped when workspace changes mid-request', async () => {
  const timers = makeFakeTimers();
  let resolveWsACreate;
  const cancelled = [];
  const vm = new AndroidPairingState({
    createApi: ({ workspaceFolder }) => /** @type {any} */ ({
      createPairing: () => {
        if (workspaceFolder === '/ws/a') {
          return new Promise((resolve) => { resolveWsACreate = resolve; });
        }
        return Promise.resolve({ ok: true, session: makeSession({ id: 'sess-b', mode: 'qr', state: 'waiting-scan' }), qrSvg: '<svg/>' });
      },
      cancelPairing: async (id) => { cancelled.push({ workspaceFolder, id }); return { ok: true }; },
    }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  const qrPromise = vm.switchMode('qr');

  // Workspace switches before /ws/a response arrives.
  vm.setWorkspace('/ws/b');
  assert.equal(vm.open, false);
  assert.equal(vm.session, null);
  assert.equal(vm.qrSvg, '');

  // Late response from /ws/a must be ignored completely.
  resolveWsACreate({
    ok: true,
    session: makeSession({ id: 'sess-a', mode: 'qr', state: 'waiting-scan' }),
    qrSvg: '<svg>stale</svg>',
  });
  await qrPromise;

  assert.equal(vm.workspace, '/ws/b');
  assert.equal(vm.session, null);
  assert.equal(vm.qrSvg, '');
  assert.equal(timers.count(), 0);
  // Stale createPairing response must cancel the leaked session on the original workspace.
  assert.deepEqual(cancelled, [{ workspaceFolder: '/ws/a', id: 'sess-a' }]);
});

test('close and dispose during in-flight createPairing cancel the created session (QR and code)', async () => {
  const timers = makeFakeTimers();
  /** @type {Array<{ mode: string, id: string }>} */
  const cancelled = [];
  /** @type {Array<(val: any) => void>} */
  const resolvers = [];
  let seq = 0;

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ ({
      createPairing: (mode) => new Promise((resolve) => {
        const id = `sess-inflight-${++seq}`;
        resolvers.push(() => resolve({
          ok: true,
          session: makeSession({ id, mode, state: mode === 'qr' ? 'waiting-scan' : 'waiting-input' }),
          ...(mode === 'qr' ? { qrSvg: '<svg/>' } : {}),
        }));
      }),
      cancelPairing: async (id) => { cancelled.push({ mode: id, id }); return { ok: true }; },
    }),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');

  // 1. close() during in-flight QR createPairing
  vm.openWizard();
  const qrPromise = vm.switchMode('qr');
  vm.close();
  resolvers.shift()();
  await qrPromise;
  assert.deepEqual(cancelled.map((c) => c.id), ['sess-inflight-1']);

  // 2. close() during in-flight code createPairing
  vm.openWizard();
  vm.host = '192.168.1.50';
  vm.pairPort = '37123';
  vm.code = '123456';
  const codePromise = vm.submitCode();
  vm.close();
  resolvers.shift()();
  await codePromise;
  assert.deepEqual(cancelled.map((c) => c.id), ['sess-inflight-1', 'sess-inflight-2']);

  // 3. dispose() during in-flight QR createPairing
  vm.openWizard();
  const disposePromise = vm.switchMode('qr');
  vm.dispose();
  resolvers.shift()();
  await disposePromise;
  assert.deepEqual(cancelled.map((c) => c.id), ['sess-inflight-1', 'sess-inflight-2', 'sess-inflight-3']);
  assert.equal(timers.count(), 0);
});

test('delayed in-flight poll GET cannot regress terminal done or paired-needs-connect-port nor restart polling', async () => {
  const timers = makeFakeTimers();
  const pairedDevices = [];
  let resolvePair;
  let resolvePollGet;
  const fakeApi = {
    createPairing: async () => ({ ok: true, session: makeSession({ id: 'sess-race' }) }),
    submitPairingCode: () => new Promise((resolve) => { resolvePair = resolve; }),
    getPairing: () => new Promise((resolve) => { resolvePollGet = resolve; }),
    cancelPairing: async () => ({ ok: true }),
  };

  const vm = new AndroidPairingState({
    createApi: () => /** @type {any} */ (fakeApi),
    onPaired: (d) => pairedDevices.push(d),
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  vm.setWorkspace('/ws/a');
  vm.openWizard();
  vm.host = '192.168.1.50';
  vm.pairPort = '37123';
  vm.code = '654321';

  const submitPromise = vm.submitCode();
  await Promise.resolve();
  await Promise.resolve();

  // Trigger poll timer so GET /pairing/:id is in flight while POST /pair is still running.
  assert.equal(timers.count(), 1);
  await timers.flush();
  assert.equal(typeof resolvePollGet, 'function');

  // POST /pair resolves first with terminal `done`.
  const device = { id: 'dev-race', name: 'Pixel Race', host: '192.168.1.50', port: 5555, personal: true, testPool: false };
  resolvePair({ ok: true, session: makeSession({ id: 'sess-race', state: 'done', device }) });
  await submitPromise;
  assert.equal(vm.session?.state, 'done');
  assert.equal(timers.count(), 0);
  assert.equal(pairedDevices.length, 1);

  // Stale in-flight GET resolves late with older `registering` state.
  resolvePollGet({ ok: true, session: makeSession({ id: 'sess-race', state: 'registering' }) });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(vm.session?.state, 'done');
  assert.equal(timers.count(), 0);
  assert.equal(pairedDevices.length, 1);

  // Direct applySession regression guard: paired-needs-connect-port cannot be regressed to pairing.
  vm.openWizard();
  const gen = vm.generation;
  vm.applySession(makeSession({ id: 'sess-rank', state: 'paired-needs-connect-port' }), gen);
  assert.equal(vm.session?.state, 'paired-needs-connect-port');
  assert.equal(timers.count(), 0);
  vm.applySession(makeSession({ id: 'sess-rank', state: 'pairing' }), gen);
  assert.equal(vm.session?.state, 'paired-needs-connect-port');
  assert.equal(timers.count(), 0);
});

test('parseSafeQrSvg rebuilds allowlisted SVG elements/attrs only and strips hostile payloads', () => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';

  function makeMockNode(localName, { namespaceURI = SVG_NS, attrs = [], children = [] } = {}) {
    return {
      localName,
      tagName: localName,
      namespaceURI,
      attributes: attrs.map(([name, value, ns = null]) => ({ name, value, namespaceURI: ns })),
      children,
    };
  }

  function makeMockDoc() {
    return {
      createElementNS(ns, tag) {
        const attrs = new Map();
        const children = [];
        return {
          namespaceURI: ns,
          tagName: tag,
          localName: tag,
          attrs,
          children,
          setAttribute(k, v) { attrs.set(k, String(v)); },
          getAttribute(k) { return attrs.get(k) ?? null; },
          appendChild(child) { children.push(child); return child; },
        };
      },
    };
  }

  const hostileRoot = makeMockNode('svg', {
    attrs: [
      ['xmlns', SVG_NS],
      ['viewBox', '0 0 29 29'],
      ['shape-rendering', 'crispEdges'],
      ['onload', 'window.__qrXss=1'],
      ['style', 'background:url(http://evil.invalid/bg)'],
      ['onclick', 'alert(1)'],
    ],
    children: [
      makeMockNode('script', { children: [] }),
      makeMockNode('style', { children: [] }),
      makeMockNode('feImage', { attrs: [['href', 'http://evil.invalid/img.png']] }),
      makeMockNode('a', {
        attrs: [['href', 'javascript:alert(1)']],
        children: [makeMockNode('rect', { attrs: [['width', '5'], ['height', '5'], ['fill', '#000']] })],
      }),
      makeMockNode('use', { attrs: [['href', 'http://evil.invalid/a.svg#x'], ['xlink:href', 'http://evil.invalid/b.svg#y', XLINK_NS]] }),
      makeMockNode('g', {
        attrs: [['fill', '#000'], ['onmouseover', 'alert(2)']],
        children: [
          makeMockNode('rect', { attrs: [['width', '29'], ['height', '29'], ['fill', '#fff'], ['onclick', 'alert(3)']] }),
          makeMockNode('rect', { attrs: [['width', '10'], ['height', '10'], ['fill', 'url(http://evil.invalid/p)']] }),
          makeMockNode('path', { attrs: [['d', 'M4,4h7v1h-7z'], ['fill', 'currentColor'], ['style', 'fill:url(http://evil.invalid/s)']] }),
        ],
      }),
    ],
  });

  class FakeDOMParser {
    parseFromString(text) {
      if (text === '<broken') {
        return {
          documentElement: makeMockNode('svg'),
          getElementsByTagName: (tag) => (tag === 'parsererror' ? [{}] : []),
        };
      }
      if (text === '<div/>') {
        return { documentElement: makeMockNode('div'), getElementsByTagName: () => [] };
      }
      return { documentElement: hostileRoot, getElementsByTagName: () => [] };
    }
  }

  const doc = makeMockDoc();
  const safe = /** @type {any} */ (parseSafeQrSvg('<svg/>', {
    ariaLabel: 'QR',
    DOMParserImpl: /** @type {any} */ (FakeDOMParser),
    doc: /** @type {any} */ (doc),
  }));

  assert.ok(safe);
  assert.equal(safe.tagName, 'svg');
  assert.equal(safe.namespaceURI, SVG_NS);
  assert.equal(safe.getAttribute('viewBox'), '0 0 29 29');
  assert.equal(safe.getAttribute('shape-rendering'), 'crispEdges');
  assert.equal(safe.getAttribute('role'), 'img');
  assert.equal(safe.getAttribute('aria-label'), 'QR');
  assert.equal(safe.getAttribute('onload'), null);
  assert.equal(safe.getAttribute('onclick'), null);
  assert.equal(safe.getAttribute('style'), null);

  // Only the <g> child survives; script, style, feImage, a (and its subtree), and use are dropped.
  assert.deepEqual(safe.children.map((c) => c.tagName), ['g']);
  const g = safe.children[0];
  assert.equal(g.getAttribute('onmouseover'), null);
  assert.equal(g.getAttribute('fill'), '#000');
  assert.deepEqual(g.children.map((c) => c.tagName), ['rect', 'rect', 'path']);

  const [bgRect, urlFillRect, qrPath] = g.children;
  assert.equal(bgRect.getAttribute('fill'), '#fff');
  assert.equal(bgRect.getAttribute('onclick'), null);
  assert.equal(urlFillRect.getAttribute('fill'), null);
  assert.equal(qrPath.getAttribute('d'), 'M4,4h7v1h-7z');
  assert.equal(qrPath.getAttribute('fill'), 'currentColor');
  assert.equal(qrPath.getAttribute('style'), null);

  // Rejects parsererror and non-svg roots.
  assert.equal(parseSafeQrSvg('<broken', { DOMParserImpl: /** @type {any} */ (FakeDOMParser), doc: /** @type {any} */ (doc) }), null);
  assert.equal(parseSafeQrSvg('<div/>', { DOMParserImpl: /** @type {any} */ (FakeDOMParser), doc: /** @type {any} */ (doc) }), null);
});

test('all pairing error codes and pairing lease badge map to valid en/pl i18n keys', () => {
  const codes = [
    'mdns-unavailable', 'qr-timeout', 'device-busy', 'device-registered-elsewhere',
    'tcpip-switch-failed', 'pair-failed', 'connect-failed', 'registration-failed',
    'expired', 'pairing-session-expired', 'pairing-address-busy', 'too-many-pairing-sessions',
    'invalid-pairing-code', 'invalid-port', 'invalid-host', 'host-required', 'internal-error', 'unknown-code',
  ];
  for (const code of codes) {
    const info = pairingErrorInfo(code);
    assert.ok(info, code);
    assert.equal(typeof lookupKey(en, info.key), 'string', `en missing ${info.key}`);
    assert.equal(typeof lookupKey(pl, info.key), 'string', `pl missing ${info.key}`);
  }

  const pairingRow = fleetTile({
    serial: '10.0.0.5:5555',
    connected: true,
    kind: 'registered',
    device: { id: 'd1', name: 'Pixel', testPool: false, personal: true },
    lease: { ownerType: 'pairing', owner: 'pairing:abc' },
  }, Date.now());
  assert.equal(pairingRow.lease?.key, 'androidLab.leasePairing');
  assert.equal(lookupKey(en, pairingRow.lease.key), 'Pairing in progress');
  assert.equal(lookupKey(pl, pairingRow.lease.key), 'Parowanie w toku');

  const liveRow = fleetTile({
    serial: '10.0.0.6:5555',
    connected: true,
    kind: 'registered',
    device: { id: 'd2', name: 'Tab', testPool: true, personal: false },
    lease: { ownerType: 'live', owner: 'live:xyz' },
  }, Date.now());
  assert.equal(liveRow.lease?.key, 'androidLab.lease');
  assert.deepEqual(liveRow.lease?.params, { owner: 'live' });
});

test('createAndroidLabApi pairing methods scope every call to workspaceFolder', async () => {
  const requests = [];
  const fakeFetch = async (url, opts) => {
    requests.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined, cache: opts.cache });
    return /** @type {any} */ ({ ok: true, status: 200, json: async () => ({ ok: true, session: makeSession() }) });
  };
  const api = createAndroidLabApi({ workspaceFolder: '/ws/app' }, /** @type {any} */ (fakeFetch));
  await api.createPairing('code');
  await api.getPairing('s1');
  await api.submitPairingCode('s1', { host: '10.0.0.1', pairPort: 37000, code: '123456' });
  await api.connectPairing('s1', 41000);
  await api.cancelPairing('s1');

  assert.deepEqual(requests.map((r) => [r.method, r.url]), [
    ['POST', '/api/devices/android/pairing?workspaceFolder=%2Fws%2Fapp'],
    ['GET', '/api/devices/android/pairing/s1?workspaceFolder=%2Fws%2Fapp'],
    ['POST', '/api/devices/android/pairing/s1/pair?workspaceFolder=%2Fws%2Fapp'],
    ['POST', '/api/devices/android/pairing/s1/connect?workspaceFolder=%2Fws%2Fapp'],
    ['DELETE', '/api/devices/android/pairing/s1?workspaceFolder=%2Fws%2Fapp'],
  ]);
  assert.ok(requests.every((r) => r.cache === 'no-store'));
});
