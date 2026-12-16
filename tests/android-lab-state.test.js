import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidLabState } from '../app_front/features/devices/androidLabState.js';
import { createAndroidLabApi } from '../app_front/core/api/androidLab.js';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const FLEET = [
  { serial: 'emulator-5554', kind: 'emulator', connected: true },
  { serial: 'a:5555', kind: 'registered', connected: true, device: { id: 'a', testPool: true, personal: false } },
  { serial: 'b:5555', kind: 'registered', connected: true, device: { id: 'b', testPool: true, personal: true }, releaseUntil: null },
];
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
const fail = (code, body = {}) => Object.assign(new Error(code), { code, status: 409, body: { ok: false, error: code, ...body } });

/** Fake API per workspace; every method can be overridden by a test. */
function harness(overrides = {}) {
  const calls = [], timers = [], revoked = [];
  const apis = {};
  const state = new AndroidLabState({
    now: () => NOW,
    setTimer: (fn) => { timers.push(fn); return timers.length; },
    clearTimer: () => {},
    urls: { createObjectURL: () => `blob:${calls.length}`, revokeObjectURL: (u) => revoked.push(u) },
    createApi: ({ workspaceFolder }) => {
      const api = {
        fleet: async () => ({ devices: FLEET }),
        suites: async () => ({ configPath: '.cretli/android-test.json', suites: [{ name: 'smoke', type: 'smoke' }, { name: 'flow', type: 'flow' }] }),
        runs: async () => ({ runs: [] }),
        compare: async () => ({ ok: true, rows: [] }),
        run: async (id) => ({ run: { id, status: 'completed', devices: [] } }),
        startRun: async (input) => ({ run: { id: 'run-1', suite: input.suite, status: 'building', devices: [] } }),
        cancel: async (id) => ({ run: { id, status: 'cancelled' } }),
        release: async () => ({}), revoke: async () => ({}), patchDevice: async () => ({}), adoptDevice: async () => ({ ok: true }), refreshFacts: async () => ({}), reconnect: async () => ({ results: [] }),
        thumbnail: async () => new Blob(['png']),
        artifactUrl: (runId, key, name) => `/a/${runId}/${key}/${name}?ws=${workspaceFolder}`,
        ...(overrides[workspaceFolder] || {}),
      };
      for (const [name, fn] of Object.entries(api)) if (typeof fn === 'function') api[name] = (...args) => { calls.push({ ws: workspaceFolder, name, args }); return fn(...args); };
      apis[workspaceFolder] = api;
      return api;
    },
  });
  return { state, calls, timers, revoked, apis };
}

test('workspace load fills fleet, suites, history and the default pool selection', async () => {
  const { state, calls } = harness();
  await state.setWorkspace('/p1');
  assert.equal(state.fleetLoaded, true);
  assert.deepEqual(state.selected, ['emulator-5554', 'a'], 'a personal device without a window is not preselected');
  assert.equal(state.suite, 'smoke');
  assert.deepEqual(calls.map((c) => c.name).sort(), ['fleet', 'runs', 'suites']);
  state.toggleDevice('b'); state.toggleDevice('emulator-5554');
  await state.loadFleet();
  assert.deepEqual(state.selected, ['a', 'b'], 'a manual selection survives a fleet reload');
});

test('start snapshots the selected module and devices before consent; later context changes do not rewrite it', async () => {
  const starts = [];
  const { state } = harness({ '/p': {
    moduleContext: async () => ({ ok: true, module: { id: 'android', name: 'Android' }, identity: { workspaceId: 'ws', moduleId: 'android' }, resolvedPath: '/p/android', availableModules: [{ id: 'android', name: 'Android' }, { id: 'web', name: 'Web' }] }),
    startRun: async (input) => { starts.push(input); return { run: { id: 'run-target', suite: input.suite, status: 'building', devices: [], operationTarget: input.operationTarget } }; },
  } });
  await state.setWorkspace('/p');
  await state.start();
  assert.equal(starts[0].operationTarget.moduleId, 'android');
  assert.equal(starts[0].operationTarget.path, '/p/android');
  assert.deepEqual(starts[0].operationTarget.deviceIds, ['emulator-5554', 'a']);
  const frozen = starts[0].operationTarget;
  state.moduleContext = { ...state.moduleContext, module: { id: 'web', name: 'Web' }, resolvedPath: '/p/web' };
  assert.equal(frozen.path, '/p/android');
  assert.equal(frozen.moduleId, 'android');
});

