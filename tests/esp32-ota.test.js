import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import * as auth from '../lib/auth.js';
import { esp32Image } from './helpers/esp32-image.js';
import { inspectFirmware, OTA_PROTOCOL, MAX_FIRMWARE_BYTES } from '../lib/esp32-ota/image.js';
import { createOtaStore } from '../lib/esp32-ota/store.js';
import { createOtaService } from '../lib/esp32-ota/service.js';
import { requestOtaDevice } from '../lib/esp32-ota/transport.js';
import { registerEsp32OtaRoutes } from '../lib/routes/esp32-ota-routes.js';
import { enumerateManaged, isCredentialPath } from '../lib/backup/offline/managed-files.js';
import { createOfflineBackup } from '../lib/backup/offline/offline-backup.js';

const input = { name: 'My board', room: 'Workshop', host: 'my-esp32.local', port: 80, token: 'test-token-for-device-123456789' };
const report = (elf = 'cd') => ({ protocol: OTA_PROTOCOL, board: 'esp32', version: '1.0', project: 'my-esp32', appElfSha256: elf.repeat(32), freeSketchSpace: 1900000, rssi: -55, uptimeSeconds: 10 });
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'esp32-ota/state.json');
  return { dir, file, store: createOtaStore({ file }) };
}
async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  return server.address().port;
}

test('image inspection refuses merged, truncated, wrong-chip and corrupted firmware', () => {
  const bytes = esp32Image();
  const image = inspectFirmware(bytes);
  assert.equal(image.appElfSha256, 'ab'.repeat(32)); assert.equal(image.version, '1.0.0');
  assert.equal(image.project, 'my-esp32'); assert.equal(image.size, bytes.length);
  assert.throws(() => inspectFirmware(esp32Image({ chip: 9 })), { code: 'esp32-only' });
  assert.throws(() => inspectFirmware(Buffer.concat([Buffer.alloc(4096), bytes])), { code: 'application-image-required' });
  assert.throws(() => inspectFirmware(bytes.subarray(0, 300)));
  const bad = Buffer.from(bytes); bad[60] ^= 1;
  assert.throws(() => inspectFirmware(bad), { code: 'image-checksum-mismatch' });
  const digest = Buffer.from(bytes); digest[digest.length - 1] ^= 1;
  assert.throws(() => inspectFirmware(digest), { code: 'image-sha256-mismatch' });
});

test('registry scopes devices, redacts tokens, saves privately and recovers interrupted uploads', (t) => {
  const { store, file } = fixture(t);
  const d = store.create(input, '/my-app');
  assert.equal(d.hasToken, true); assert.equal(d.token, undefined);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(isCredentialPath('esp32-ota/state.json'), true);
  assert.equal(enumerateManaged(path.dirname(path.dirname(file)), { includeSidecars: true }).files.some((f) => f.rel === 'esp32-ota/state.json'), true);
  assert.equal(store.list('/other').length, 0);
  assert.throws(() => store.get(d.id, '/other'), { code: 'device-not-found' });
  assert.throws(() => store.create({ ...input, token: 'short' }), { code: 'invalid-device' });
  assert.throws(() => store.create({ ...input, host: 'http://my-board/ota' }), { code: 'invalid-device' });
  store.patch(d.id, '/my-app', { deployments: [{ status: 'uploading' }] });
  assert.equal(createOtaStore({ file }).get(d.id, '/my-app').deployments[0].status, 'unknown');
});

test('plain offline backups omit OTA tokens and secret export requires encryption', async (t) => {
  const { store, file } = fixture(t);
  store.create(input, '');
  const dir = path.dirname(path.dirname(file));
  const options = { dataDir: dir, controlDir: path.join(dir, 'control'), destRoot: path.join(dir, 'backups') };
  const result = await createOfflineBackup(options);
  assert.equal(result.manifest.entries.some((entry) => entry.path === 'esp32-ota/state.json'), false);
  await assert.rejects(createOfflineBackup({ ...options, includeCredentials: true }), { code: 'CREDENTIALS_REQUIRE_ENCRYPTION' });
});

