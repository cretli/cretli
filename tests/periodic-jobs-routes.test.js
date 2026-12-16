import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPeriodicJobRunner } from '../lib/periodic-job-runner.js';
import {
  MAX_RESULT_CHARS,
  TOGGLES,
  boundResult,
  isHumanMutationRequest,
  registerPeriodicJobsRoutes,
} from '../lib/routes/periodic-jobs-routes.js';
import { getChatAutoArchiveSettings } from '../lib/persist/settings.js';

void ISOLATED_DATA_DIR;

const noTimers = { setTimeoutFn: () => 0, setIntervalFn: () => 0, clearTimeoutFn() {}, clearIntervalFn() {} };
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Minimal express stand-in: records handlers and invokes them directly. */
function makeApp() {
  const routes = new Map();
  const add = (method) => (route, handler) => routes.set(`${method} ${route}`, handler);
  const app = { get: add('GET'), patch: add('PATCH'), post: add('POST') };
  async function call(method, route, { params = {}, body, flags = {} } = {}) {
    const handler = routes.get(`${method} ${route}`);
    assert.ok(handler, `route ${method} ${route} is registered`);
    const out = { status: 200, json: null };
    const res = {
      status(code) { out.status = code; return res; },
      json(payload) { out.json = payload; return res; },
    };
    await handler({ params, body, headers: {}, ...flags }, res);
    return out;
  }
  return { app, call, routes };
}

function setup({ human = true, runWaitMs, config = {} } = {}) {
  const runner = createPeriodicJobRunner(noTimers);
  const state = { archiveEnabled: false, slowRelease: null, slowRuns: 0, boomRuns: 0 };
  const saved = { config: { ...config }, writes: 0 };
  runner.register({
    id: 'chat_auto_archive', label: 'Idle chat auto-archive', intervalMs: 60_000, settingKey: 'chatAutoArchive',
    isEnabled: () => getChatAutoArchiveSettings(saved.config).enabled, run: () => ({ archived: 1, scanned: 4 }),
  });
  runner.register({
    id: 'slow', label: 'Slow', intervalMs: 1000, settingKey: '', isEnabled: () => true,
    run: () => { state.slowRuns += 1; return new Promise((resolve) => { state.slowRelease = resolve; }); },
  });
  runner.register({
    id: 'boom', label: 'Boom', intervalMs: 1000, settingKey: '', isEnabled: () => true,
    run: () => { state.boomRuns += 1; throw new Error('kaput'); },
  });
  runner.register({
    id: 'big', label: 'Big', intervalMs: 1000, settingKey: '', isEnabled: () => true,
    run: () => ({ text: 'x'.repeat(MAX_RESULT_CHARS * 2) }),
  });
  const { app, call } = makeApp();
  registerPeriodicJobsRoutes(app, {
    getPeriodicJobRunner: () => runner,
    getExternalTimings: () => [
      { id: 'watcher_tick', runs: 3, skipped: 0, lastRunAt: '2026-01-01T00:00:00.000Z', lastDurationMs: 4, maxDurationMs: 9 },
      { id: 'slow', runs: 99, skipped: 0, lastRunAt: null, lastDurationMs: null, maxDurationMs: 0 },
    ],
    loadSettings: () => structuredClone(saved.config),
    saveSettings: (next) => { saved.config = next; saved.writes += 1; },
    isHumanRequest: () => human,
    ...(runWaitMs ? { runWaitMs } : {}),
  });
  return { runner, state, saved, call };
}

