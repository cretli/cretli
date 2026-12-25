import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createAndroidEmulatorService } from '../lib/android/emulator.js';
import { createAndroidDeviceAccessConsent } from '../lib/android/device-access-consent.js';

// Run the actual auth and workspace middleware around a harmless injected transport.
test('Android routes require session, CSRF and explicit workspace; reject restricted callers', async (t) => {
  assert.equal(auth.setPassword('android-route-test').ok, true);
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  let listed = 0, captured = 0;
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), service: {
    list: async () => { listed++; return [{ serial: 'usb123', model: 'Pixel' }]; },
    screenshot: async (serial) => { captured++; assert.equal(serial, 'usb123'); return Buffer.from('PNG'); },
  } });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  assert.equal((await fetch(base + 'active?workspaceFolder=/project')).status, 401);
  assert.equal((await fetch(base + 'active', { headers })).status, 400);
  assert.equal((await fetch(base + 'active?workspaceId=missing&workspaceFolder=/project', { headers })).status, 400);
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) {
    assert.equal((await fetch(base + 'active?workspaceFolder=/project', { headers: { ...headers, [field]: '1' } })).status, 403);
    assert.equal((await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers: { ...headers, [field]: '1' }, body: JSON.stringify({ serial: 'usb123' }) })).status, 403);
  }
  assert.equal(listed, 0); assert.equal(captured, 0);
  const list = await fetch(base + 'active?workspaceFolder=/project', { headers });
  assert.equal(list.status, 200); assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal((await list.json()).devices[0].serial, 'usb123');
  assert.equal((await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(base + 'screenshot', { method: 'POST', headers, body: '{}' })).status, 400);
  assert.equal(captured, 0);
  const capture = await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers, body: JSON.stringify({ serial: 'usb123' }) });
  assert.equal(capture.status, 200); assert.equal(capture.headers.get('content-type'), 'image/png');
  assert.equal(capture.headers.get('cache-control'), 'no-store'); assert.equal(capture.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await capture.text(), 'PNG'); assert.equal(captured, 1);
});

