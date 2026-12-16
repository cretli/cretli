import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import { createApkService, MAX_APK_BYTES, resolveBuildTools } from '../lib/apk/service.js';
import { registerApkRoutes } from '../lib/apk/routes.js';
import { createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { setApkToolsDeps } from '../lib/mcp/builtin/apk-tools.js';
import { createRemoteOrigins } from '../lib/apk/remote-origins.js';

function zip(payload = Buffer.from('apk')) {
  let crc = 0xffffffff;
  for (const byte of payload) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
  crc = (crc ^ 0xffffffff) >>> 0;
  const name = Buffer.from('x'); const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6); local.writeUInt16LE(0, 8);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(payload.length, 18); local.writeUInt32LE(payload.length, 22); local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0, 8); central.writeUInt16LE(0, 10); central.writeUInt32LE(crc, 16); central.writeUInt32LE(payload.length, 20); central.writeUInt32LE(payload.length, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(47, 12); end.writeUInt32LE(31 + payload.length, 16);
  return Buffer.concat([local, name, payload, central, name, end]);
}
const tools = () => ({ aapt2: 'aapt2', apksigner: 'apksigner' });
const runner = async (tool) => tool === 'aapt2'
  ? "package: name='com.example.app' versionCode='1' versionName='1.0'\napplication-label:'Example App'"
  : 'Signer #1 certificate SHA-256 digest: abcdef0123456789';
async function fixture(t, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-apk-'));
  const workspace = path.join(root, 'workspace'); await fs.mkdir(workspace);
  const source = path.join(workspace, 'build.apk'); await fs.writeFile(source, zip());
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, workspace, source, service: createApkService({ dataDir: path.join(root, 'data'), tools, runner, ...options }) };
}

test('validates paths, size, ZIP and SDK tools; hashes and signs immutable snapshot', async (t) => {
  const f = await fixture(t); const outside = path.join(f.root, 'outside.apk'); await fs.writeFile(outside, zip());
  await fs.symlink(outside, path.join(f.workspace, 'linked.apk'));
  await assert.rejects(f.service.publish({ workspaceFolder: f.workspace, path: '../outside.apk' }), { code: 'apk-path-outside-workspace' });
  await assert.rejects(f.service.publish({ workspaceFolder: f.workspace, path: 'linked.apk' }), { code: 'apk-path-outside-workspace' });
  await assert.rejects(f.service.publish({ workspaceFolder: f.workspace, path: 'build.zip' }), { code: 'apk-extension-invalid' });
  const big = Buffer.alloc(MAX_APK_BYTES + 1); await fs.writeFile(path.join(f.workspace, 'big.apk'), big);
  await assert.rejects(f.service.publish({ workspaceFolder: f.workspace, path: 'big.apk' }), { code: 'apk-too-large' });
  await assert.throws(() => resolveBuildTools([path.join(f.root, 'missing-sdk')]), { code: 'apk-tools-missing' });

  let release;
  const service = createApkService({ dataDir: path.join(f.root, 'data2'), tools, runner: async (tool, args) => {
    assert.match(args.at(-1), /\.tmp$/);
    if (tool === 'aapt2') { await fs.writeFile(f.source, zip(Buffer.from('replaced'))); return runner(tool); }
    return runner(tool);
  } });
  ({ release } = await service.publish({ workspaceFolder: f.workspace, path: 'build.apk' }));
  const bytes = await fs.readFile(service.getReleasePath(release.releaseId));
  assert.deepEqual(bytes, zip());
  assert.equal(release.size, bytes.length); assert.equal(release.sha256, (await import('node:crypto')).createHash('sha256').update(bytes).digest('hex'));
  assert.equal(release.label, 'Example App');
});

test('serializes publish, rotate and unpublish; retains snapshots after registry commits', async (t) => {
  const f = await fixture(t); let unblock;
  let gateUsed = false;
  const gated = createApkService({ dataDir: path.join(f.root, 'race-data'), tools, runner: async (tool) => { if (tool === 'aapt2' && !gateUsed) { gateUsed = true; await new Promise((resolve) => { unblock = resolve; }); } return runner(tool); } });
  const one = gated.publish({ workspaceFolder: f.workspace, path: 'build.apk' });
  while (!unblock) await new Promise((resolve) => setTimeout(resolve, 1));
  const rotate = gated.rotateFeed(f.workspace); const two = gated.publish({ workspaceFolder: f.workspace, path: 'build.apk' });
  unblock(); const first = await one; const token = await rotate; const second = await two;
  assert.notEqual(first.token, token); assert.equal(second.token, token); assert.equal(gated.list(f.workspace).length, 2);
  await gated.unpublish(first.release.releaseId, f.workspace); assert.equal(gated.list(f.workspace).length, 1);
  assert.equal(gated.getFeed(f.workspace).token, token);
});

