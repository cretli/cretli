import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openWebPreview, runWebTask } from '../app_front/features/projects/services/webProjectActions.js';

function fixture() {
  const panel = { draft: { id: 'project' }, webRoutes: { web: '/cart' }, webLeases: {}, moduleBusy: false };
  const mod = { id: 'web', repoFolder: '/repo', web: { route: '/', tasks: { dev: 'Web: dev', build: 'Web: build', lint: 'Web: lint', test: 'Web: test', e2e: 'Web: e2e' } } };
  const calls = []; let time = 0; let readyAt = 1000; let failure = ''; let expired = false;
  const deps = { scope: () => ({ workspaceFolder: '/repo' }), now: () => time,
    sleep: async ms => { time += ms; }, timeoutMs: 120_000,
    navigate: async args => calls.push(['navigate', args.panel]),
    openBrowser: async (...args) => calls.push(['browser', ...args]),
    runTask: async label => calls.push(['task', label]),
    request: async (url, init = {}) => {
      calls.push([init.method || 'GET', url, init.body]);
      if (init.method === 'POST') return { ok: true, json: async () => ({ ok: true, leaseId: 'lease' }) };
      if (init.method === 'DELETE') return { ok: true, json: async () => ({ ok: true }) };
      if (expired) { expired = false; return { ok: false, status: 404 }; }
      return { ok: !failure, status: failure ? 503 : 200, json: async () => ({ ok: !failure, error: failure, ready: time >= readyAt,
        url: 'http://localhost:5000/cart', services: [{ appId: 'web', status: 'running', ready: time >= readyAt }] }) };
    },
  };
  return { panel, mod, deps, calls, setReadyAt: value => { readyAt = value; }, setFailure: value => { failure = value; }, expire: () => { expired = true; } };
}

test('R1A1-F6/F8: production open waits for slow readiness before Browser and preserves project route', async () => {
  const f = fixture(); f.setReadyAt(60_000);
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.equal(f.panel.webError, '');
  assert.equal(f.calls.filter(([kind]) => kind === 'POST').length, 1);
  assert.equal(f.calls.find(([kind]) => kind === 'POST')[2], '{"route":"/cart"}');
  assert.deepEqual(f.calls.slice(-2), [['navigate', 'browser'], ['browser', 'http://localhost:5000/cart', 'lease']]);
  assert.equal(f.calls.some(([kind]) => kind === 'DELETE'), false);
  assert.equal(f.panel.moduleBusy, false);
});

test('R1A1-F6/F8: timeout retains a bounded pending lease and retry reuses it without a second start', async () => {
  const f = fixture(); f.setReadyAt(Infinity);
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.ok(f.panel.webError);
  assert.deepEqual(f.panel.webLeases.web, ['lease']);
  assert.equal(f.calls.some(([kind]) => ['DELETE', 'browser'].includes(kind)), false);
  f.setReadyAt(0);
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.equal(f.calls.filter(([kind]) => kind === 'POST').length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'browser').length, 1);
});

test('R1A1-F6/F8: retry after server TTL acquires a fresh lease', async () => {
  const f = fixture(); f.setReadyAt(Infinity);
  await openWebPreview(f.panel, f.mod, f.deps);
  f.expire(); f.setReadyAt(0);
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.equal(f.calls.filter(([kind]) => kind === 'POST').length, 2);
  assert.equal(f.calls.filter(([kind]) => kind === 'browser').length, 1);
});

test('R1A1-F8: status and Browser errors release acquired resources and reset busy state', async () => {
  for (const kind of ['status', 'browser']) {
    const f = fixture();
    if (kind === 'status') f.setFailure('service-failed');
    else { f.setReadyAt(0); f.deps.openBrowser = async () => { throw new Error('max-tabs'); }; }
    await openWebPreview(f.panel, f.mod, f.deps);
    assert.ok(f.panel.webError);
    assert.equal(f.panel.moduleBusy, false);
    assert.deepEqual(f.panel.webLeases.web, []);
    assert.equal(f.calls.filter(([method]) => method === 'DELETE').length, 1);
  }
});

test('R1A1-F8: wrong workspace blocks both preview acquisition and every task', async () => {
  const f = fixture(); f.deps.scope = () => ({ workspaceFolder: '/other' });
  await openWebPreview(f.panel, f.mod, f.deps);
  for (const kind of Object.keys(f.mod.web.tasks)) await runWebTask(f.panel, f.mod, kind, f.deps);
  assert.ok(f.panel.webError);
  assert.deepEqual(f.calls, []);
});

test('R1A1-F7/F8: dev uses Apps preview once; other configured labels run through Tasks', async () => {
  const f = fixture(); f.setReadyAt(0);
  await runWebTask(f.panel, f.mod, 'dev', f.deps);
  assert.equal(f.calls.filter(([kind]) => kind === 'POST').length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'task').length, 0);
  for (const kind of ['build', 'lint', 'test', 'e2e']) await runWebTask(f.panel, f.mod, kind, f.deps);
  assert.deepEqual(f.calls.filter(([kind]) => kind === 'task').map(([, label]) => label), ['Web: build', 'Web: lint', 'Web: test', 'Web: e2e']);
});

test('R1A1-F8: acquisition failure resets busy without opening Browser or deleting an unknown lease', async () => {
  const f = fixture();
  f.deps.request = async () => ({ ok: false, json: async () => ({ ok: false, error: 'port-in-use' }) });
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.match(f.panel.webError, /port-in-use/);
  assert.equal(f.panel.moduleBusy, false);
  assert.deepEqual(f.calls, []);
});

test('R1A1-F6/F8: a stopped dependency reports failure and releases the pending preview', async () => {
  const f = fixture(); const request = f.deps.request;
  f.deps.request = (url, init) => init?.method ? request(url, init) : Promise.resolve({ ok: true,
    json: async () => ({ ok: true, ready: false, services: [{ appId: 'api', status: 'stopped', ready: false }] }) });
  await openWebPreview(f.panel, f.mod, f.deps);
  assert.match(f.panel.webError, /api: stopped/);
  assert.equal(f.calls.filter(([kind]) => kind === 'DELETE').length, 1);
  assert.equal(f.calls.filter(([kind]) => kind === 'browser').length, 0);
});