test('emulator rotation requires an active browser owner, CSRF and workspace scope', async t => {
  auth.setPassword('android-rotate-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const calls = [];
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), emulatorService: {
    status: async () => ({}), start: async () => ({}), stop: async () => ({}),
    rotate: async serial => { calls.push(serial); if (!/^emulator-\d+$/.test(serial)) throw Object.assign(new Error('invalid-serial'), { code: 'invalid-serial', status: 400 }); return { serial, rotated: true }; },
  } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/emulator/rotate?workspaceFolder=/project`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };

  assert.equal((await fetch(url, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Test-Widget': '1' }, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Test-Mcp': '1' }, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 403);
  const preview = auth.createSession({ browserPreview: true });
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, cookie: `cr_session=${preview}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(preview) }, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 403);
  const agent = auth.createSession({ agentSession: true });
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, cookie: `cr_session=${agent}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agent) }, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 403);
  assert.equal((await fetch(url.replace('?workspaceFolder=/project', ''), { method: 'POST', headers, body: JSON.stringify({ serial: 'emulator-5554' }) })).status, 400);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ serial: 'usb123' }) })).status, 400);

  const result = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ serial: 'emulator-5554' }) });
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { ok: true, serial: 'emulator-5554', rotated: true });
  assert.deepEqual(calls, ['usb123', 'emulator-5554']);
});

test('android device access consent route requires browser owner, CSRF and matching chatId', async (t) => {
  auth.setPassword('android-consent-route-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const opened = [];
  const fleet = { openRelease: (id, minutes, opts) => { opened.push({ id, minutes, opts }); return { id }; } };
  const accessConsent = createAndroidDeviceAccessConsent({ fleet, waitMs: 2000, timeoutMs: 10_000 });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), accessConsent });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const pending = accessConsent.request({
    chatId: 'chat-owner', deviceId: 'dev-1', deviceName: 'Phone', serial: '192.168.1.20:5555',
    workspace: '/project', reason: 'device-in-human-use', foreground: 'com.android.chrome', toolName: 'android_logcat',
  });
  const [card] = accessConsent.list('chat-owner');
  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/access-consents/${encodeURIComponent(card.id)}`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };

  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chatId: 'chat-owner', decision: 'once' }) })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ chatId: 'chat-owner', decision: 'once' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Test-Widget': '1' }, body: JSON.stringify({ chatId: 'chat-owner', decision: 'once' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, 'X-Test-Mcp': '1' }, body: JSON.stringify({ chatId: 'chat-owner', decision: 'once' }) })).status, 403);
  const agent = auth.createSession({ agentSession: true });
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, cookie: `cr_session=${agent}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agent) }, body: JSON.stringify({ chatId: 'chat-owner', decision: 'once' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ decision: 'once' }) })).status, 400);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ chatId: 'other-chat', decision: 'once' }) })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ chatId: 'chat-owner', decision: 'allow' }) })).status, 400);

  const ok = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ chatId: 'chat-owner', decision: 'session' }) });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, minutes: 60 });
  assert.equal(await pending, 'session');
  assert.deepEqual(opened, [{ id: 'dev-1', minutes: 60, opts: { workspace: '/project' } }]);
});

test('emulator status/start/stop need an owner session with CSRF and scope, answer no-store, and stop honours device leases', async t => {
  auth.setPassword('android-emulator-route-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const calls = [];
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), emulatorService: {
    status: async () => { calls.push('status'); return { running: [] }; },
    start: async avd => { calls.push(`start:${avd}`); return { serial: 'emulator-5554', avd, port: 5554 }; },
    stop: async serial => { calls.push(`stop:${serial}`); return { serial, stopped: true }; },
  } });
  const { getDeviceLeaseManager } = await import('../lib/android/device-lease.js');
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { getDeviceLeaseManager().release('emulator-5554', 'mcp:other'); return new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/emulator/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const body = JSON.stringify({ avd: 'Pixel_9', serial: 'emulator-5554' });
  assert.equal((await fetch(base + 'status?workspaceFolder=/project')).status, 401);
  for (const route of ['start', 'stop']) {
    assert.equal((await fetch(`${base}${route}?workspaceFolder=/project`, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body })).status, 403);
    for (const field of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await fetch(`${base}${route}?workspaceFolder=/project`, { method: 'POST', headers: { ...headers, [field]: '1' }, body })).status, 403);
    assert.equal((await fetch(`${base}${route}`, { method: 'POST', headers, body })).status, 400);
  }
  assert.deepEqual(calls, []);
  const status = await fetch(base + 'status?workspaceFolder=/project', { headers });
  assert.equal(status.status, 200); assert.equal(status.headers.get('cache-control'), 'no-store');
  const started = await fetch(base + 'start?workspaceFolder=/project', { method: 'POST', headers, body });
  assert.equal(started.status, 202); assert.equal(started.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(base + 'stop?workspaceFolder=/project', { method: 'POST', headers, body: JSON.stringify({ serial: 'usb123' }) })).status, 400);
  assert.equal((await fetch(base + 'stop?workspaceFolder=/project', { method: 'POST', headers, body })).status, 200);
  getDeviceLeaseManager().acquire('emulator-5554', 'mcp:other', { ttlMs: 60_000 });
  const busy = await fetch(base + 'stop?workspaceFolder=/project', { method: 'POST', headers, body });
  assert.equal(busy.status, 409); assert.deepEqual(await busy.json(), { ok: false, error: 'device-busy' });
  assert.deepEqual(calls, ['status', 'start:Pixel_9', 'stop:emulator-5554']);
});

test('pool panel status exposes scoped queue, module and lease deadlines without a foreign queue count', async t => {
  const { getDeviceLeaseManager } = await import('../lib/android/device-lease.js');
  const leases = getDeviceLeaseManager();
  leases.acquire('emulator-5554', 'test-run:panel');
  t.after(() => leases.release('emulator-5554', 'test-run:panel'));
  auth.setPassword('android-pool-status-test');
  const token = auth.createSession();
  const app = express(); app.use(express.json());
  const scopes = [];
  registerAndroidRoutes(app, {
    readSettings: () => ({}),
    emulatorService: { status: async ({ workspace }) => { scopes.push(workspace); return { starting: 1, running: [{ serial: 'emulator-5554', moduleId: 'mobile', pinned: true, logs: 'boot diagnostics' }] }; } },
    pool: { getQueueStatus: ({ workspace }) => { scopes.push(workspace); return { queueLength: 99, queued: [{ position: 4, compatiblePosition: 1, moduleId: 'mobile' }] }; }, poolConfig: () => ({ idleShutdownMs: 1800000 }) },
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/devices/android/emulator/status?workspaceFolder=/project`, { headers: { cookie: `cr_session=${token}` } });
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.deepEqual(scopes, ['/project', '/project']);
  assert.equal(status.queue.queueLength, 1);
  assert.equal(status.running[0].moduleId, 'mobile');
  assert.equal(status.running[0].lease.ownerType, 'test-run');
  assert.ok(Date.parse(status.running[0].lease.expiresAt));
  assert.equal(status.running[0].pinned, true);
  assert.equal(status.idleShutdownMs, 1800000);
});

