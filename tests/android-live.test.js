import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { MAX_SCREENSHOT_BYTES } from '../lib/android/adb.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidLiveService, parseRawScreencap, validateInput, inputArgs, LIVE_QUALITY } from '../lib/android/live.js';

function raw(width = 2, height = 3, header = 12) {
  const b = Buffer.alloc(header + width * height * 4, 255);
  b.writeUInt32LE(width, 0); b.writeUInt32LE(height, 4); b.writeUInt32LE(1, 8);
  return b;
}
function fixture(options = {}) {
  const calls = [];
  let bytes = raw(), authorized = true;
  const service = createAndroidLiveService({
    getAdbPath: () => '/sdk/adb',
    runner: async (file, args, limits) => { calls.push({ file, args, limits }); return args[0] === 'devices' ? Buffer.from(authorized ? 'usb123 device\nemulator-5554 device\noff offline\n' : '') : args.includes('screencap') ? bytes : Buffer.alloc(0); },
    encode: async (_screen, preset) => { assert.ok(Object.values(LIVE_QUALITY).includes(preset)); return Buffer.from('JPEG'); },
    leases: createDeviceLeaseManager(),
    ...options,
  });
  return { service, calls, setFrame: (value) => { bytes = value; }, disconnect: () => { authorized = false; } };
}

test('raw screencap accepts both headers and rejects format, length and dimension violations', () => {
  for (const header of [12, 16]) {
    const screen = parseRawScreencap(raw(2, 3, header));
    assert.equal(screen.width, 2); assert.equal(screen.height, 3); assert.equal(screen.orientation, 'portrait'); assert.equal(screen.pixels.length, 24);
  }
  assert.equal(parseRawScreencap(raw(3, 2)).orientation, 'landscape');
  const badFormat = raw(); badFormat.writeUInt32LE(2, 8);
  const badWidth = raw(); badWidth.writeUInt32LE(8193, 0);
  const zero = raw(); zero.writeUInt32LE(0, 0);
  for (const b of [Buffer.alloc(0), badFormat, badWidth, zero, raw().subarray(0, 20), Buffer.alloc(MAX_SCREENSHOT_BYTES + 1)]) assert.throws(() => parseRawScreencap(b), { code: 'invalid-screenshot' });
});

test('input validation, shell quoting, key whitelist and rotated screen coordinates', () => {
  for (const code of [3, 4, 187, 66, 67, 61, 111, 19, 20, 21, 22, 23, 24, 25, 26, 82]) assert.equal(validateInput({ type: 'key', code }).code, code);
  for (const event of [null, [], { type: 'key', code: '4' }, { type: 'key', code: 1 }, { type: 'tap', x: NaN, y: 0 }, { type: 'tap', x: 1.1, y: 0 }, { type: 'hold', x: 0, y: 0, ms: 3001 }, { type: 'text', text: 'a'.repeat(513) }, { type: 'swipe', x1: 0, y1: 0, x2: 1, y2: 1, durationMs: 1.5 }]) assert.throws(() => validateInput(event), { code: 'invalid-input' });
  for (const text of ['hello\nworld', 'żółć', '\t', '\0', '\x7f']) assert.throws(() => validateInput({ type: 'text', text }), { code: 'text-unsupported' });
  for (const [text, quoted] of [["a'b", "'a'\\''b'"], ['a;id', "'a;id'"], ['$(id)', "'$(id)'"], ['a b', "'a%sb'"], ['`id`', "'`id`'"]]) {
    assert.deepEqual(inputArgs(validateInput({ type: 'text', text })), ['input', 'text', quoted]);
  }
  const tap = validateInput({ type: 'tap', x: 1, y: 0.5 });
  assert.deepEqual(inputArgs(tap, { width: 101, height: 201 }), ['input', 'tap', '100', '100']);
  assert.deepEqual(inputArgs(tap, { width: 201, height: 101 }), ['input', 'tap', '200', '50']);
  assert.deepEqual(inputArgs(validateInput({ type: 'hold', x: 1, y: 0, ms: 3000 }), { width: 201, height: 101 }), ['input', 'swipe', '200', '0', '200', '0', '3000']);
  assert.deepEqual(inputArgs(validateInput({ type: 'swipe', x1: 0, y1: 1, x2: 1, y2: 0, durationMs: 100 }), { width: 201, height: 101 }), ['input', 'swipe', '0', '100', '200', '0', '100']);
  assert.throws(() => inputArgs(tap), { code: 'frame-required' });
});

