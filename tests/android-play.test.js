import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import * as auth from '../lib/auth.js';
import { PlayVault, digest } from '../lib/android/play/vault.js';
import { PlayOAuth, SCOPE } from '../lib/android/play/oauth.js';
import { PlayService } from '../lib/android/play/service.js';
import { validateVersion, buildRelease } from '../lib/android/play/build.js';
import { registerPlayRoutes } from '../lib/android/play/routes.js';
import { PlayState } from '../app_front/features/devices/playState.js';

const scope = 'owner\n/project';
const config = { packageName: 'pl.supersimpleshoppinglist.app', versionCode: 12, versionName: '1.2', notes: { 'pl-PL': 'Poprawki', 'en-US': 'Fixes' } };
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-test-')); fs.chmodSync(root, 0o700);
  const directory = path.join(root, 'vault'), keyFile = path.join(root, 'master'); fs.mkdirSync(directory, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new PlayVault({ directory, keyFile });
}
const client = { clientId: 'test.apps.googleusercontent.com', clientSecret: 'private-test-secret', redirectUri: 'https://cretli.example/api/devices/android/play/callback' };
const ok = value => new Response(JSON.stringify(value), { status: 200 });

test('vault encrypts secrets, isolates owner/workspace, authenticates ciphertext and enforces permissions', t => {
  const vault = fixture(t);
  vault.write(scope, { secret: 'never-plaintext' });
  const file = vault.file(scope), bytes = fs.readFileSync(file);
  assert.equal(bytes.includes('never-plaintext'), false); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(vault.read(scope), { secret: 'never-plaintext' }); assert.deepEqual(vault.read('other\n/project'), {});
  bytes[30] ^= 1; fs.writeFileSync(file, bytes); assert.throws(() => vault.read(scope), /secret-store-unavailable/);
  fs.chmodSync(vault.keyFile, 0o644); assert.throws(() => vault.read(scope), /unsafe-secret-store/);
});

test('OAuth is fixed-endpoint, PKCE, session/owner bound, expiring, single-use and supports offline refresh/revoke', async t => {
  const vault = fixture(t); let now = 1000, requests = [];
  const oauth = new PlayOAuth(vault, { now: () => now, fetcher: async (url, options) => { requests.push([url, options]); return ok({ access_token: 'access', refresh_token: 'refresh', expires_in: 120, scope: SCOPE }); } });
  assert.throws(() => oauth.start(scope, 'session'), /not-configured/);
  assert.throws(() => oauth.configure(scope, { ...client, redirectUri: 'https://evil.example/arbitrary' }), /redirect/);
  oauth.configure(scope, client);
  let url = new URL(oauth.start(scope, 'session')), state = url.searchParams.get('state');
  assert.equal(url.origin, 'https://accounts.google.com'); assert.equal(url.searchParams.get('access_type'), 'offline'); assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  await assert.rejects(oauth.callback(state, 'code', 'other', 'owner'), /state/);
  await assert.rejects(oauth.callback(state, 'code', 'session', 'other-owner'), /state/);
  await oauth.callback(state, 'code', 'session', 'owner');
  const verifier = requests[0][1].body.get('code_verifier');
  assert.equal(url.searchParams.get('code_challenge'), Buffer.from(digest(verifier), 'hex').toString('base64url'));
  await assert.rejects(oauth.callback(state, 'code', 'session', 'owner'), /state/);
  assert.equal(await oauth.token(scope), 'access'); assert.equal(requests.length, 1);
  now += 120000; await oauth.token(scope); assert.equal(requests[1][1].body.get('grant_type'), 'refresh_token');
  url = new URL(oauth.start(scope, 'session')); now += 600001;
  await assert.rejects(oauth.callback(url.searchParams.get('state'), 'code', 'session', 'owner'), /state/);
  await oauth.disconnect(scope); assert.equal(vault.read(scope).tokens, undefined); assert.equal(requests.at(-1)[0], 'https://oauth2.googleapis.com/revoke');
});

