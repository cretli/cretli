import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

test('GET test-suites lists suite names/types of the scoped workspace and refuses restricted callers', async (t) => {
  assert.equal(auth.setPassword('android-lab-route-test').ok, true);
  const token = auth.createSession();
  const loads = [];
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, {
    readSettings: () => ({}),
    loadConfig: async (workspace) => {
      loads.push(workspace);
      if (workspace === '/empty') throw Object.assign(new Error('test-config-missing'), { code: 'test-config-missing', status: 404 });
      return { relativePath: '.cretli/android-test.json', config: { suites: { smoke: { type: 'smoke', monkeyEvents: 10 }, onboarding: { type: 'flow', steps: [] } } } };
    },
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/test-suites`;
  const headers = { cookie: `cr_session=${token}` };
  assert.equal((await fetch(`${base}?workspaceFolder=/p`)).status, 401);
  assert.equal((await fetch(base, { headers })).status, 400, 'workspace scope is required');
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await fetch(`${base}?workspaceFolder=/p`, { headers: { ...headers, [field]: '1' } })).status, 403);
  assert.deepEqual(loads, []);
  const ok = await fetch(`${base}?workspaceFolder=/p`, { headers });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await ok.json(), { ok: true, configPath: '.cretli/android-test.json', profiles: [], suites: [{ name: 'smoke', type: 'smoke' }, { name: 'onboarding', type: 'flow' }] });
  const missing = await fetch(`${base}?workspaceFolder=/empty`, { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error, 'test-config-missing');
  assert.deepEqual(loads, ['/p', '/empty']);
});