test('responses of the previous workspace are dropped after a switch', async () => {
  const slowFleet = deferred(), slowRun = deferred(), slowThumb = deferred();
  const { state, revoked } = harness({ '/old': { fleet: () => slowFleet.promise, thumbnail: () => slowThumb.promise } });
  const loading = state.setWorkspace('/old');
  const thumb = state.thumbnail('a:5555');
  state.run = { id: 'r-old', status: 'running', devices: [] };
  state.api.run = () => slowRun.promise;
  const poll = state.poll(state.generation, 'r-old');
  await state.setWorkspace('/new');
  slowFleet.resolve({ devices: [{ serial: 'stale', kind: 'emulator', connected: true }] });
  slowRun.resolve({ run: { id: 'r-old', status: 'completed', devices: [{ key: 'stale' }] } });
  slowThumb.resolve(new Blob(['x']));
  await Promise.all([loading, poll, thumb]);
  assert.equal(state.workspace, '/new');
  assert.deepEqual(state.fleet.map((r) => r.serial), FLEET.map((r) => r.serial));
  assert.equal(state.run, null);
  assert.equal(state.thumbs.size, 0);
  assert.deepEqual(revoked, []);
  // A failure of the old workspace does not leak either.
  const late = deferred();
  const { state: other } = harness({ '/x': { runs: () => late.promise } });
  const pending = other.setWorkspace('/x');
  await other.setWorkspace('/y');
  late.reject(fail('boom'));
  await pending;
  assert.equal(other.runError, '');
});

test('consent-required keeps the request; "allow and run" repeats it with the hash and polls to the end', async () => {
  const starts = [];
  let polls = 0;
  const { state, timers, calls } = harness({ '/p': {
    startRun: async (input) => {
      starts.push(input);
      if (!input.consent) throw fail('consent-required', { consent: { workspace: '/p', configPath: '.cretli/android-test.json', hash: 'abc123', commands: ['./gradlew assembleDebug'], suite: input.suite, devices: input.devices } });
      return { run: { id: 'run-1', suite: input.suite, status: 'building', devices: [] } };
    },
    run: async (id) => ({ run: { id, suite: 'smoke', status: ++polls < 2 ? 'running' : 'completed', devices: [{ key: 'a', deviceId: 'a', status: polls < 2 ? 'running' : 'failed' }] } }),
  } });
  await state.setWorkspace('/p');
  assert.equal(await state.start(), 'consent');
  assert.equal(state.consent.presentation.hash, 'abc123');
  assert.equal(state.run, null);
  assert.equal(await state.approveConsent(), 'started');
  assert.deepEqual(starts[1], { suite: 'smoke', devices: ['emulator-5554', 'a'], consent: { hash: 'abc123' } });
  assert.equal(state.consent, null);
  assert.equal(state.run.id, 'run-1');
  assert.equal(timers.length, 1, 'an active run schedules a poll');
  timers.shift()(); await new Promise((r) => setImmediate(r));
  assert.equal(state.run.status, 'running');
  assert.equal(state.run.devices[0].status, 'running', 'the real runner marks an assigned device running (R1A1-F1)');
  timers.shift()(); await new Promise((r) => setImmediate(r)); await new Promise((r) => setImmediate(r));
  assert.equal(state.run.status, 'completed');
  assert.equal(timers.length, 0, 'polling stops when the run finished');
  assert.ok(calls.filter((c) => c.name === 'runs').length >= 2, 'history reloads after the run');
  state.dismissConsent();
});

test('dismissing consent and other start errors leave no run', async () => {
  const { state } = harness({ '/p': { startRun: async () => { throw fail('unknown-suite'); } } });
  await state.setWorkspace('/p');
  assert.equal(await state.start(), null);
  assert.equal(state.runError, 'unknown-suite');
  state.selected = [];
  assert.equal(await state.start(), null);
  assert.equal(state.runError, 'devices-required');
});