test('sessions reserve authorized devices, enforce owner/control, deduplicate frames and use latest orientation', async (t) => {
  const f = fixture(), s = f.service; t.after(() => s.dispose());
  await assert.rejects(s.start('', 'usb123'), { code: 'forbidden' });
  await assert.rejects(s.start('owner', 'x;id'), { code: 'invalid-serial' });
  await assert.rejects(s.start('owner', 'usb123', '__proto__'), { code: 'invalid-quality' });
  await assert.rejects(s.start('owner', 'off'), { code: 'device-not-active' });
  const { id } = await s.start('owner', 'usb123'); assert.match(id, /^[a-f0-9]{48}$/);
  await assert.rejects(s.start('owner2', 'usb123'), { code: 'android-busy' });
  const other = await s.start('owner2', 'emulator-5554', 'low'); assert.notEqual(other.id, id);
  for (const action of [() => s.frame('other', id), () => s.input('other', id, { type: 'key', code: 4 })]) await assert.rejects(action(), { code: 'session-expired' });
  assert.throws(() => s.control('other', id, true), { code: 'session-expired' });
  assert.throws(() => s.stop('other', id), { code: 'session-expired' });
  await assert.rejects(s.input('owner', id, { type: 'key', code: 4 }), { code: 'control-disabled' });
  s.control('owner', id, true);
  const first = await s.frame('owner', id); assert.equal(first.jpeg.toString(), 'JPEG');
  assert.equal((await s.frame('owner', id)).jpeg, null);
  const capture = f.calls.find((c) => c.args.includes('screencap')); assert.deepEqual(capture.args, ['-s', 'usb123', 'exec-out', 'screencap']); assert.equal(capture.limits.maxBuffer, MAX_SCREENSHOT_BYTES);
  f.setFrame(raw(3, 2, 16)); assert.equal((await s.frame('owner', id)).orientation, 'landscape');
  await s.input('owner', id, { type: 'tap', x: 1, y: 1 });
  assert.deepEqual(f.calls.at(-1).args, ['-s', 'usb123', 'shell', 'input', 'tap', '2', '1']);
  f.disconnect(); await assert.rejects(s.frame('owner', id), { code: 'device-not-active' });
  await assert.rejects(s.frame('owner', id), { code: 'session-expired' });
});

test('single capture in flight; input proceeds independently; stop discards late results', async (t) => {
  let release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { entered = resolve; });
  const f = fixture({ encode: async () => { entered(); await gate; return Buffer.from('JPEG'); } });
  const s = f.service; t.after(() => s.dispose());
  const { id } = await s.start('owner', 'usb123'); s.control('owner', id, true);
  const pending = s.frame('owner', id); await started;
  await assert.rejects(s.frame('owner', id), { code: 'android-busy' });
  await s.input('owner', id, { type: 'key', code: 4 });
  s.stop('owner', id); release(); await assert.rejects(pending, { code: 'session-expired' });
  assert.ok((await s.start('owner', 'usb123')).id);
});

test('leases, hard expiry, start race and capture failure release reservations', async (t) => {
  let time = 0;
  const f = fixture({ now: () => time, leaseMs: 10000000 }), s = f.service; t.after(() => s.dispose());
  const a = s.start('owner', 'usb123'); await assert.rejects(s.start('owner', 'usb123'), { code: 'android-busy' }); const { id } = await a;
  time = 30 * 60 * 1000; await assert.rejects(s.frame('owner', id), { code: 'session-expired' });
  const next = await s.start('owner', 'usb123'); f.setFrame(Buffer.alloc(12));
  await assert.rejects(s.frame('owner', next.id), { code: 'invalid-screenshot' });
  assert.ok((await s.start('owner', 'usb123')).id);
  const idle = fixture({ now: () => time, leaseMs: 100 }); t.after(() => idle.service.dispose());
  const lease = await idle.service.start('owner', 'usb123'); time += 100;
  await assert.rejects(idle.service.frame('owner', lease.id), { code: 'session-expired' });
});

