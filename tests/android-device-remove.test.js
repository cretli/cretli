import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createDevicesStore } from '../lib/devices/store.js';
import { createDevicesService } from '../lib/devices/service.js';
import { createAndroidFleet } from '../lib/android/fleet.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { createAndroidDeviceRemoveConsent } from '../lib/android/device-remove-consent.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { parsePlayJson } from '../lib/android/play/body.js';

const WS = '/projects/app';
const ALIAS = 'adb-R58M123-abc._adb-tls-connect._tcp';

function fixture({ waitMs = 300, hasChatClients = () => true } = {}) {
  const devices = createDevicesService({ store: createDevicesStore({ file: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'android-remove-')), 'devices.json') }) });
  const add = (input) => devices.create({ platform: 'android', kind: 'adb-wifi', port: 5555, ...input }).device;
  const stale = add({ name: 'Old phone', host: '192.168.1.21', workspace: WS });
  const other = add({ name: 'Other ws', host: '192.168.1.22', workspace: '/projects/other' });
  const leases = createDeviceLeaseManager();
  const fleet = createAndroidFleet({ devices, adbService: { list: async () => [] }, leases, getAdbPath: () => 'adb', classify: async () => ({ state: 'free' }) });
  const removeConsent = createAndroidDeviceRemoveConsent({ fleet, waitMs, timeoutMs: 10_000 });
  const tools = Object.fromEntries(createAndroidMcpTools({ service: { list: async () => [] }, emulator: {}, fleet, leases, removeConsent, hasChatClients }).map((t) => [t.name, t]));
  return { devices, fleet, leases, removeConsent, tools, ids: { stale: stale.id, other: other.id } };
}
const invoke = (tool, args, session = {}) => tool.handler(args, { session: { workspaceFolder: WS, chatId: 'chat-1', ...session } });
const settleSoon = () => new Promise((resolve) => setImmediate(resolve));

test('android_fleet_del is a mutating tool and never deletes without an approval', async () => {
  const { tools, devices, ids, removeConsent } = fixture({ waitMs: 20 });
  assert.equal(tools.android_fleet_del.readOnly, false);
  assert.equal(tools.android_fleet.readOnly, true);
  // Nobody answers: the call reports a pending card and the entry stays.
  await assert.rejects(() => invoke(tools.android_fleet_del, { id: ids.stale }), { code: 'consent-pending' });
  assert.ok(devices.store.get(ids.stale));
  assert.equal(removeConsent.list('chat-1').length, 1);
  // A headless chat never raises a card and never deletes.
  const headless = fixture({ hasChatClients: () => false });
  await assert.rejects(() => invoke(headless.tools.android_fleet_del, { id: headless.ids.stale }), { code: 'consent-unavailable' });
  assert.ok(headless.devices.store.get(headless.ids.stale));
});

test('approve removes the entry; deny keeps it and suppresses an immediate re-prompt; approve never opens a release window', async () => {
  const { tools, devices, ids, removeConsent, fleet } = fixture({ waitMs: 2000 });
  const opened = [];
  const original = fleet.openRelease;
  fleet.openRelease = (...args) => { opened.push(args); return original(...args); };
  const events = [];
  removeConsent.observe((event) => events.push(event));
  const run = invoke(tools.android_fleet_del, { id: ids.stale });
  await settleSoon();
  const [card] = removeConsent.list('chat-1');
  assert.deepEqual([card.deviceId, card.deviceName, card.address, card.workspace, card.toolName], [ids.stale, 'Old phone', '192.168.1.21:5555', WS, 'android_fleet_del']);
  // The access-consent decisions are not valid here.
  for (const decision of ['once', 'session', 'allow', '']) assert.equal(removeConsent.resolve(card.id, decision, { chatId: 'chat-1' }).status, 400);
  assert.equal(removeConsent.resolve(card.id, 'approve', { chatId: 'other-chat' }).status, 403);
  assert.equal(removeConsent.resolve('missing', 'approve', { chatId: 'chat-1' }).status, 404);
  assert.deepEqual(removeConsent.resolve(card.id, 'approve', { chatId: 'chat-1' }), { ok: true, removed: true });
  const result = await run;
  assert.deepEqual(result.structuredContent, { removed: true, id: ids.stale });
  assert.equal(devices.store.get(ids.stale), null);
  assert.deepEqual(opened, [], 'approve must not call openRelease');
  assert.equal(events.find((e) => e.type === 'settle').outcome, 'approve');

  // Deny keeps the entry; with nobody waiting the next call reports the refusal without a new card.
  const keep = fixture({ waitMs: 2000 });
  const denied = invoke(keep.tools.android_fleet_del, { id: keep.ids.stale });
  await settleSoon();
  assert.equal(keep.removeConsent.resolve(keep.removeConsent.list('chat-1')[0].id, 'deny', { chatId: 'chat-1' }).ok, true);
  await assert.rejects(() => denied, { code: 'device-remove-denied' });
  assert.ok(keep.devices.store.get(keep.ids.stale));
  assert.equal(keep.removeConsent.list('chat-1').length, 0);
});