function publisher(t, { googleCode = 11, failCommit = false } = {}) {
  const vault = fixture(t); vault.write(scope, { signing: { keystore: 'dGVzdA==', alias: 'upload', storePassword: 'secret', keyPassword: 'secret' }, tokens: { refresh_token: 'refresh' } });
  const calls = [], bytes = Buffer.from('signed-test-bundle');
  const service = new PlayService({ vault, oauth: { token: async () => 'secret-token' }, builder: async (_workspace, c) => { validateVersion(c); return { bytes, fingerprint: 'CERT' }; }, fetcher: async (url, options) => {
    calls.push([url, options]);
    if (url.includes(':commit') && failCommit) throw new Error('contains-secret-token');
    if (url.endsWith('/edits')) return ok({ id: 'our-edit', expiryTimeSeconds: '9999999999' });
    if (url.endsWith('/tracks')) return ok({ tracks: [{ track: 'production', releases: [{ status: 'completed', versionCodes: [String(googleCode)] }] }] });
    if (url.endsWith('/bundles')) return ok({ bundles: [{ versionCode: googleCode }] });
    if (url.includes('uploadType=media')) return ok({ versionCode: 12, sha256: digest(bytes) });
    return ok({});
  } });
  return { service, vault, calls };
}
function confirmation(r) { return { id: r.id, hash: r.hash, packageName: r.packageName, versionCode: r.versionCode, target: 'production', confirm: 'SUBMIT PRODUCTION' }; }

test('prepare reads Play versions, uploads, sets PL/EN production notes and validates; explicit exact artifact submit is at most once', async t => {
  const { service, calls, vault } = publisher(t);
  const r = await service.prepare(scope, '/project', config);
  assert.equal(r.state, 'ready'); assert.equal(r.target, 'production');
  const track = calls.find(([url]) => url.endsWith('/tracks/production'));
  assert.deepEqual(JSON.parse(track[1].body).releases[0].releaseNotes, [{ language: 'pl-PL', text: 'Poprawki' }, { language: 'en-US', text: 'Fixes' }]);
  assert.equal(calls.some(([url]) => url.includes(':commit')), false);
  await assert.rejects(service.submit(scope, { ...confirmation(r), hash: 'wrong' }), /confirmation-mismatch/);
  assert.equal((await service.submit(scope, confirmation(r))).state, 'submitted');
  await assert.rejects(service.submit(scope, confirmation(r)), /already-submitted/);
  assert.equal(calls.filter(([url]) => url.includes(':commit')).length, 1);
  assert.match(calls.at(-1)[0], /changesInReviewBehavior=ERROR_IF_IN_REVIEW/);
  const status = JSON.stringify(service.status(scope)); assert.equal(status.includes('secret-token'), false); assert.equal(status.includes('dGVzdA'), false);
  assert.equal(vault.read(scope).release.state, 'submitted');
});

test('unknown commit is durably blocked across new service instances; never retry or cancel review', async t => {
  const { service, calls, vault } = publisher(t, { failCommit: true });
  const r = await service.prepare(scope, '/project', config);
  await assert.rejects(service.submit(scope, confirmation(r)), /outcome-unknown/);
  assert.equal(vault.read(scope).release.state, 'submission-unknown');
  const second = new PlayService({ vault });
  await assert.rejects(second.submit(scope, confirmation(r)), /already-submitted/);
  await assert.rejects(second.prepare(scope, '/project', config), /reconciliation/);
  assert.equal(calls.filter(([url]) => url.includes(':commit')).length, 1);
  assert.equal(calls.some(([url]) => /cancel|CANCEL_IN_REVIEW/.test(url)), false);
  assert.throws(() => service.reconcile(scope, r.id, 'yes'), /reconciliation/);
  service.reconcile(scope, r.id, 'RECONCILED IN PLAY CONSOLE'); assert.equal(vault.read(scope).history[0].state, 'submission-unknown');
});

test('rejects old version before upload, missing credentials, dev package and absent signing/tool configuration', async t => {
  const { service, calls, vault } = publisher(t, { googleCode: 12 });
  await assert.rejects(service.prepare(scope, '/project', config), /version-code-not-higher/);
  assert.equal(calls.some(([url]) => url.includes('uploadType')), false);
  await assert.rejects(service.prepare(scope, '/project', { ...config, packageName: config.packageName + '.dev' }), /invalid-production/);
  await assert.rejects(buildRelease('/project', config, {}), /needs-signing/);
  await assert.rejects(buildRelease('/project', config, { keystore: 'key', alias: 'alias', storePassword: 's', keyPassword: 'k' }, { bundletool: '' }), /needs-bundletool/);
  vault.write(scope, {}); await assert.rejects(service.prepare(scope, '/project', config), /oauth-not-connected/);
});

