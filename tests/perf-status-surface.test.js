import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { registerHealthRoutes } from '../lib/routes/health-routes.js';
import { requireAuth, setPassword, createSession, AUTH_COOKIE_NAME } from '../lib/auth.js';
import { callExternalOperatorTool } from '../lib/mcp/mcp-external-operator-tools.js';
import { LOAD_THRESHOLD_DEFAULTS, resolveLoadThresholds, evaluateLoadAlarms } from '../lib/server-health/thresholds.js';

test('operator status and logged-in REST share performance fields; anonymous access refused', async () => {
  const result = await callExternalOperatorTool({ mode: 'operator', workspaceFolder: process.cwd(), id: 'perf-test' }, 'operator_server_status', {});
  assert.equal(result.isError, false);
  const body = JSON.parse(result.content[0].text);
  for (const key of ['routes', 'loop_blocks', 'storage_queue']) assert.deepEqual(body[key], body.metrics[key]);
  setPassword('perf-test-password');
  const cookie = `${AUTH_COOKIE_NAME}=${createSession()}`;
  const app = express(); app.use(requireAuth);
  registerHealthRoutes(app, { serverInstanceToken: 'test', serverStartedAt: 0 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const resources = `http://127.0.0.1:${server.address().port}/api/diagnostics/resources`;
    assert.equal((await fetch(resources)).status, 401);
    const summary = await (await fetch(resources, { headers: { cookie } })).json();
    assert.ok([0, 1, 2, 3].includes(summary.level));
    assert.equal('groups' in summary, false);
    assert.equal('runningIds' in summary, false);
    const details = await (await fetch(resources + '?details=1', { headers: { cookie } })).json();
    assert.ok(Array.isArray(details.groups) && details.groups.length <= 5);
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnostics/performance`);
    assert.equal(response.status, 401);
    const authenticated = await fetch(`http://127.0.0.1:${server.address().port}/api/diagnostics/performance`, { headers: { cookie } });
    assert.equal(authenticated.status, 200);
    const report = await authenticated.json();
    for (const key of ['routes', 'loop_blocks', 'storage_queue']) assert.deepEqual(report[key], body[key]);
    const health = await (await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).json();
    assert.equal('loop_blocks' in health.load.hostResources.serverMetrics, false);
    assert.equal('routes' in health.load.hostResources.serverMetrics, false);
  } finally { await new Promise(resolve => server.close(resolve)); }
  const handlers = new Map();
  registerHealthRoutes({ get: (path, handler) => handlers.set(path, handler) }, { serverInstanceToken: 'test', serverStartedAt: 0 });
  const handler = handlers.get('/api/diagnostics/performance');
  let payload;
  handler({}, { json: value => { payload = value; } });
  for (const key of ['routes', 'loop_blocks', 'storage_queue']) assert.ok(key in payload);
  for (const req of [{ widgetAccess: {} }, { mcpIntegration: {} }]) {
    let status;
    handler(req, { status: code => { status = code; return { json() {} }; } });
    assert.equal(status, 403);
  }
});

test('Watcher thresholds module and safety-valve behavior unchanged', () => {
  assert.equal(LOAD_THRESHOLD_DEFAULTS.routeP95Ms, 2000);
  assert.equal(LOAD_THRESHOLD_DEFAULTS.eventLoopP99Ms, 200);
  const t = resolveLoadThresholds({});
  assert.deepEqual(evaluateLoadAlarms({ routeP95Ms: 500, eventLoopLagMs: { p99: 100 } }, t), []);
  assert.deepEqual(evaluateLoadAlarms({ routeP95Ms: 2001, eventLoopLagMs: { p99: 201 } }, t), ['eventLoopP99', 'routeP95']);
  assert.equal(createHash('sha256').update(fs.readFileSync(new URL('../lib/server-health/thresholds.js', import.meta.url))).digest('hex'), '8b90fb5c256f97feae6a7353099691feb83a182b0495cc7a251d29d1dae1de7d');
});