test('retry repeats the suite only on failed devices', async () => {
  const { state, calls } = harness();
  await state.setWorkspace('/p');
  state.run = { id: 'r', suite: 'flow', status: 'completed', devices: [
    { key: 'a', deviceId: 'a', status: 'failed' }, { key: 'b', deviceId: 'b', status: 'passed' },
    { key: 'c', deviceId: 'c', status: 'rejected', reason: 'device-in-human-use' }, { key: 'e', serial: 'emulator-5554', status: 'crash' },
    { key: 'm', deviceId: 'm', status: 'skipped-manual' },
  ] };
  await state.retryFailed();
  const start = calls.find((c) => c.name === 'startRun');
  assert.deepEqual(start.args[0], { suite: 'flow', devices: ['a', 'emulator-5554'] });
  state.run = { id: 'r2', suite: 'flow', status: 'completed', devices: [{ key: 'b', deviceId: 'b', status: 'passed' }] };
  assert.equal(await state.retryFailed(), null);
});

test('release, take back and profile edits reload the fleet; failures are shown per device', async () => {
  const { state, calls } = harness({ '/p': { release: async () => { throw fail('invalid-release-minutes'); } } });
  await state.setWorkspace('/p');
  await state.release('b', 30);
  assert.deepEqual(state.deviceError, { id: 'b', code: 'invalid-release-minutes' });
  await state.revoke('b');
  await state.releasePermanent('b');
  await state.patchDevice('a', { testPool: false, usedByMe: true });
  assert.equal(state.deviceError, null);
  assert.deepEqual(calls.filter((c) => ['release', 'revoke', 'patchDevice'].includes(c.name)).map((c) => [c.name, ...c.args]), [
    ['release', 'b', 30], ['revoke', 'b'], ['release', 'b', { permanent: true }], ['patchDevice', 'a', { testPool: false, usedByMe: true }],
  ]);
  assert.equal(calls.filter((c) => c.name === 'fleet').length, 5);
});

test('comparison loads both runs; thumbnail URLs are revoked on dispose', async () => {
  const { state, revoked } = harness({ '/p': { run: async (id) => ({ run: { id, devices: [{ key: 'a', name: 'A', status: id === 'r1' ? 'failed' : 'passed' }] } }) } });
  await state.setWorkspace('/p');
  await state.compare('r1', 'r2');
  assert.deepEqual(state.comparison.rows, [{ key: 'a', name: 'A', before: 'failed', after: 'passed', changed: true }]);
  await state.compare('r1', 'r1');
  assert.equal(state.comparison, null);
  await state.thumbnail('a:5555');
  const url = state.thumbs.get('a:5555');
  assert.ok(url);
  state.dispose();
  assert.deepEqual(revoked, [url]);
});

test('REST client scopes every call to its workspace and keeps the consent body', async () => {
  const seen = [];
  const api = createAndroidLabApi({ workspaceFolder: '/my project' }, async (url, options) => {
    seen.push({ url, method: options.method, body: options.body });
    if (url.includes('/test-runs?')) return new Response(JSON.stringify({ ok: false, error: 'consent-required', consent: { hash: 'h' } }), { status: 409 });
    return new Response(JSON.stringify({ ok: true, devices: [] }));
  });
  await api.fleet();
  await api.release('dev 1', 15);
  await api.release('dev 1', { permanent: true });
  await api.releasePermanent('dev 1');
  await api.revoke('dev 1');
  await assert.rejects(api.startRun({ suite: 's', devices: ['a'] }), (err) => err.code === 'consent-required' && err.body.consent.hash === 'h');
  assert.deepEqual(seen.map((s) => `${s.method} ${s.url}`), [
    'GET /api/devices/android/fleet?classify=1&workspaceFolder=%2Fmy%20project',
    'POST /api/devices/android/fleet/dev%201/release?workspaceFolder=%2Fmy%20project',
    'POST /api/devices/android/fleet/dev%201/release?workspaceFolder=%2Fmy%20project',
    'POST /api/devices/android/fleet/dev%201/release?workspaceFolder=%2Fmy%20project',
    'POST /api/devices/android/fleet/dev%201/release?workspaceFolder=%2Fmy%20project',
    'POST /api/devices/android/test-runs?workspaceFolder=%2Fmy%20project',
  ]);
  assert.deepEqual(JSON.parse(seen[1].body), { minutes: 15 });
  assert.deepEqual(JSON.parse(seen[2].body), { permanent: true });
  assert.deepEqual(JSON.parse(seen[3].body), { permanent: true });
  assert.deepEqual(JSON.parse(seen[4].body), { revoke: true });
  assert.equal(api.artifactUrl('r', 'k', 'screenshots/a b.png'), '/api/devices/android/test-runs/r/artifacts/k/screenshots/a%20b.png?workspaceFolder=%2Fmy%20project');
});