test('deployment preflights, serializes uploads and verifies the actual running build after reboot', async (t) => {
  const { store } = fixture(t), d = store.create(input, '');
  const bytes = esp32Image(), image = inspectFirmware(bytes);
  let running = 'cd', writes = 0, release;
  const service = createOtaService({ store, request: async (_d, payload) => {
    if (!payload?.bytes) return report(running);
    writes++;
    await new Promise((resolve) => { release = resolve; });
    assert.deepEqual(payload.bytes, bytes);
    return { ok: true, protocol: OTA_PROTOCOL, md5: image.md5 };
  } });
  const pending = service.deploy(d.id, '', bytes, image.sha256);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(service.deploy(d.id, '', bytes, image.sha256), { code: 'device-busy' });
  assert.throws(() => service.remove(d.id, ''), { code: 'device-busy' });
  release();
  assert.equal((await pending).device.deployments[0].status, 'awaiting-reboot');
  assert.equal((await service.status(d.id, '')).deployments[0].status, 'awaiting-reboot');
  running = 'ab';
  assert.equal((await service.status(d.id, '')).deployments[0].status, 'installed');
  assert.equal((await service.deploy(d.id, '', bytes, image.sha256)).alreadyInstalled, true);
  assert.equal(writes, 1);
  assert.equal(JSON.stringify(service.list('')).includes(input.token), false);
});

test('wrong protocol, changed image and missing OTA space never send a firmware body', async (t) => {
  const { store } = fixture(t), d = store.create(input, '');
  let current = { ...report(), protocol: 'esphome' }, writes = 0;
  const service = createOtaService({ store, request: async (_d, payload) => { if (payload?.bytes) writes++; return current; } });
  const bytes = esp32Image(), image = inspectFirmware(bytes);
  await assert.rejects(service.deploy(d.id, '', bytes, 'bad'), { code: 'firmware-changed' });
  await assert.rejects(service.deploy(d.id, '', bytes, image.sha256), { code: 'incompatible-firmware' });
  current = { ...report(), freeSketchSpace: 1 };
  await assert.rejects(service.deploy(d.id, '', bytes, image.sha256), { code: 'firmware-too-large' });
  assert.equal(writes, 0); assert.equal(service.list('')[0].deployments.length, 0);
});

test('lost acknowledgement stays unknown, is not retried and can be reconciled after restart', async (t) => {
  const { store } = fixture(t), d = store.create(input, '');
  const bytes = esp32Image(), image = inspectFirmware(bytes);
  let writes = 0, running = 'cd';
  const service = createOtaService({ store, request: async (_d, payload) => {
    if (!payload?.bytes) return report(running);
    writes++; throw new Error('network reset with a secret that must not escape');
  } });
  const result = await service.deploy(d.id, '', bytes, image.sha256);
  assert.equal(result.device.deployments[0].status, 'unknown'); assert.equal(writes, 1);
  running = 'ab';
  assert.equal((await service.status(d.id, '')).deployments[0].status, 'installed');
});

