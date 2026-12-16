import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebPreviewService } from '../lib/apps/web-preview.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function fixture(t, options = {}) {
  const runs = new Map();
  const starts = [];
  const stops = [];
  const timers = new Set();
  let time = 0;
  let serial = 0;
  let statusHook;
  let startHook;
  let stopHook;
  let ready = true;
  const definitions = ['web', 'admin', 'api', 'worker', 'broken'].map(id => ({ id,
    start: { taskLabel: 'Web: dev' }, ports: id === 'worker' ? [] : [{ port: 4000, role: 'http' }] }));
  const apps = {
    list: () => ({ ok: true, apps: definitions }),
    async status() {
      if (statusHook) await statusHook();
      return { ok: true, apps: definitions.map(app => ({ ...app, runId: runs.get(app.id), status: runs.has(app.id) ? 'running' : 'stopped',
        ports: app.ports.map(port => ({ ...port, listening: runs.has(app.id) && ready, ownedBy: 'app' })) })) };
    },
    async start(id) {
      if (startHook) { const result = await startHook(id); if (result) return result; }
      if (id === 'broken') return { ok: false, error: 'start-failed' };
      assert.equal(runs.has(id), false);
      const runId = `run-${++serial}`;
      starts.push(id); runs.set(id, runId); return { ok: true, runId };
    },
    async stop(id, opts) {
      if (stopHook) { const result = await stopHook(id); if (result) return result; }
      if (runs.get(id) !== opts.expectedRunId) return { ok: false, error: 'app-run-changed' };
      stops.push(id); runs.delete(id); return { ok: true };
    },
  };
  const service = createWebPreviewService({ apps, now: () => time, leaseTtlMs: 100,
    setIntervalFn: fn => { timers.add(fn); return fn; }, clearIntervalFn: fn => timers.delete(fn), ...options });
  t.after(() => service.dispose());
  const acquire = (web = {}, owner = 'owner') => service.acquire({ dir: '/repo', moduleId: 'module', owner,
    web: { frontendAppId: 'web', route: '/', ...web } });
  return { service, apps, acquire, starts, stops, runs, timers, definitions,
    setTime: value => { time = value; }, setReady: value => { ready = value; },
    statusHook: fn => { statusHook = fn; }, startHook: fn => { startHook = fn; }, stopHook: fn => { stopHook = fn; } };
}

test('R1A1-F1: delayed acquire status reserves all app references before a concurrent release', async t => {
  const f = fixture(t);
  const first = await f.acquire();
  const entered = deferred(); const resume = deferred();
  f.statusHook(async () => { entered.resolve(); await resume.promise; });
  const acquiring = f.acquire();
  await entered.promise;
  const releasing = f.service.release(first.leaseId, 'owner');
  resume.resolve();
  const second = await acquiring;
  assert.equal(second.ok, true);
  assert.equal((await releasing).stopped, false);
  assert.deepEqual(f.starts, ['web']);
  assert.deepEqual(f.stops, []);
  assert.equal((await f.service.release(second.leaseId, 'owner')).stopped, true);
});

test('R1A1-F1: rollback and queued acquire cannot stop the returned preview or its dependency', async t => {
  const f = fixture(t);
  const entered = deferred(); const resume = deferred();
  f.startHook(async id => { if (id === 'broken') { entered.resolve(); await resume.promise; } });
  const failing = f.acquire({ frontendAppId: 'broken', serviceAppIds: ['worker'] });
  await entered.promise;
  const acquiring = f.acquire({ serviceAppIds: ['worker'] });
  resume.resolve();
  assert.equal((await failing).error, 'start-failed');
  const second = await acquiring;
  assert.equal(second.ok, true);
  assert.equal((await f.service.status(second.leaseId, 'owner')).ready, true);
  assert.deepEqual(f.starts, ['worker', 'worker', 'web']);
  assert.deepEqual(f.stops, ['worker']);
  assert.equal(f.runs.has('worker'), true);
});

test('R1A1-F1: cleanup retries failed stop, ignores stale status and never stops a replacement run', async t => {
  const f = fixture(t);
  const lease = await f.acquire();
  f.stopHook(() => ({ ok: false, error: 'temporary-stop-failure' }));
  assert.equal((await f.service.release(lease.leaseId, 'owner')).stopped, false);
  f.apps.status = async () => ({ ok: true, apps: [] });
  f.stopHook(null);
  await f.service.sweep();
  assert.deepEqual(f.stops, ['web']);
  assert.equal(f.timers.size, 0);
  f.apps.status = async () => ({ ok: true, apps: f.definitions.map(app => ({ ...app, status: 'stopped' })) });
  const next = await f.acquire();
  f.runs.set('web', 'replacement');
  await f.service.release(next.leaseId, 'owner');
  assert.equal(f.runs.get('web'), 'replacement');
  assert.deepEqual(f.stops, ['web']);
});

