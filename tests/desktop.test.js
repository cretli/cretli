import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDesktopService, validateInput, validateFrameOptions, MAX_TEXT } from '../lib/desktop/service.js';
import { windowsHelperEnv } from '../lib/desktop/windows-env.js';
import { registerDesktopRoutes } from '../lib/desktop/routes.js';

function fakeHelper() {
  const events = [];
  return { events, closed: false, async call(event) { events.push(event); return { ok: true, jpeg: Buffer.from('jpeg').toString('base64'), cursorX: 0.25, cursorY: 0.75 }; }, close() { this.closed = true; } };
}

test('desktop validates input and refuses executable or unbounded payloads', () => {
  for (const event of [null, {}, { type: 'exec', text: 'whoami' }, { type: 'text', text: 'x'.repeat(MAX_TEXT + 1) }, { type: 'key', key: 255, down: true }, { type: 'pointer', x: NaN, y: 0, action: 'down' }, { type: 'pointer', x: -1, y: 0, action: 'down' }]) {
    assert.throws(() => validateInput(event), { code: 'invalid-input' });
  }
  assert.deepEqual(validateInput({ type: 'text', text: 'Zażółć', ignored: 'value' }), { type: 'text', text: 'Zażółć' });
  assert.equal(validateInput({ type: 'pointer', x: 0.5, y: 1, action: 'wheel', delta: 999 }).delta, 120);
  for (const key of [91, 186, 222, 96]) assert.equal(validateInput({ type: 'key', key, down: true }).key, key);
  assert.deepEqual(validateFrameOptions({ quality: 5, maxSize: 99999, force: 'yes' }), { quality: 20, maxSize: 2560, force: false });
  assert.deepEqual(validateFrameOptions({ quality: 'x' }), { quality: 70, maxSize: 1280, force: false });
});

test('unchanged frames carry no image; recoverable helper errors keep the session', async () => {
  const helper = fakeHelper(); let reply = { ok: true, same: true, cursorX: 0.1, cursorY: 0.2 };
  helper.call = async (event) => { helper.events.push(event); if (reply instanceof Error) throw reply; return reply; };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  const { id } = await service.start('owner');
  const frame = await service.frame('owner', id, { quality: 40, maxSize: 800 });
  assert.equal(frame.jpeg, null);
  assert.deepEqual(helper.events.at(-1), { type: 'frame', quality: 40, maxSize: 800, force: false });
  reply = Object.assign(new Error('desktop-unavailable'), { code: 'desktop-unavailable' });
  await assert.rejects(service.frame('owner', id), { code: 'desktop-unavailable' });
  assert.equal(helper.closed, false);
  reply = Object.assign(new Error('helper-exited'), { code: 'helper-exited' });
  await assert.rejects(service.frame('owner', id), { code: 'helper-exited' });
  assert.equal(helper.closed, true);
});

test('background keepalive holds the session past the normal lease and pings the helper', async () => {
  const helper = fakeHelper();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, leaseMs: 20, helperPingMs: 10, maxBackgroundMs: 60000 });
  const { id } = await service.start('owner');
  const held = await service.keepalive('owner', id, { background: true, minutes: 1 });
  assert.equal(held.background, true);
  assert.equal(helper.events.at(-1).type, 'release');
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(helper.closed, false);
  assert.ok(helper.events.filter((e) => e.type === 'keepalive').length >= 2);
  // Any foreground request returns to the short lease and stops the server-side pings.
  await service.frame('owner', id);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(helper.closed, true);
});

test('clipboard needs control, bounds text, and the same owner may replace its stale session', async () => {
  const helper = fakeHelper();
  helper.call = async (event) => { helper.events.push(event); return { ok: true, text: 'from pc' }; };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  const { id } = await service.start('owner');
  await assert.rejects(service.clipboardSet('owner', id, 'x', true), { code: 'control-disabled' });
  await assert.rejects(service.clipboardGet('owner', id), { code: 'control-disabled' });
  await service.control('owner', id, true);
  await assert.rejects(service.clipboardSet('owner', id, ''), { code: 'invalid-input' });
  await service.clipboardSet('owner', id, 'line 1\nline 2', true);
  assert.deepEqual(helper.events.at(-1), { type: 'clipboard-set', text: 'line 1\nline 2', down: true });
  assert.deepEqual(await service.clipboardGet('owner', id), { text: 'from pc' });
  await assert.rejects(service.start('other'), { code: 'desktop-busy' });
  const next = await service.start('owner');
  assert.notEqual(next.id, id);
  await assert.rejects(service.frame('owner', id), { code: 'session-expired' });
  service.dispose();
});