test('live routes enforce owner browser auth, CSRF, workspace and return JPEG/204 metadata', async (t) => {
  auth.setPassword('android-live-test');
  const token = auth.createSession(), other = auth.createSession();
  const f = fixture(); t.after(() => f.service.dispose());
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { liveService: f.service, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/live/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const post = (name, body, h = headers, query = '?workspaceFolder=/project') => fetch(base + name + query, { method: 'POST', headers: h, body: JSON.stringify(body) });
  assert.equal((await post('start', { serial: 'usb123' }, {})).status, 401);
  assert.equal((await post('start', { serial: 'usb123' }, { ...headers, [auth.AUTH_CSRF_HEADER]: '' })).status, 403);
  assert.equal((await post('start', { serial: 'usb123' }, headers, '')).status, 400);
  for (const name of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await post('start', { serial: 'usb123' }, { ...headers, [name]: '1' })).status, 403);
  const response = await post('start', { serial: 'usb123' }); assert.equal(response.status, 200); const { id } = await response.json();
  assert.equal((await post('frame', { id }, { ...headers, cookie: `cr_session=${other}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(other) })).status, 410);
  for (const status of [200, 204]) {
    const frame = await post('frame', { id }); assert.equal(frame.status, status);
    assert.equal(frame.headers.get('x-android-width'), '2'); assert.equal(frame.headers.get('x-android-height'), '3'); assert.equal(frame.headers.get('x-android-orientation'), 'portrait');
    assert.equal(frame.headers.get('cache-control'), 'no-store'); assert.equal(frame.headers.get('x-content-type-options'), 'nosniff');
    if (status === 200) { assert.equal(frame.headers.get('content-type'), 'image/jpeg'); assert.equal(await frame.text(), 'JPEG'); }
  }
  assert.equal((await post('control', { id, enabled: true })).status, 200);
  assert.equal((await post('input', { id, event: { type: 'text', text: "a';$(id)" } })).status, 200);
  const events = await post('events', { id, after: 0 }); assert.equal(events.status, 200);
  assert.equal(events.headers.get('cache-control'), 'no-store'); assert.equal(events.headers.get('x-content-type-options'), 'nosniff');
  const listed = await events.text(); assert.equal(listed.includes('$(id)'), false);
  assert.deepEqual(JSON.parse(listed).events.map((e) => [e.actor, e.kind, e.phase, e.length]), [['human', 'text', 'start', 8], ['human', 'text', 'result', 8]]);
  assert.equal((await post('events', { id, after: -1 })).status, 400);
  assert.equal((await post('events', { id, after: 0 }, { ...headers, [auth.AUTH_CSRF_HEADER]: '' })).status, 403);
  for (const name of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await post('events', { id, after: 0 }, { ...headers, [name]: '1' })).status, 403);
  assert.equal((await post('events', { id, after: 0 }, headers, '?workspaceFolder=/elsewhere')).status, 403);
  assert.equal((await post('events', { id, after: 0 }, { ...headers, cookie: `cr_session=${other}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(other) })).status, 410);
  assert.equal((await post('stop', { id })).status, 200);
});

test('native sharp encodes real RGBA into JPEG with configured bounds', async (t) => {
  const f = fixture({ encode: undefined }); t.after(() => f.service.dispose());
  const { id } = await f.service.start('owner', 'usb123', 'high');
  const frame = await f.service.frame('owner', id);
  assert.equal(frame.jpeg.readUInt16BE(0), 0xffd8);
});

test('input lane rejects backlog and rechecks control after pending discovery', async (t) => {
  let block = false, release, entered;
  const gate = new Promise((resolve) => { release = resolve; });
  const waiting = new Promise((resolve) => { entered = resolve; });
  let injected = 0;
  const f = fixture({ runner: async (_file, args) => {
    if (args[0] === 'devices') {
      if (block) { entered(); await gate; }
      return Buffer.from('usb123 device\n');
    }
    injected++; return Buffer.alloc(0);
  } });
  const s = f.service; t.after(() => s.dispose());
  const { id } = await s.start('owner', 'usb123'); s.control('owner', id, true); block = true;
  const pending = s.input('owner', id, { type: 'key', code: 4 }); await waiting;
  await assert.rejects(s.input('owner', id, { type: 'key', code: 4 }), { code: 'android-busy' });
  s.control('owner', id, false); release(); await assert.rejects(pending, { code: 'control-disabled' });
  assert.equal(injected, 0);
  block = false; s.control('owner', id, true); await s.input('owner', id, { type: 'key', code: 4 }); assert.equal(injected, 1);
});