for (const role of ['apiAppId', 'serviceAppIds']) test(`R1A1-F2: a frontend used as another live lease's ${role} stays running`, async t => {
  const f = fixture(t);
  const shop = await f.acquire();
  const admin = await f.acquire({ frontendAppId: 'admin', [role]: role === 'apiAppId' ? 'web' : ['web'] });
  assert.equal(admin.ok, true);
  assert.equal((await f.service.release(shop.leaseId, 'owner')).stopped, false);
  assert.equal(f.runs.has('web'), true);
  await f.service.release(admin.leaseId, 'owner');
  await f.service.sweep();
  assert.equal(f.runs.has('web'), false);
});

test('R1A1-F2: declared API remains available without an active Web lease (including Android consumers)', async t => {
  const f = fixture(t, { protectedApps: () => ['web'] });
  const lease = await f.acquire();
  await f.service.release(lease.leaseId, 'owner');
  await f.service.sweep();
  assert.equal(f.runs.has('web'), true);
  assert.deepEqual(f.stops, []);
});

for (const reason of ['reload', 'logout', 'expiry', 'agent-tab-close', 'external-session-release']) test(`R1A1-F4: bounded cleanup after ${reason}`, async t => {
  let activeOwner = true; let activeTab = true;
  const f = fixture(t, { isOwnerActive: () => activeOwner, isTabActive: () => activeTab });
  const lease = await f.acquire();
  assert.equal((await f.service.bind(lease.leaseId, 'owner', { sessionId: 'browser', tabId: 'tab' })).ok, true);
  f.runs.set('admin', 'foreign-run');
  if (reason === 'logout' || reason === 'expiry') activeOwner = false;
  else if (reason === 'reload') f.setTime(101);
  else activeTab = false;
  await f.service.sweep();
  assert.equal((await f.service.status(lease.leaseId, 'owner')).status, 404);
  assert.deepEqual(f.stops, ['web']);
  assert.equal(f.runs.get('admin'), 'foreign-run');
  assert.equal(f.timers.size, 0);
});

test('R1A1-F4: heartbeat renews one owner lease; foreign owner cannot renew or rebind it', async t => {
  const f = fixture(t);
  const lease = await f.acquire();
  f.setTime(90);
  assert.equal((await f.service.status(lease.leaseId, 'other')).status, 404);
  assert.equal((await f.service.bind(lease.leaseId, 'other', { sessionId: 's', tabId: 't' })).status, 404);
  assert.equal((await f.service.status(lease.leaseId, 'owner')).ok, true);
  f.setTime(150); await f.service.sweep(); assert.equal(f.runs.has('web'), true);
  f.setTime(191); await f.service.sweep(); assert.equal(f.runs.has('web'), false);
  assert.equal(f.timers.size, 0);
});

test('R1A1-F6: dependency readiness gates frontend start; portless running workers are ready', async t => {
  const f = fixture(t);
  f.setReady(false);
  const lease = await f.acquire({ apiAppId: 'api', serviceAppIds: ['worker'] });
  assert.deepEqual(f.starts, ['api', 'worker']);
  let status = await f.service.status(lease.leaseId, 'owner');
  assert.equal(status.ready, false);
  assert.equal(status.services.find(service => service.appId === 'worker').ready, true);
  assert.deepEqual(f.starts, ['api', 'worker']);
  f.setReady(true);
  status = await f.service.status(lease.leaseId, 'owner');
  assert.equal(status.ready, true);
  assert.deepEqual(f.starts, ['api', 'worker', 'web']);
});

test('R1A1-F7: dev label must select the Apps task entrypoint', async t => {
  const f = fixture(t);
  assert.equal((await f.acquire({ tasks: { dev: 'wrong' } })).error, 'dev-task-mismatch');
  assert.deepEqual(f.starts, []);
  assert.equal((await f.acquire({ tasks: { dev: 'Web: dev' } })).ok, true);
  assert.deepEqual(f.starts, ['web']);
});

test('R1A1-F1: release that already began completes before a queued reacquire returns its new run', async t => {
  const f = fixture(t);
  const first = await f.acquire();
  const entered = deferred(); const resume = deferred();
  f.stopHook(async () => { entered.resolve(); await resume.promise; });
  const releasing = f.service.release(first.leaseId, 'owner');
  await entered.promise;
  const acquiring = f.acquire();
  resume.resolve();
  assert.equal((await releasing).stopped, true);
  const second = await acquiring;
  assert.equal((await f.service.status(second.leaseId, 'owner')).ready, true);
  assert.deepEqual(f.starts, ['web', 'web']);
  assert.deepEqual(f.stops, ['web']);
});

test('R1A1-F2: an API declared in Apps for Android stays up without any other preview', async t => {
  const f = fixture(t);
  f.definitions[0].ports.push({ port: 4001, role: 'api' });
  const lease = await f.acquire();
  await f.service.release(lease.leaseId, 'owner');
  await f.service.sweep();
  assert.equal(f.runs.has('web'), true);
  assert.deepEqual(f.stops, []);
});

test('R1A1-F4: service disposal clears its active sweep timer', async t => {
  const f = fixture(t);
  await f.acquire();
  assert.equal(f.timers.size, 1);
  f.service.dispose();
  assert.equal(f.timers.size, 0);
});