test('desktop session is exclusive, owner-bound, expires and closes helper', async () => {
  const helper = fakeHelper(); let now = 0;
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, now: () => now });
  const { id } = await service.start('owner');
  await assert.rejects(service.start('other'), { code: 'desktop-busy' });
  await assert.rejects(service.frame('other', id), { code: 'session-expired' });
  assert.equal((await service.frame('owner', id)).jpeg.toString(), 'jpeg');
  await assert.rejects(service.input('owner', id, { type: 'key', key: 90, down: true }), { code: 'control-disabled' });
  await service.control('owner', id, true);
  await service.input('owner', id, { type: 'key', key: 90, down: true });
  assert.equal(helper.events.at(-1).key, 90);
  await service.control('owner', id, false);
  assert.equal(helper.events.at(-1).type, 'release');
  now = 30 * 60 * 1000 + 1;
  await assert.rejects(service.frame('owner', id), { code: 'session-expired' });
  assert.equal(helper.closed, true);
});

test('desktop defaults off and expires abandoned sessions without a browser stop', async () => {
  await assert.rejects(createDesktopService({ enabled: false }).start('owner'), { code: 'desktop-disabled' });
  const helper = fakeHelper();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, leaseMs: 10 });
  const { id } = await service.start('owner');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(helper.closed, true);
  await assert.rejects(service.input('owner', id, { type: 'release' }), { code: 'session-expired' });
});

test('helper failure releases the exclusive desktop slot', async () => {
  const helper = fakeHelper(); helper.call = async () => { throw new Error('unavailable'); };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  await assert.rejects(service.start('owner'), /unavailable/);
  assert.equal(helper.closed, true);
  await assert.rejects(service.start('owner'), /unavailable/);
});