test('GET lists registered jobs with a bounded shape and read-only measurements', async () => {
  const { call } = setup();
  const { status, json } = await call('GET', '/api/periodic-jobs');
  assert.equal(status, 200);
  assert.equal(json.available, true);
  assert.deepEqual(json.jobs.map((j) => j.id), ['chat_auto_archive', 'slow', 'boom', 'big']);
  const archive = json.jobs[0];
  assert.deepEqual(Object.keys(archive).sort(), [
    'canRun', 'canToggle', 'enabled', 'id', 'intervalMs', 'label', 'lastDurationMs', 'lastError', 'lastResult',
    'lastRunAt', 'maxDurationMs', 'running', 'runs', 'settingKey', 'skipped',
  ]);
  assert.equal(archive.canToggle, true);
  assert.equal(json.jobs[1].canToggle, false);
  assert.deepEqual(json.measurements.map((m) => m.id), ['watcher_tick'], 'a measurement shadowing a job is dropped');
  assert.equal(json.measurements[0].canRun, false);
  assert.equal(json.measurements[0].canToggle, false);
});

test('GET without a runner reports unavailable and stays a 200', async () => {
  const { app, call } = makeApp();
  registerPeriodicJobsRoutes(app, { getPeriodicJobRunner: () => null, getExternalTimings: () => [] });
  const { status, json } = await call('GET', '/api/periodic-jobs');
  assert.equal(status, 200);
  assert.equal(json.available, false);
  assert.deepEqual(json.jobs, []);
  const run = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'x' }, flags: {} });
  // Default human check: a plain request (no markers) is the human channel.
  assert.equal(run.status, 503);
});

test('GET is denied to widget, MCP integration and companion tokens', async () => {
  const { call } = setup();
  for (const flags of [{ widgetAccess: {} }, { mcpIntegration: { chatId: 'c' } }, { companionDevice: {} }]) {
    assert.equal((await call('GET', '/api/periodic-jobs', { flags })).status, 403);
  }
});

test('POST run: ok, unknown id, disabled, job error', async () => {
  const { call, state, saved } = setup();
  const ok = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'big' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'ok');
  assert.equal(ok.json.job.runs, 1);
  assert.equal(ok.json.job.lastResult.truncated, true, 'a large result is truncated');
  assert.ok(ok.json.job.lastResult.preview.length <= MAX_RESULT_CHARS + 1);

  const unknown = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'nope' } });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.json.code, 'not_found');

  const disabled = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'chat_auto_archive' } });
  assert.equal(disabled.status, 409);
  assert.equal(disabled.json.code, 'disabled');
  assert.equal(disabled.json.job.runs, 0);
  assert.equal(saved.writes, 0, 'a manual run never enables a disabled job');

  const failed = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'boom' } });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.code, 'job_failed');
  assert.equal(failed.json.error, 'kaput');
  assert.equal(failed.json.job.lastError, 'kaput');
  assert.equal(state.boomRuns, 1);
});

test('POST run: a concurrent request gets already_running and the job runs once', async () => {
  const { call, state } = setup();
  const first = call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'slow' } });
  await flush();
  const second = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'slow' } });
  assert.equal(second.status, 409);
  assert.equal(second.json.code, 'already_running');
  assert.equal(second.json.job.running, true);
  state.slowRelease({ done: 1 });
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal(state.slowRuns, 1);
});

test('POST run: a long job answers 202 running and keeps the overlap lock', async () => {
  const { call, state, runner } = setup({ runWaitMs: 5 });
  const started = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'slow' } });
  assert.equal(started.status, 202);
  assert.equal(started.json.status, 'running');
  assert.equal(started.json.job.running, true);
  const again = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'slow' } });
  assert.equal(again.json.code, 'already_running');
  state.slowRelease(null);
  await flush();
  assert.equal(runner.getJobsStatus().find((j) => j.id === 'slow').running, false);
});

test('mutations are refused for non-human callers', async () => {
  const { call, state, saved } = setup({ human: false });
  const run = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'boom' } });
  assert.equal(run.status, 403);
  assert.equal(state.boomRuns, 0);
  const toggle = await call('PATCH', '/api/periodic-jobs/:id/enabled', { params: { id: 'chat_auto_archive' }, body: { enabled: true } });
  assert.equal(toggle.status, 403);
  assert.equal(saved.writes, 0);
});