test('timeout leaves the entry and reports the expiry', async () => {
  const timers = [];
  const devices = fixture();
  const removeConsent = createAndroidDeviceRemoveConsent({ fleet: devices.fleet, waitMs: 1000, timeoutMs: 5000, setTimeoutFn: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimeoutFn: () => {} });
  const tools = Object.fromEntries(createAndroidMcpTools({ service: { list: async () => [] }, emulator: {}, fleet: devices.fleet, leases: devices.leases, removeConsent, hasChatClients: () => true }).map((t) => [t.name, t]));
  const run = invoke(tools.android_fleet_del, { id: devices.ids.stale });
  await settleSoon();
  timers.find((t) => t.ms === 5000).fn();
  await assert.rejects(() => run, (err) => err.code === 'device-remove-denied' && /expired/.test(err.message));
  assert.ok(devices.devices.store.get(devices.ids.stale));
});

test('foreign-workspace id is not found; leases (also on an alias serial) block at call time and at approval time', async () => {
  const f = fixture({ waitMs: 2000 });
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id: f.ids.other }), { code: 'device-not-found' });
  assert.equal(f.removeConsent.list('chat-1').length, 0);
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id: 'nope' }), { code: 'device-not-found' });
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id: '' }), { code: 'invalid-input' });

  // Lease on the stored transport serial at call time.
  f.leases.acquire('192.168.1.21:5555', 'test-run:t1');
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id: f.ids.stale }), { code: 'device-busy' });
  f.leases.release('192.168.1.21:5555', 'test-run:t1');
  // Lease on an alias serial (no known hardware serial: conservative block).
  f.leases.acquire(ALIAS, 'live:abc');
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id: f.ids.stale }), { code: 'device-busy' });
  assert.ok(f.devices.store.get(f.ids.stale));
  f.leases.release(ALIAS, 'live:abc');

  // With a known hardware serial only the matching alias blocks.
  f.devices.store.setAndroidFacts(f.ids.stale, { serialno: 'R58M123', model: 'Pixel' });
  f.leases.acquire('adb-OTHER9-zzz._adb-tls-connect._tcp', 'live:other');
  assert.doesNotThrow(() => f.fleet.inspectRemovable(f.ids.stale, { workspace: WS }));
  f.leases.acquire(ALIAS, 'live:abc');
  assert.throws(() => f.fleet.inspectRemovable(f.ids.stale, { workspace: WS }), { code: 'device-busy' });
  f.leases.release(ALIAS, 'live:abc');
  f.leases.release('adb-OTHER9-zzz._adb-tls-connect._tcp', 'live:other');

  // A lease taken while the card is pending: approval fails with device-busy and the entry stays.
  const run = invoke(f.tools.android_fleet_del, { id: f.ids.stale });
  await settleSoon();
  f.leases.acquire('192.168.1.21:5555', 'mcp:chat-9');
  const [card] = f.removeConsent.list('chat-1');
  const answer = f.removeConsent.resolve(card.id, 'approve', { chatId: 'chat-1' });
  assert.deepEqual([answer.ok, answer.status, answer.error], [false, 409, 'device-busy']);
  await assert.rejects(() => run, { code: 'device-busy' });
  assert.ok(f.devices.store.get(f.ids.stale));
  assert.equal(f.removeConsent.list('chat-1').length, 0, 'the card is settled even when the removal is refused');
});

test('non-adb-wifi registry entries are refused', async () => {
  const f = fixture();
  const usb = f.devices.create({ platform: 'android', kind: 'usb', name: 'USB', host: '', port: 0 });
  const id = usb.device?.id || 'usb-x';
  await assert.rejects(() => invoke(f.tools.android_fleet_del, { id }), { code: 'device-not-found' });
});