test('desktop routes require real owner session and CSRF; reject agents and preview sessions', async (t) => {
  auth.setPassword('desktop-test-password');
  const token = auth.createSession();
  // A fake video probe: status must never spawn a real ffmpeg probe in tests.
  const service = createDesktopService({ enabled: true, supported: true, launch: fakeHelper, video: { status: () => ({ available: false, reason: 'ffmpeg-missing' }), detect: async () => ({ available: false }), start() { throw new Error('unused'); } } });
  t.after(() => service.dispose());
  const app = express(); app.use(express.json());
  registerDesktopRoutes(app, { service });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/desktop/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  assert.equal((await fetch(base + 'status')).status, 401);
  for (const options of [{ agentSession: true }, { browserPreview: true }]) {
    const restricted = auth.createSession(options);
    assert.equal((await fetch(base + 'status', { headers: { cookie: `cr_session=${restricted}` } })).status, 403);
  }
  assert.equal((await fetch(base + 'start', { method: 'POST', headers: { cookie: headers.cookie } })).status, 403);
  assert.equal((await (await fetch(base + 'status', { headers })).json()).session, 'none');
  const start = await fetch(base + 'start', { method: 'POST', headers, body: '{}' });
  assert.equal(start.status, 200);
  assert.equal(start.headers.get('cache-control'), 'no-store');
  const { id } = await start.json();
  assert.equal((await (await fetch(base + 'status', { headers })).json()).session, 'own');
  const other = auth.createSession();
  assert.equal((await (await fetch(base + 'status', { headers: { cookie: `cr_session=${other}` } })).json()).session, 'other');
  assert.equal((await fetch(base + 'frame', { method: 'POST', headers: { ...headers, cookie: `cr_session=${other}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(other) }, body: JSON.stringify({ id }) })).status, 410);
  const frame = await fetch(base + 'frame', { method: 'POST', headers, body: JSON.stringify({ id }) });
  assert.equal(frame.status, 200); assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  assert.equal(frame.headers.get('cache-control'), 'no-store');
  assert.equal(frame.headers.get('x-desktop-cursor-x'), '0.25'); assert.equal(frame.headers.get('x-desktop-cursor-y'), '0.75');
  assert.equal((await fetch(base + 'stop', { method: 'POST', headers, body: JSON.stringify({ id }) })).status, 200);
});

test('Windows helper restores a missing WSL interop endpoint without overwriting a working one', () => {
  const env = { PATH: '/bin', OTHER: 'kept' };
  const options = { env, release: 'microsoft-standard-WSL2', list: () => ['3055_interop', '1_interop', 'not-a-socket'], isSocket: () => true };
  assert.deepEqual(windowsHelperEnv(options), { ...env, WSL_INTEROP: '/run/WSL/1_interop' });
  const inherited = { ...env, WSL_INTEROP: '/run/WSL/3055_interop' };
  assert.equal(windowsHelperEnv({ ...options, env: inherited }), inherited);
  assert.equal(windowsHelperEnv({ ...options, release: 'Linux' }), env);
  assert.equal(windowsHelperEnv({ ...options, isSocket: () => false }), env);
  assert.equal(windowsHelperEnv({ ...options, list: () => { throw new Error('missing'); } }), env);
});

test('display configuration validates target and dimensions, binds ownership and keeps recoverable errors in session', async () => {
  const events = [];
  const catalog = { displays: [{ id: '\\\\.\\DISPLAY1', primary: true, width: 1920, height: 1080, modes: [] }] };
  const helper = { async call(e) {
    events.push(e);
    if (e.type === 'display-set' && JSON.parse(e.text).width === 999) throw Object.assign(new Error('unsupported-resolution'), { code: 'unsupported-resolution' });
    return { ok: true, display: catalog };
  }, close() {} };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  const { id } = await service.start('owner');
  const selection = { target: 'primary', device: '\\\\.\\DISPLAY1', width: 1280, height: 720 };
  await assert.rejects(service.configureDisplay('other', id, selection), { code: 'session-expired' });
  for (const invalid of [{ ...selection, device: 'C:\\file' }, { ...selection, width: -1 }, { ...selection, width: 10000 }, { ...selection, target: 'exec' }, { ...selection, width: 7680, height: 7680 }]) {
    await assert.rejects(service.configureDisplay('owner', id, invalid), { code: 'invalid-display' });
  }
  assert.deepEqual(await service.configureDisplay('owner', id, selection), catalog);
  assert.deepEqual(JSON.parse(events.at(-1).text), selection);
  await assert.rejects(service.configureDisplay('owner', id, { ...selection, width: 999 }), { code: 'unsupported-resolution' });
  assert.deepEqual(await service.displays('owner', id), catalog);
  assert.deepEqual(await service.restoreDisplay('owner', id), catalog);
  assert.equal(events.at(-1).type, 'display-restore');
  service.dispose();
});

test('virtual setup is bounded, feature-gated and launches only the fixed setup workflow', async () => {
  const calls = [];
  const service = createDesktopService({ enabled: true, supported: true, setup: async (...args) => { calls.push(args); return { started: true }; } });
  await assert.rejects(service.installVirtual('640', 1280), { code: 'invalid-display' });
  assert.deepEqual(await service.installVirtual(604, 1252), { started: true });
  assert.deepEqual(calls, [[604, 1252]]);
  await assert.rejects(service.installVirtual(604, 1252), { code: 'desktop-busy' });
  await assert.rejects(createDesktopService({ enabled: false }).installVirtual(604, 1252), { code: 'desktop-disabled' });
});

const deferredStart = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const nextTurn = () => new Promise((r) => setImmediate(r));
const panelClient = 'panel-client', widgetClient = 'widget-client';

test('client start ownership, orphan resume, manual replacement, anonymous compatibility and validation', async (t) => {
  const service = createDesktopService({ enabled: true, supported: true, launch: fakeHelper });
  t.after(() => service.dispose());
  let { id } = await service.start('owner', { client: widgetClient, resume: true });
  await assert.rejects(service.start('owner', { client: panelClient, resume: true }), { code: 'session-replaced', status: 409 });
  await service.frame('owner', id);
  for (const resume of [true, false]) await assert.rejects(service.start('other', { client: widgetClient, resume }), { code: 'desktop-busy' });
  const orphan = await service.start('owner', { client: widgetClient, resume: true });
  assert.notEqual(orphan.id, id);
  ({ id } = await service.start('owner', { client: panelClient }));
  await service.frame('owner', id);
  const anonymous = await service.start('owner');
  assert.notEqual(anonymous.id, id);
  const anonymousResume = await service.start('owner', { resume: true });
  assert.notEqual(anonymousResume.id, anonymous.id);
  for (const options of [{ client: '' }, { client: 'a'.repeat(65) }, { client: 1 }, { resume: 'true' }]) await assert.rejects(service.start('owner', options), { code: 'invalid-input' });
});

for (const order of ['resume-first', 'manual-first', 'two-manual']) {
  test(`start reservation while helper closes: ${order}`, async (t) => {
    const gate = deferredStart(); let count = 0;
    const service = createDesktopService({ enabled: true, supported: true, launch: () => { const h = fakeHelper(); if (++count === 1) h.close = () => gate.promise; return h; } });
    t.after(() => service.dispose());
    await service.start('owner', { client: panelClient });
    const first = service.start('owner', { client: order === 'resume-first' ? panelClient : widgetClient, resume: order === 'resume-first' });
    const firstResult = first.then((value) => ({ value }), (error) => ({ error }));
    assert.equal(service.status('owner').session, 'own');
    assert.equal(service.status('other').session, 'other');
    await assert.rejects(service.start('other', { client: panelClient }), { code: 'desktop-busy' });
    const second = service.start('owner', { client: order === 'manual-first' ? panelClient : order === 'two-manual' ? panelClient : widgetClient, resume: order === 'manual-first' });
    const secondResult = second.then((value) => ({ value }), (error) => ({ error }));
    gate.resolve();
    const [a, b] = await Promise.all([firstResult, secondResult]);
    const winner = order === 'manual-first' ? a : b, loser = order === 'manual-first' ? b : a;
    assert.equal(loser.error.code, 'session-replaced');
    await service.frame('owner', winner.value.id);
  });
}

test('resume cannot cancel a manual start waiting for ping; replaced failed ping maps to session-replaced', async (t) => {
  for (const failPing of [false, true]) {
    const ping = deferredStart(); let count = 0;
    const service = createDesktopService({ enabled: true, supported: true, launch: () => { const h = fakeHelper(); if (++count === 1) h.call = () => ping.promise; return h; } });
    t.after(() => service.dispose());
    const first = service.start('owner', { client: widgetClient });
    const result = first.then((value) => ({ value }), (error) => ({ error }));
    await assert.rejects(service.start('owner', { client: panelClient, resume: true }), { code: 'session-replaced' });
    if (failPing) {
      const winner = await service.start('owner', { client: panelClient });
      ping.reject(Object.assign(new Error('helper-unavailable'), { code: 'helper-unavailable' }));
      assert.equal((await result).error.code, 'session-replaced');
      await service.frame('owner', winner.id);
    } else {
      ping.resolve({ ok: true });
      await service.frame('owner', (await result).value.id);
    }
    await nextTurn();
  }
});


test('F1 HTTP status hides another owner secure-session activity', async (t) => {
  auth.setPassword('desktop-owner-status-test');
  const owner = auth.createSession(), other = auth.createSession();
  const service = createDesktopService({ enabled: true, supported: true,
    launch: () => ({ ...fakeHelper(), async call() { return { ok: true, system: true, desktop: 'Winlogon' }; } }),
    video: { status: () => ({ available: false }), detect: async () => ({ available: false }), start() { throw new Error('unused'); } },
    secure: { status: () => ({ installed: true, current: true, enabled: true }), token: () => 'test-token' },
  });
  t.after(() => service.dispose());
  const app = express(); app.use(express.json()); registerDesktopRoutes(app, { service });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/desktop/status`;
  const read = async (token) => (await fetch(url, { headers: { cookie: `cr_session=${token}` } })).json();
  const before = await read(other);
  const started = await (await fetch(url.replace(/status$/, 'start'), { method: 'POST', headers: { cookie: `cr_session=${owner}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(owner), 'content-type': 'application/json' }, body: JSON.stringify({ client: 'owner-client' }) })).json();
  assert.equal(started.secure, true); assert.equal(started.desktop, 'Winlogon');
  assert.equal((await read(owner)).secure.active, true);
  const after = await read(other);
  assert.equal(after.session, 'other'); assert.equal(after.secure.active, false);
  assert.deepEqual(after, { ...before, session: 'other' });
  assert.equal(JSON.stringify(after).includes(started.id), false);
  assert.equal(service.status().secure.active, false);
});

test('F6 secure/enabled reports secure.active for the owner', async (t) => {
  auth.setPassword('desktop-owner-secure-switch');
  const owner = auth.createSession();
  const service = createDesktopService({ enabled: true, supported: true,
    launch: () => ({ ...fakeHelper(), async call() { return { ok: true, system: true }; } }),
    video: { status: () => ({ available: false }), detect: async () => ({ available: false }), start() { throw new Error('unused'); } },
    secure: { status: () => ({ installed: true, current: true, enabled: true }), token: () => 'test-token' },
  });
  t.after(() => service.dispose());
  const app = express(); app.use(express.json()); registerDesktopRoutes(app, { service, secureSwitch: () => true });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const post = (path, body) => fetch(`http://127.0.0.1:${server.address().port}/api/desktop/${path}`, { method: 'POST', headers: { cookie: `cr_session=${owner}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(owner), 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  await post('start', { client: 'owner-client' });
  assert.equal((await post('secure/enabled', { enabled: true })).secure.active, true);
});