test('isHumanMutationRequest: agent markers and tokens are not human', () => {
  assert.equal(isHumanMutationRequest({ headers: {} }), true);
  assert.equal(isHumanMutationRequest({ headers: { 'x-cretli-agent': '1' } }), false);
  assert.equal(isHumanMutationRequest({ headers: {}, mcpIntegration: { chatId: 'c' } }), false);
  assert.equal(isHumanMutationRequest({ headers: {}, widgetAccess: {} }), false);
  assert.equal(isHumanMutationRequest({ headers: {}, companionDevice: {} }), false);
});

test('PATCH enabled: allowlisted job persists through settings validation and takes effect', async () => {
  const { call, saved, runner } = setup({ config: { chatAutoArchive: { idleValue: 3, idleUnit: 'days', skipFavorites: false } } });
  const on = await call('PATCH', '/api/periodic-jobs/:id/enabled', { params: { id: 'chat_auto_archive' }, body: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal(on.json.settingKey, 'chatAutoArchive');
  assert.equal(saved.writes, 1);
  assert.equal(saved.config.chatAutoArchive.enabled, true);
  assert.equal(saved.config.chatAutoArchive.idleValue, 3, 'other fields are preserved');
  assert.equal(saved.config.chatAutoArchive.skipFavorites, false);
  assert.equal(on.json.job.enabled, true);
  assert.equal(runner.getJobsStatus()[0].enabled, true);
  const run = await call('POST', '/api/periodic-jobs/:id/run', { params: { id: 'chat_auto_archive' } });
  assert.equal(run.status, 200);
  const off = await call('PATCH', '/api/periodic-jobs/:id/enabled', { params: { id: 'chat_auto_archive' }, body: { enabled: false } });
  assert.equal(off.json.job.enabled, false);
});

test('PATCH enabled: rejects unknown ids, non-allowlisted jobs and malformed bodies', async () => {
  const { call, saved } = setup();
  const patch = (id, body) => call('PATCH', '/api/periodic-jobs/:id/enabled', { params: { id }, body });
  assert.equal((await patch('nope', { enabled: true })).status, 404);
  const ro = await patch('slow', { enabled: true });
  assert.equal(ro.status, 400);
  assert.equal(ro.json.code, 'not_toggleable');
  for (const body of [undefined, [], { enabled: 'yes' }, { enabled: true, idleValue: 1 }, { enabled: true, path: 'auth.passwordHash' }]) {
    const res = await patch('chat_auto_archive', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.json.code, 'invalid_body');
  }
  assert.equal(saved.writes, 0);
});

test('TOGGLES apply only their own setting', async () => {
  const cases = {
    chat_auto_archive: (s) => s.chatAutoArchive.enabled,
    server_audit_daily: (s) => s.serverAudit.enabled,
    uploads_retention: (s) => s.uploads.retentionEnabled,
    chat_retention: (s) => s.chatRetention.enabled,
  };
  assert.deepEqual(Object.keys(TOGGLES).sort(), Object.keys(cases).sort());
  for (const [id, read] of Object.entries(cases)) {
    const settings = { unrelated: { keep: 1 } };
    const result = await TOGGLES[id].apply(settings, true);
    assert.deepEqual(result, {}, id);
    assert.equal(read(settings), true, id);
    assert.deepEqual(settings.unrelated, { keep: 1 }, id);
    assert.ok(Object.keys(settings).length <= 2, `${id} touches one key`);
  }
  const retention = { chatRetention: { idleDays: 9 } };
  await TOGGLES.chat_retention.apply(retention, true);
  assert.equal(retention.chatRetention.idleDays, 9);
});

test('boundResult keeps plain JSON and drops unserialisable values', () => {
  assert.equal(boundResult(undefined), null);
  assert.deepEqual(boundResult({ a: 1 }), { a: 1 });
  const cyclic = {}; cyclic.self = cyclic;
  assert.equal(boundResult(cyclic), null);
  assert.equal(boundResult(() => 1), null);
});