test('observer gets frames during a runner lease, its control/input are observer-read-only; control conflicts with device-busy', async (t) => {
  const leases = createDeviceLeaseManager();
  const f = fixture({ leases }), s = f.service; t.after(() => s.dispose());
  leases.acquire('usb123', 'test-run:run1', { ttlMs: 60000 });
  await assert.rejects(s.start('owner', 'usb123'), (err) => err.code === 'device-busy' && err.ownerType === 'test-run');
  await assert.rejects(s.start('owner', 'usb123', 'medium', 'spy'), { code: 'invalid-mode' });
  const observer = await s.start('owner', 'usb123', 'medium', 'observe');
  assert.equal(observer.mode, 'observe');
  assert.equal((await s.frame('owner', observer.id)).jpeg.toString(), 'JPEG');
  assert.throws(() => s.control('owner', observer.id, true), { code: 'observer-read-only', status: 403 });
  await assert.rejects(s.input('owner', observer.id, { type: 'key', code: 4 }), { code: 'observer-read-only' });
  assert.equal(f.calls.filter((c) => c.args.includes('input')).length, 0);
  await assert.rejects(s.start('owner2', 'usb123', 'low', 'observe'), { code: 'android-busy' });
  assert.equal(leases.get('usb123').ownerType, 'test-run');
  s.stop('owner', observer.id);

  // A control session holds a live lease, which other owners see and which stop releases.
  leases.release('usb123', 'test-run:run1');
  const control = await s.start('owner', 'usb123');
  assert.equal(leases.get('usb123').ownerType, 'live');
  assert.throws(() => leases.acquire('usb123', 'mcp:chatA'), { code: 'device-busy' });
  s.control('owner', control.id, true); await s.frame('owner', control.id);
  await s.input('owner', control.id, { type: 'key', code: 4 });
  s.stop('owner', control.id);
  assert.equal(leases.get('usb123'), null);
});

test('live input shares the per-serial slot with other device-changing work', async (t) => {
  const leases = createDeviceLeaseManager();
  const f = fixture({ leases }), s = f.service; t.after(() => s.dispose());
  const { id } = await s.start('owner', 'usb123'); s.control('owner', id, true);
  let release; const gate = new Promise((r) => { release = r; });
  const busy = leases.withDeviceSlot('usb123', () => gate);
  const pending = s.input('owner', id, { type: 'key', code: 4 });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.calls.filter((c) => c.args.includes('keyevent')).length, 0);
  release(); await busy; await pending;
  assert.equal(f.calls.filter((c) => c.args.includes('keyevent')).length, 1);
});

test('observe is project scoped and takeover rechecks policy after the foreign owner releases', async t => {
  const leases = createDeviceLeaseManager();
  let allowed = true;
  const emulator = {
    assertAccessible(_serial, { workspace }) {
      if (workspace !== '/project-a' || !allowed) throw Object.assign(new Error('device-not-in-pool'), { code: 'device-not-in-pool', status: 403 });
      return { record: { generation: 1 } };
    },
    checkProjectAccess(_serial, { workspace }) { return { allowed: workspace === '/project-a' && allowed, record: { generation: 1 } }; },
  };
  const { service } = fixture({ leases, emulator }); t.after(() => service.dispose());
  leases.acquire('usb123', 'test-run:active');
  await assert.rejects(service.start('human', 'usb123', 'medium', 'observe', { workspace: '/project-b' }), { code: 'device-not-in-pool' });
  const observer = await service.start('human', 'usb123', 'medium', 'observe', { workspace: '/project-a' });
  await assert.rejects(service.frame('human', observer.id, { workspace: '/project-b' }), { code: 'device-not-in-pool' });
  await assert.rejects(service.start('human', 'usb123', 'medium', 'control', { workspace: '/project-a' }), { code: 'device-busy' });
  assert.equal(leases.get('usb123').ownerType, 'test-run');
  leases.release('usb123', 'test-run:active'); allowed = false;
  await assert.rejects(service.start('human', 'usb123', 'medium', 'control', { workspace: '/project-a' }), { code: 'device-not-in-pool' });
  assert.equal(leases.get('usb123'), null);
  allowed = true;
  const control = await service.start('human', 'usb123', 'medium', 'control', { workspace: '/project-a' });
  assert.equal(leases.get('usb123').ownerType, 'live');
  service.stop('human', control.id, { workspace: '/project-a' });
});