test('duplicate calls of the same chat and device share one card; the per-chat cap applies', async () => {
  const f = fixture({ waitMs: 2000 });
  const a = invoke(f.tools.android_fleet_del, { id: f.ids.stale });
  const b = invoke(f.tools.android_fleet_del, { id: f.ids.stale });
  await settleSoon();
  assert.equal(f.removeConsent.list('chat-1').length, 1);
  f.removeConsent.resolve(f.removeConsent.list('chat-1')[0].id, 'approve', { chatId: 'chat-1' });
  const results = await Promise.all([a, b]);
  assert.deepEqual(results.map((r) => r.structuredContent.removed), [true, true]);
  const cap = createAndroidDeviceRemoveConsent({ fleet: f.fleet, waitMs: 5, timeoutMs: 1000 });
  const pending = [];
  for (let i = 0; i < 5; i += 1) pending.push(cap.request({ chatId: 'c', deviceId: `d${i}` }));
  assert.deepEqual(await cap.request({ chatId: 'c', deviceId: 'd9' }), { outcome: 'limit' });
  cap.clearChat('c');
  await Promise.all(pending);
});

test('answer route: owner session + CSRF + matching chatId only; widget/MCP/agent sessions cannot resolve a card', async (t) => {
  auth.setPassword('android-remove-route-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const f = fixture({ waitMs: 2000 });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), removeConsent: f.removeConsent });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const run = invoke(f.tools.android_fleet_del, { id: f.ids.stale });
  await settleSoon();
  const [card] = f.removeConsent.list('chat-1');
  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/remove-consents/${encodeURIComponent(card.id)}`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const post = (h, body) => fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
  assert.equal((await post({ 'content-type': 'application/json' }, { chatId: 'chat-1', decision: 'approve' })).status, 401);
  assert.equal((await post({ cookie: headers.cookie, 'content-type': 'application/json' }, { chatId: 'chat-1', decision: 'approve' })).status, 403, 'CSRF missing');
  assert.equal((await post({ ...headers, 'X-Test-Widget': '1' }, { chatId: 'chat-1', decision: 'approve' })).status, 403);
  assert.equal((await post({ ...headers, 'X-Test-Mcp': '1' }, { chatId: 'chat-1', decision: 'approve' })).status, 403);
  const agent = auth.createSession({ agentSession: true });
  assert.equal((await post({ ...headers, cookie: `cr_session=${agent}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agent) }, { chatId: 'chat-1', decision: 'approve' })).status, 403);
  assert.equal((await post(headers, { decision: 'approve' })).status, 400, 'chatId missing');
  assert.equal((await post(headers, { chatId: 'other', decision: 'approve' })).status, 403, 'other chat');
  assert.equal((await post(headers, { chatId: 'chat-1', decision: 'once' })).status, 400, 'access decisions are invalid here');
  assert.ok(f.devices.store.get(f.ids.stale), 'nothing was deleted by the rejected calls');
  const ok = await post(headers, { chatId: 'chat-1', decision: 'approve' });
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { ok: true, removed: true });
  await run;
  assert.equal(f.devices.store.get(f.ids.stale), null);
  // No MCP tool resolves a removal card.
  assert.deepEqual(Object.keys(f.tools).filter((name) => /consent|resolve|approve/.test(name)), []);
});

// Stage 1: the owner delete exactly as the browser sends it, on the middleware order of server.js
// (JSON parser gate, then auth, CSRF, scope), with a real registry and fleet.
test('real middleware order: body-less browser DELETE of a fleet entry answers 200 and removes it', async (t) => {
  auth.setPassword('android-delete-real-stack-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const f = fixture();
  const app = express();
  // Same gate as server.js: GET/HEAD skip the JSON parser, Play uploads use their own, the rest use express.json.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    if (String(req.path || '').toLowerCase().startsWith('/api/devices/android/play/')) return parsePlayJson(req, res, next);
    return express.json({ limit: '8mb' })(req, res, next);
  });
  app.use(auth.requireAuth);
  registerAndroidRoutes(app, { fleet: f.fleet, devices: f.devices, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const raw = (id, extra = {}) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, method: 'DELETE', path: `/api/devices/android/fleet/${encodeURIComponent(id)}?workspaceFolder=${encodeURIComponent(WS)}`, headers: { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, ...extra } }, (res) => {
      let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end();
  });
  // No Content-Type, no body: what the front's DELETE sends.
  const removed = await raw(f.ids.stale);
  assert.equal(removed.status, 200, removed.body);
  assert.equal(JSON.parse(removed.body).id, f.ids.stale);
  assert.equal(f.devices.store.get(f.ids.stale), null);
  // Every refusal of the route carries a JSON `error` code (the UI otherwise shows a bare http-<status>).
  for (const [id, headers] of [[f.ids.other, {}], ['missing', {}], [f.ids.other, { 'content-type': 'application/json' }]]) {
    const refused = await raw(id, headers);
    assert.equal(refused.status, 404);
    assert.equal(JSON.parse(refused.body).error, 'device-not-found');
  }
});