test('cross-process filesystem lock prevents a second release operation', async t => {
  const { service, vault } = publisher(t);
  let release; const barrier = new Promise(resolve => { release = resolve; });
  const active = service.exclusive(scope, async () => { await barrier; });
  const second = new PlayService({ vault });
  await assert.rejects(second.exclusive(scope, async () => {}), /release-busy/);
  release(); await active;
});

test('Play routes enforce owner session, CSRF, explicit workspace; GET is redacted; widget/MCP/agent are refused', async t => {
  assert.equal(auth.setPassword('play-route-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const vault = fixture(t), service = new PlayService({ vault });
  const app = express(); app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => { if (req.get('X-Widget')) req.widgetAccess = {}; if (req.get('X-Mcp')) req.mcpIntegration = {}; next(); });
  registerPlayRoutes(app, { service, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play`, query = '?workspaceFolder=/project';
  assert.equal((await fetch(base + '/status' + query)).status, 401);
  assert.equal((await fetch(base + '/status', { headers })).status, 400);
  for (const flag of ['X-Widget', 'X-Mcp']) assert.equal((await fetch(base + '/status' + query, { headers: { ...headers, [flag]: '1' } })).status, 403);
  assert.equal((await fetch(base + '/status' + query, { headers: { ...headers, cookie: `cr_session=${agent}` } })).status, 403);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify(client) })).status, 403);
  const saved = await fetch(base + '/oauth/configure' + query, { method: 'POST', headers, body: JSON.stringify(client) }); assert.equal(saved.status, 200);
  const status = await (await fetch(base + '/status' + query, { headers })).json(); assert.equal(status.configured, true); assert.equal(status.connected, false); assert.equal(JSON.stringify(status).includes(client.clientSecret), false);
  assert.equal((await fetch(base + '/callback?state=invalid&code=secret', { headers })).status, 400);
  assert.equal((await fetch(base + '/signing/download' + query, { headers })).status, 404);
});

test('UI state discards stale workspace replies and displays honest disconnected/unknown states', async () => {
  let resolve; const deferred = new Promise(r => { resolve = r; });
  const state = new PlayState({ request: async url => url.includes('%2Fold') ? deferred : ok({ configured: false, connected: false }) });
  const old = state.setWorkspace('/old'); await state.setWorkspace('/new');
  resolve(ok({ connected: true, release: { state: 'ready' } })); await old;
  assert.equal(state.status.connected, false); assert.equal(state.status.release, undefined);
  state.request = async () => ok({ release: { state: 'submission-unknown' } }); await state.call('submit', {});
  assert.equal(state.status.release.state, 'submission-unknown');
});

test('release runner uses argument arrays/env passwords, verifies manifest/certificate/signature, preserves original and cleans temp secrets', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-runner-test-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'app/build/outputs/bundle/release'); fs.mkdirSync(output, { recursive: true });
  const original = Buffer.from('original-unsigned-aab'); fs.writeFileSync(path.join(output, 'app-release.aab'), original);
  const publicCert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
  const calls = []; let tempKey;
  const runner = async (command, args, options = {}) => {
    calls.push({ command, args, options });
    assert.equal(args.some(arg => arg.includes('password-secret')), false);
    if (command === 'keytool') { tempKey = args[args.indexOf('-keystore') + 1]; assert.equal(fs.statSync(tempKey).mode & 0o777, 0o600); assert.equal(options.env.CRETLI_STORE_PASSWORD, 'password-secret'); return publicCert; }
    if (command === 'java') { const xpath = args.find(a => a.startsWith('--xpath=')); return xpath.endsWith('@package') ? config.packageName : xpath.endsWith('@android:versionCode') ? '12' : '1.2'; }
    if (command === 'jarsigner') { if (args[0] === '-verify') return 'jar verified.'; assert.equal(options.env.CRETLI_KEY_PASSWORD, 'password-secret'); return ''; }
    assert.equal(command, path.join(root, 'gradlew')); assert.ok(args.includes(':app:lintRelease')); assert.ok(args.includes(':app:testReleaseUnitTest')); assert.ok(args.includes('-PcretliVersionCode=12')); return '';
  };
  const signing = { keystore: 'cHVibGljLXRlc3QtZml4dHVyZQ==', alias: 'upload', storePassword: 'password-secret', keyPassword: 'password-secret' };
  const built = await buildRelease(root, config, signing, { runner, bundletool: '/tools/bundletool.jar' });
  assert.deepEqual(built.bytes, original); assert.deepEqual(fs.readFileSync(path.join(output, 'app-release.aab')), original); assert.equal(fs.existsSync(tempKey), false);
  assert.equal(built.fingerprint, '4C:6A:40:FF:69:FA:9A:ED:CF:4C:F1:02:BB:15:42:CE:3C:D7:B3:DC:85:3E:A8:D7:7C:2C:7D:68:14:98:9F:F7');
  await assert.rejects(buildRelease(root, config, { ...signing, alias: 'androiddebugkey' }, { runner, bundletool: '/tools/bundletool.jar' }), /debug-signing-key/);
  await assert.rejects(buildRelease(root, { ...config, uploadCertificate: '00'.repeat(32) }, signing, { runner, bundletool: '/tools/bundletool.jar' }), /certificate-mismatch/);
  assert.equal(fs.existsSync(tempKey), false);
});

test('rejected OAuth callback consumes state and never exposes Google response secrets', async t => {
  const vault = fixture(t), oauth = new PlayOAuth(vault, { fetcher: async () => new Response('private-upstream-error', { status: 400 }) });
  oauth.configure(scope, client);
  const state = new URL(oauth.start(scope, 'session')).searchParams.get('state');
  await assert.rejects(oauth.callback(state, 'private-code', 'session', 'owner'), e => e.code === 'google-oauth-rejected' && !e.message.includes('private'));
  await assert.rejects(oauth.callback(state, 'private-code', 'session', 'owner'), /invalid-or-expired/);
  assert.equal(vault.read(scope).tokens, undefined);
});

test('catalog reads versions in its own edit, rejects a prepared release, and never commits', async t => {
  const { service, calls } = publisher(t);
  const catalog = await service.catalog(scope, config.packageName);
  assert.equal(catalog.tracks[0].releases[0].versionCodes[0], '11');
  assert.equal(calls.at(-1)[1].method, 'DELETE'); assert.match(calls.at(-1)[0], /\/our-edit$/);
  assert.equal(calls.some(([url]) => url.includes(':commit')), false);
  await service.prepare(scope, '/project', config);
  await assert.rejects(service.catalog(scope, config.packageName), /reconciliation/);
});

test('HTTP timing never logs Play OAuth callback codes, in debug or slow-request mode', async () => {
  const { createHttpTimingLog } = await import('../lib/http-timing-log.js');
  const lines = [], timing = createHttpTimingLog({ minMs: 0, log: x => lines.push(x), warn: x => lines.push(x) });
  for (const timingEnabled of [true, false]) timing.record({ path: '/api/devices/android/play/callback', url: '/api/devices/android/play/callback?code=private&state=private', durationMs: 1000, timingEnabled });
  assert.deepEqual(lines, []);
});

test('bounded Play parser suppresses credential fragments on malformed and oversized requests', async t => {
  const { parsePlayJson } = await import('../lib/android/play/body.js');
  const app = express(); let errors = 0;
  app.use(parsePlayJson); app.post('/', (_req, res) => res.json({ ok: true }));
  app.use((_err, _req, res, _next) => { errors++; res.sendStatus(500); });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/`;
  for (const [body, status] of [['{"clientSecret":"private-value",BROKEN}', 400], [JSON.stringify({ keystore: 'A'.repeat(1600000) }), 413]]) {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(response.status, status); assert.deepEqual(await response.json(), { ok: false, error: 'invalid-play-request-body' });
  }
  assert.equal(errors, 0);
});