test('AVD approval is owner-only: restricted callers are refused and the owner makes the start possible', async t => {
  auth.setPassword('android-avd-approve-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const emulator = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/fake-sdk' },
    runner: async () => 'Pixel_9\nBound_1\n',
    adbRunner: async () => 'List of devices attached\n',
    findProcesses: () => [],
    fsModule: { existsSync: () => true, accessSync: () => {} },
    spawn: () => ({ pid: 4242, stdout: null, stderr: null, once() {}, unref() {} }),
    inspectProcess: () => null,
    getAdbPath: () => 'adb',
    platform: 'linux',
  });
  await emulator.approveAvd('Bound_1', { mode: 'project', project: '/other' });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), emulatorService: emulator });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/emulator/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const post = (route, body, custom = headers, query = '?workspaceFolder=/project') => fetch(base + route + query, { method: 'POST', headers: custom, body: JSON.stringify(body) });
  const clean = { avd: 'Pixel_9', mode: 'clean' };

  const before = await post('start', { avd: 'Pixel_9' });
  assert.equal(before.status, 403); assert.deepEqual(await before.json(), { ok: false, error: 'avd-unassigned' });

  assert.equal((await post('approve', clean, { 'content-type': 'application/json' })).status, 401);
  assert.equal((await post('approve', clean, { cookie: headers.cookie, 'content-type': 'application/json' })).status, 403);
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await post('approve', clean, { ...headers, [field]: '1' })).status, 403);
  for (const kind of [{ agentSession: true }, { browserPreview: true }]) {
    const other = auth.createSession(kind);
    assert.equal((await post('approve', clean, { ...headers, cookie: `cr_session=${other}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(other) })).status, 403);
  }
  assert.equal((await post('approve', clean, headers, '')).status, 400);
  assert.equal(emulator.getAvdBinding('Pixel_9'), null);

  assert.equal((await post('approve', { avd: 'Pixel_9', mode: 'steal' })).status, 400);
  assert.equal((await post('approve', { avd: 'Missing', mode: 'clean' })).status, 404);
  for (const mode of ['clean', 'project']) {
    const taken = await post('approve', { avd: 'Bound_1', mode });
    assert.equal(taken.status, 409); assert.deepEqual(await taken.json(), { ok: false, error: 'avd-already-assigned' });
  }
  assert.equal(emulator.getAvdBinding('Bound_1').project, '/other');

  const approved = await post('approve', clean);
  assert.equal(approved.status, 200); assert.deepEqual(await approved.json(), { ok: true, avd: 'Pixel_9', mode: 'clean' });
  assert.equal((await post('start', { avd: 'Pixel_9' })).status, 202);
  assert.equal(emulator.getAvdBinding('Pixel_9').project, '/project');
});