test('HTTP transport pins DNS, authenticates and checks multipart framing without forwarding browser credentials', async (t) => {
  const bytes = esp32Image(), image = inspectFirmware(bytes);
  const server = http.createServer(async (req, res) => {
    assert.equal(req.headers['x-ota-token'], input.token);
    assert.equal(req.headers.cookie, undefined);
    if (req.url === '/api/status') { res.end(JSON.stringify(report())); return; }
    assert.equal(req.url, '/ota'); assert.equal(req.method, 'POST');
    assert.equal(req.headers['x-firmware-md5'], image.md5);
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    assert.equal(body.length, Number(req.headers['content-length']));
    assert.ok(body.includes(bytes)); assert.ok(body.includes(Buffer.from('name="firmware"; filename="firmware.bin"')));
    res.end(JSON.stringify({ ok: true, protocol: OTA_PROTOCOL, md5: image.md5 }));
  });
  const port = await listen(t, server);
  const device = { ...input, host: 'my-board.invalid', port };
  let checks = 0;
  const options = { endpointCheck: async ({ host }) => { assert.equal(host, device.host); checks++; return { ok: true, address: '127.0.0.1' }; } };
  assert.equal((await requestOtaDevice(device, {}, options)).protocol, OTA_PROTOCOL);
  assert.equal((await requestOtaDevice(device, { bytes, image }, options)).md5, image.md5);
  assert.equal(checks, 2);
  await assert.rejects(requestOtaDevice({ ...device, host: '8.8.8.8' }), { code: 'endpoint-not-private' });
});

test('transport does not follow redirects and bounds stalled responses', async (t) => {
  let mode = 'redirect', hits = 0;
  const port = await listen(t, http.createServer((_req, res) => {
    hits++;
    if (mode === 'redirect') { res.writeHead(302, { location: 'http://example.com' }); res.end(); }
  }));
  const device = { ...input, host: '127.0.0.1', port };
  await assert.rejects(requestOtaDevice(device), { code: 'device-rejected' });
  mode = 'stall';
  await assert.rejects(requestOtaDevice(device, {}, { timeoutMs: 25 }), { code: 'device-timeout' });
  assert.equal(hits, 2);
});

test('REST requires login, CSRF, confirmation and workspace match; raw uploads are bounded', async (t) => {
  const { store, dir } = fixture(t);
  const service = createOtaService({ store, request: async () => report() });
  auth.setPassword('ota-test-password');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; next(); });
  registerEsp32OtaRoutes(app, { service });
  const port = await listen(t, http.createServer(app));
  const base = `http://127.0.0.1:${port}/api/esp32-ota`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf };
  const request = (p, method = 'GET', body, extra = {}) => fetch(base + p, { method, headers: { ...headers, ...extra }, ...(body !== undefined ? { body } : {}) });
  assert.equal((await fetch(base + '/devices')).status, 401);
  assert.equal((await fetch(base + '/firmwares')).status, 401);
  assert.equal((await request('/firmwares', 'GET', undefined, { 'X-Test-Widget': 'yes' })).status, 403);
  const projects = await request('/firmwares?workspaceFolder=' + encodeURIComponent(dir));
  assert.equal(projects.status, 200); assert.deepEqual((await projects.json()).projects, []);
  assert.equal((await request('/firmwares/sensor/manifest.json?workspaceFolder=' + encodeURIComponent(dir), 'GET', undefined, { 'X-Test-Widget': 'yes' })).status, 403);
  assert.equal((await request('/devices', 'POST', JSON.stringify(input), { 'Content-Type': 'application/json', [auth.AUTH_CSRF_HEADER]: '' })).status, 403);
  assert.equal((await request('/devices', 'GET', undefined, { 'X-Test-Widget': 'yes' })).status, 403);
  const create = await request('/devices?workspaceFolder=my-app', 'POST', JSON.stringify(input), { 'Content-Type': 'application/json' });
  assert.equal(create.status, 200); const d = (await create.json()).device;
  assert.equal(d.token, undefined);
  assert.equal((await request(`/devices/${d.id}/status?workspaceFolder=other`)).status, 404);
  const binary = { 'Content-Type': 'application/octet-stream' };
  const bytes = esp32Image();
  assert.equal((await request('/inspect', 'POST', bytes, binary)).status, 200);
  assert.equal((await request(`/devices/${d.id}/deploy?workspaceFolder=my-app`, 'POST', bytes, binary)).status, 400);
  const large = await request('/inspect', 'POST', Buffer.alloc(MAX_FIRMWARE_BYTES + 1), binary);
  assert.equal(large.status, 413); assert.equal((await large.json()).error, 'firmware-too-large');
});