test('live view observe mode sends mode=observe, refuses control and keeps observation on disconnect and selection', async () => {
  const { AndroidLiveState } = await import('../app_front/features/devices/androidLive.js');
  const bodies = [];
  const live = new AndroidLiveState({
    request: async (url, options) => {
      if (options.body) bodies.push({ url, body: JSON.parse(options.body) });
      if (url.includes('/live/start')) return new Response(JSON.stringify({ id: 'obs-1' }));
      if (url.includes('/live/frame')) return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ ok: true }));
    },
    urls: { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} },
  });
  live.workspace = '/p';
  await live.observe('10.0.0.6:5555');
  assert.equal(live.mode, 'observe');
  assert.deepEqual(bodies[0].body, { serial: '10.0.0.6:5555', quality: 'medium', mode: 'observe' });
  await live.toggleControl();
  assert.equal(bodies.some((b) => b.url.includes('/live/control')), false, 'an observer never asks for control');
  live.disconnect();
  assert.equal(live.mode, 'observe');
  assert.equal(live.connected, false);
  live.select('other');
  assert.equal(live.mode, 'observe');
});

const tick = () => new Promise((r) => setImmediate(r));

test('R1A1-F4: polling stops on a gone run or lost session and shows a message; transient errors retry a bounded number of times', async () => {
  for (const status of [404, 401, 403]) {
    const { state, timers } = harness({ '/p': { run: async () => { throw Object.assign(fail('test-run-not-found'), { status }); } } });
    await state.setWorkspace('/p');
    state.showRun({ id: 'r', status: 'running', devices: [] });
    assert.equal(timers.length, 1);
    timers.shift()(); await tick(); await tick();
    assert.equal(timers.length, 0, `HTTP ${status} ends polling`);
    assert.equal(state.pollError, 'test-run-not-found');
  }
  let calls = 0;
  const { state, timers } = harness({ '/p': { run: async (id) => {
    calls++;
    if (calls === 1) throw Object.assign(fail('http-502'), { status: 502 });
    if (calls === 2) return { run: { id, status: 'running', devices: [] } };
    throw Object.assign(fail('http-502'), { status: 502 });
  } } });
  await state.setWorkspace('/p');
  state.showRun({ id: 'r', status: 'running', devices: [] });
  let rounds = 0;
  while (timers.length && rounds < 20) { timers.shift()(); await tick(); await tick(); rounds++; }
  assert.equal(timers.length, 0, 'persistent transient errors stop polling');
  assert.equal(rounds, 7, 'one error, one success (counter reset), then five errors in a row');
  assert.equal(state.pollError, 'http-502');
  state.showRun({ id: 'r2', status: 'completed', devices: [] });
  assert.equal(state.pollError, '', 'opening another run clears the message');
});

test('R1A1-F5: resume after dispose reloads the workspace and restarts polling of the shown run', async () => {
  const { state, timers, calls } = harness({ '/p': { run: async (id) => ({ run: { id, status: 'running', devices: [{ key: 'a', status: 'running' }] } }) } });
  await state.setWorkspace('/p');
  state.showRun({ id: 'r', status: 'running', devices: [] });
  state.dispose();
  timers.shift()(); await tick();
  assert.equal(calls.filter((c) => c.name === 'run').length, 0, 'a disposed state does not poll');
  const fleetLoads = calls.filter((c) => c.name === 'fleet').length;
  await state.resume();
  assert.equal(state.disposed, false);
  assert.equal(calls.filter((c) => c.name === 'fleet').length, fleetLoads + 1);
  assert.equal(state.run.id, 'r');
  assert.equal(timers.length, 1, 'polling resumed for the active run');
  await state.resume();
  assert.equal(calls.filter((c) => c.name === 'fleet').length, fleetLoads + 1, 'resume is a no-op while live');
});