test('private token routes apply bounded throttling, support ranges, and contain stream failures', async (t) => {
  const f = await fixture(t); const pub = await f.service.publish({ workspaceFolder: f.workspace, path: 'build.apk' });
  let lookups = 0; const original = f.service.listAllFeeds;
  f.service.listAllFeeds = () => { lookups++; return original(); };
  const app = express(); app.set('trust proxy', true); registerApkRoutes(app, { service: f.service });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`, ip = '10.0.0.8';
  assert.equal((await fetch(`${base}/apk/bad/`, { headers: { 'x-forwarded-for': ip } })).status, 404);
  const afterFirst = lookups;
  for (let i = 0; i < 40; i++) await fetch(`${base}/apk/bad/`, { headers: { 'x-forwarded-for': ip } });
  assert.ok(lookups - afterFirst < 40);
  assert.equal((await fetch(`${base}/apk/${pub.token}/`, { headers: { 'x-forwarded-for': '8.8.8.8' } })).status, 404);
  const response = await fetch(`${base}/apk/${pub.token}/${pub.release.releaseId}.apk`, { headers: { range: 'bytes=0-4', 'x-forwarded-for': '10.0.0.9' } });
  assert.equal(response.status, 206); assert.equal((await response.arrayBuffer()).byteLength, 5);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const badName = await fetch(`${base}/apk/${pub.token}/${pub.release.releaseId}.apk`, { headers: { 'x-forwarded-for': '10.0.0.9' } });
  assert.ok(!/[\r\n\u0080-\uffff]/.test(badName.headers.get('content-disposition')));
  const failingApp = express(); failingApp.set('trust proxy', true);
  registerApkRoutes(failingApp, { service: f.service, createStream: () => { const stream = new PassThrough(); process.nextTick(() => stream.emit('error', new Error('test stream failure'))); return stream; } });
  const failingServer = await new Promise((resolve) => { const s = failingApp.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => new Promise((resolve) => failingServer.close(resolve)));
  const failedDownload = await fetch(`http://127.0.0.1:${failingServer.address().port}/apk/${pub.token}/${pub.release.releaseId}.apk`, { headers: { 'x-forwarded-for': '10.0.0.10' } });
  assert.equal(failedDownload.status, 404);
  await f.service.unpublish(pub.release.releaseId, f.workspace);
});

test('MCP dispatcher preserves stable APK errors', async (t) => {
  const f = await fixture(t);
  const handlers = createCretliMcpToolHandlers({}, { workspaceFolder: f.workspace, mode: 'agent' });
  const result = await handlers.apk_publish({ path: '../outside.apk' });
  assert.equal(result.structuredContent?.code, 'apk-path-outside-workspace', JSON.stringify(result));
});

test('apk_publish reports lan-not-exposed when the configured port is not reachable', async (t) => {
  const f = await fixture(t); const original = { service: (await import('../lib/apk/service.js')).apkService };
  setApkToolsDeps({
    service: { publish: async () => ({ release: { packageName: 'com.example.app', versionName: '1' }, token: 'token' }) },
    netReport: async () => ({ cretli: { lanHost: 'your-pc', lanExposed: true }, listeners: [], platform: 'linux' }),
    exposure: () => ({ list: async () => ({ exposures: [] }) }), lanHost: () => 'your-pc',
  });
  t.after(() => setApkToolsDeps(original));
  const handlers = createCretliMcpToolHandlers({}, { workspaceFolder: f.workspace, mode: 'agent' });
  const result = await handlers.apk_publish({ path: 'build.apk' });
  assert.equal(result.structuredContent?.error, 'lan-not-exposed');
  assert.equal(result.structuredContent?.feed_url, undefined);
});

test('remote origins keep only private non-loopback clients, Android first', () => {
  let clock = 0;
  const origins = createRemoteOrigins({ now: () => clock });
  const seen = (remoteAddress, host, userAgent = 'Desktop') => origins.record({ socket: { remoteAddress }, headers: { host, 'user-agent': userAgent } });
  seen('127.0.0.1', 'proxy.example.com:3011');
  seen('203.0.113.5', 'public.example.com:3011');
  seen('::ffff:10.8.0.2', 'phone-view:3011', 'Mozilla/5.0 (Linux; Android 15)');
  seen('192.168.1.20', 'your-pc:3011');
  seen('192.168.1.20', 'other-port:8080');
  seen('192.168.1.20', 'bad host/path:3011');
  assert.deepEqual(origins.list({ port: 3011, useHttps: true }), ['https://phone-view:3011', 'https://your-pc:3011']);
  clock = 8 * 24 * 60 * 60 * 1000;
  assert.deepEqual(origins.list({ port: 3011, useHttps: true }), []);
});

test('apk_publish links to an address a device already used, even on WSL2 without an exposure', async (t) => {
  const f = await fixture(t); const original = { service: (await import('../lib/apk/service.js')).apkService };
  setApkToolsDeps({
    service: { publish: async () => ({ release: { releaseId: 'r1', packageName: 'com.example.app', versionName: '1' }, token: 'token' }) },
    netReport: async () => { throw new Error('must not be needed'); },
    origins: { list: () => ['http://your-pc:3011'] },
  });
  t.after(() => setApkToolsDeps(original));
  const handlers = createCretliMcpToolHandlers({}, { workspaceFolder: f.workspace, mode: 'agent' });
  const result = await handlers.apk_publish({ path: 'build.apk' });
  assert.equal(result.structuredContent?.feed_url, 'http://your-pc:3011/apk/token/');
  assert.equal(result.structuredContent?.download_url, 'http://your-pc:3011/apk/token/r1.apk');
});