test('"use this device here" adopts the serial through the fleet API and reloads the fleet', async () => {
  const { state, calls } = harness();
  await state.setWorkspace('/p1');
  calls.length = 0;
  await state.adoptDevice('172.16.10.60:5555');
  assert.deepEqual(calls.map((c) => c.name), ['adoptDevice', 'fleet']);
  assert.deepEqual([calls[0].ws, calls[0].args[0]], ['/p1', '172.16.10.60:5555']);
});

test('adoptDevice API posts the serial to the workspace-scoped fleet route', async () => {
  const seen = [];
  const api = createAndroidLabApi({ workspaceFolder: '/p 1' }, async (url, init) => { seen.push({ url, init }); return new Response(JSON.stringify({ ok: true, adopted: 'created' }), { status: 200 }); });
  await api.adoptDevice('h:5555');
  assert.equal(seen[0].url, '/api/devices/android/fleet/adopt?workspaceFolder=%2Fp%201');
  assert.deepEqual(JSON.parse(seen[0].init.body), { serial: 'h:5555' });
});

test('visual comparison sends masks and ignores an older comparison response', async () => {
  const old = deferred();
  const { state, calls } = harness({ '/p': { compare: (beforeId) => beforeId === 'old' ? old.promise : Promise.resolve({ status: 'changed', rows: [{ changedPixels: 1 }] }) } });
  await state.setWorkspace('/p');
  state.compareMaskText = '[{"x":0,"y":0,"width":10,"height":2}]';
  const earlier = state.compare('old', 'after');
  await state.compare('new', 'after');
  old.resolve({ status: 'equal', rows: [] }); await earlier;
  assert.equal(state.comparison.before.id, 'new'); assert.equal(state.comparison.visual.status, 'changed');
  assert.deepEqual(calls.find(c => c.name === 'compare').args[2], [{ x: 0, y: 0, width: 10, height: 2 }]);
  state.compareMaskText = 'invalid'; await state.compare('new', 'after');
  assert.equal(state.comparison.visualError, 'compare-invalid-mask'); assert.equal(state.comparison.before.id, 'new');
});

test('profile selection is forwarded to the existing consent-gated test runner', async () => {
  const { state, calls } = harness({ '/p': { suites: async () => ({ profiles: ['large-dark'], suites: [{ name: 'smoke', type: 'smoke' }] }) } });
  await state.setWorkspace('/p'); state.profile = 'large-dark';
  await state.start({ suite: 'smoke', devices: ['a'] });
  assert.equal(calls.find(c => c.name === 'startRun').args[0].profile, 'large-dark');
});

test('F3: visual failure preserves the two-run status comparison independently', async () => {
  const { state } = harness({ '/p': { run: async id => ({ run: { id, devices: [{ key: 'phone', name: 'Phone', status: id === 'before' ? 'failed' : 'passed' }] } }), compare: async () => { throw fail('compare-decoder-unavailable'); } } });
  await state.setWorkspace('/p'); await state.compare('before', 'after');
  assert.equal(state.comparison.before.id, 'before'); assert.equal(state.comparison.after.id, 'after');
  assert.equal(state.comparison.visualError, 'compare-decoder-unavailable');
  assert.deepEqual(state.comparison.rows, [{ key: 'phone', name: 'Phone', before: 'failed', after: 'passed', changed: true }]);
  state.compareMaskText = 'invalid'; await state.compare('before', 'after');
  assert.equal(state.comparison.before.id, 'before'); assert.equal(state.comparison.visualError, 'compare-invalid-mask');
});

test('F6: retry preserves explicit absence of profile despite current selector', async () => {
  const { state, calls } = harness(); await state.setWorkspace('/p');
  state.profile = 'large'; state.run = { id: 'r', suite: 'smoke', profileName: null, devices: [{ key: 'a', deviceId: 'a', status: 'failed' }] };
  await state.retryFailed();
  assert.equal(Object.hasOwn(calls.find(c => c.name === 'startRun').args[0], 'profile'), false);
});
