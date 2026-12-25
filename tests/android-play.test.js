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
import { PlayOAuth, SCOPE, installationScope } from '../lib/android/play/oauth.js';
import { PlayService } from '../lib/android/play/service.js';
import { validateVersion, buildRelease } from '../lib/android/play/build.js';
import { registerPlayRoutes, getPlayReleaseDefaults } from '../lib/android/play/routes.js';
import { PlayState } from '../app_front/features/devices/playState.js';
import { PlayImport } from '../lib/android/play/import.js';
import { getBrowserAgentPageToken, BROWSER_AGENT_PAGE_HEADER } from '../lib/local-login.js';
import { MCP_PLAY_TOOL_NAMES } from '../lib/mcp/mcp-tool-names.js';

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
  await oauth.disconnect(scope, { revoke: true }); assert.equal(vault.read(scope).tokens, undefined); assert.equal(requests.at(-1)[0], 'https://oauth2.googleapis.com/revoke');
});

function publisher(t, { googleCode = 11, failCommit = false } = {}) {
  const vault = fixture(t); vault.write(scope, { oauth: client, signing: { keystore: 'dGVzdA==', alias: 'upload', storePassword: 'secret', keyPassword: 'secret' }, tokens: { refresh_token: 'refresh' } });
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
function confirmation(r) { return { id: r.id, hash: r.hash, packageName: r.packageName, versionCode: r.versionCode, target: r.target, confirm: r.target === 'internal' ? 'SUBMIT INTERNAL' : 'SUBMIT PRODUCTION' }; }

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

test('internal track: prepare writes the internal track and submit needs the internal target and phrase', async t => {
  const { service, calls } = publisher(t);
  await assert.rejects(service.prepare(scope, '/project', { ...config, track: 'beta' }), /invalid-release-track/);
  const r = await service.prepare(scope, '/project', { ...config, track: 'internal' });
  assert.equal(r.state, 'ready'); assert.equal(r.target, 'internal');
  const put = calls.find(([url]) => url.endsWith('/tracks/internal'));
  assert.equal(JSON.parse(put[1].body).track, 'internal');
  assert.equal(calls.some(([url]) => url.endsWith('/tracks/production')), false);
  await assert.rejects(service.submit(scope, { ...confirmation(r), confirm: 'SUBMIT PRODUCTION' }), /confirmation-mismatch/);
  await assert.rejects(service.submit(scope, { ...confirmation(r), target: 'production' }), /confirmation-mismatch/);
  assert.equal((await service.submit(scope, confirmation(r))).state, 'submitted');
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
  const folder = path.join(path.dirname(vault.directory), 'my-app');
  fs.mkdirSync(path.join(folder, 'app'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'app/build.gradle.kts'), 'applicationId = "com.example.app"');
  const workspaceId = '/example.code-workspace';
  const readSettings = () => ({
    workspaces: [{ id: workspaceId }],
    workspaceSidebarConfig: { [workspaceId]: { folders: { [folder]: { enabled: true } } } },
  });
  registerPlayRoutes(app, { service, playImport: new PlayImport({ directory: null }), readSettings });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play`, query = '?workspaceFolder=/project';
  assert.equal((await fetch(base + '/status' + query)).status, 401);
  assert.equal((await fetch(base + '/status', { headers })).status, 400);
  for (const flag of ['X-Widget', 'X-Mcp']) assert.equal((await fetch(base + '/status' + query, { headers: { ...headers, [flag]: '1' } })).status, 403);
  assert.equal((await fetch(base + '/status' + query, { headers: { ...headers, cookie: `cr_session=${agent}` } })).status, 403);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify(client) })).status, 403);
  const saved = await fetch(base + '/oauth/configure' + query, { method: 'POST', headers, body: JSON.stringify(client) }); assert.equal(saved.status, 200);
  const status = await (await fetch(base + '/status' + query, { headers })).json(); assert.equal(status.configured, true, JSON.stringify(status)); assert.equal(status.connected, false); assert.equal(JSON.stringify(status).includes(client.clientSecret), false);
  assert.equal((await fetch(base + '/callback?state=invalid&code=secret', { headers })).status, 400);
  assert.equal((await fetch(base + '/signing/download' + query, { headers })).status, 404);
  const unavailableResponse = await fetch(base + '/import/sources' + query, { headers });
  assert.equal(unavailableResponse.status, 200);
  assert.deepEqual(await unavailableResponse.json(), { ok: true, available: false, reason: 'import-not-configured' });
  const list = await (await fetch(base + '/projects', { headers })).json();
  assert.deepEqual(list.projects, [{ folder, packageName: 'com.example.app' }]);
  for (const route of ['/import/sources', '/release-defaults', '/projects']) {
    assert.equal((await fetch(base + route + query)).status, 403);
    assert.equal((await fetch(base + route + query, { headers: { ...headers, [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() } })).status, 403);
    for (const flag of ['X-Widget', 'X-Mcp']) assert.equal((await fetch(base + route + query, { headers: { ...headers, [flag]: '1' } })).status, 403);
  }
  for (const route of ['/import/preview', '/import/apply']) {
    const csrfToken = auth.createSession(), csrfMissing = await fetch(base + route + query, { method: 'POST', headers: { cookie: `cr_session=${csrfToken}`, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(csrfMissing.status, 403); assert.equal((await csrfMissing.json()).error, 'csrf-required');
  }
  for (const route of ['/import/preview', '/import/apply']) {
    assert.equal((await fetch(base + route + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(base + route + query, { method: 'POST', headers: { ...headers, [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() }, body: '{}' })).status, 403);
    for (const flag of ['X-Widget', 'X-Mcp']) assert.equal((await fetch(base + route + query, { method: 'POST', headers: { ...headers, [flag]: '1' }, body: '{}' })).status, 403);
  }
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
  assert.equal(built.fingerprint, 'A3:82:B2:42:E9:8D:3E:53:C4:B2:B6:7B:76:BD:A3:F1:B7:A2:7C:22:65:F6:98:64:64:7D:66:C1:F4:4E:F5:F8');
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

test('a rejected Google call keeps only Google\'s status and reason codes on the failed release', async t => {
  const { service, vault } = publisher(t);
  const accept = service.fetcher;
  service.fetcher = async (url, options) => url.includes('uploadType=media')
    ? new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'The caller does not have permission', errors: [{ reason: 'forbidden' }] } }), { status: 403 })
    : accept(url, options);
  t.mock.method(console, 'warn', () => {});
  await assert.rejects(service.prepare(scope, '/project', { ...config, packageName: 'pl.supersimpleshoppinglist.app' }), /google-request-rejected-403/);
  const { errorDetail } = vault.read(scope).release;
  assert.match(errorDetail, /POST .*\/bundles: PERMISSION_DENIED \| forbidden$/);
  assert.equal(errorDetail.includes('does not have permission'), false, 'free-text message is not stored');
  assert.equal(errorDetail.includes('secret-token'), false);
});

function importFixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-import-test-')); fs.chmodSync(root, 0o700);
  const app = path.join(root, 'sample-app'); fs.mkdirSync(app, { mode: 0o700 });
  fs.writeFileSync(path.join(app, 'upload-key.txt'), 'keystore=upload.jks\nalias=upload\nstore_password=private-store\nkey_password=private-key\n', { mode: 0o600 });
  fs.writeFileSync(path.join(app, 'upload.jks'), 'test-keystore', { mode: 0o600 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
  const playImport = new PlayImport({ directory: root, runner: async (command, args, runnerOptions) => { assert.equal(command, 'keytool'); assert.ok(runnerOptions.env.CRETLI_STORE_PASSWORD); assert.equal(args.includes(runnerOptions.env.CRETLI_STORE_PASSWORD), false); return cert; }, ...options });
  return { root, playImport };
}

test('server import previews public metadata, applies once, and binds preview to session and source state', async t => {
  const vault = fixture(t), { playImport } = importFixture(t), service = new PlayService({ vault });
  const logs = [];
  for (const method of ['log', 'info', 'warn', 'error']) t.mock.method(console, method, (...args) => logs.push(args.join(' ')));
  const preview = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 'session', vault, scope });
  assert.equal(preview.signing.alias, 'upload'); assert.match(preview.signing.fingerprint, /^[A-F0-9:]+$/);
  assert.equal(JSON.stringify(preview).includes('private-store'), false);
  assert.equal(logs.join('\n').includes('private-'), false);
  await assert.rejects(playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 'other', service, scope }), /preview/);
  const second = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 'session', vault, scope });
  const applied = await playImport.apply(second.previewId, { owner: 'owner', folder: '/project', session: 'session', service, scope });
  assert.equal(applied.state, 'imported'); assert.equal(vault.read(scope).signing.alias, 'upload');
  await assert.rejects(playImport.apply(second.previewId, { owner: 'owner', folder: '/project', session: 'session', service, scope }), /preview/);
});

test('server import rejects unsafe sources and detects changed files and stale vault state', async t => {
  const vault = fixture(t), { root, playImport } = importFixture(t), service = new PlayService({ vault });
  await assert.rejects(playImport.preview({ slug: '../sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope }), /slug/);
  const preview = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  fs.writeFileSync(path.join(root, 'sample-app', 'upload-key.txt'), 'keystore=upload.jks\nalias=changed\nstore_password=x\nkey_password=y\n', { mode: 0o600 });
  await assert.rejects(playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 's', service, scope }), /source-changed/);
  const fresh = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  vault.write(scope, { oauth: { clientId: 'stale' } });
  await assert.rejects(playImport.apply(fresh.previewId, { owner: 'owner', folder: '/project', session: 's', service, scope }), /preview-stale/);
  fs.chmodSync(path.join(root, 'sample-app', 'upload-key.txt'), 0o644);
  assert.throws(() => playImport.sourcesFor({ slug: 'sample-app' }), /unsafe-import-file/);
  fs.chmodSync(path.join(root, 'sample-app', 'upload-key.txt'), 0o600);
  fs.symlinkSync(path.join(root, 'sample-app'), path.join(root, 'linked-app'));
  assert.throws(() => playImport.sourcesFor({ slug: 'linked-app' }), /slug/);
  fs.unlinkSync(path.join(root, 'sample-app', 'upload.jks')); fs.symlinkSync('/etc/hostname', path.join(root, 'sample-app', 'upload.jks'));
  assert.throws(() => playImport.sourcesFor({ slug: 'sample-app' }), /unsafe-import-file/);
  fs.unlinkSync(path.join(root, 'sample-app', 'upload.jks')); fs.writeFileSync(path.join(root, 'sample-app', 'upload.jks'), 'test-keystore', { mode: 0o600 });
  fs.writeFileSync(path.join(root, 'sample-app', 'upload-key.txt'), `keystore=/etc/passwd\nalias=upload\nstore_password=x\nkey_password=y\n`, { mode: 0o600 });
  assert.equal(playImport.sourcesFor({ slug: 'sample-app' }).signing.keystore, Buffer.from('test-keystore').toString('base64'));
  fs.writeFileSync(path.join(root, 'sample-app', 'upload-key.txt'), 'x'.repeat(4097), { mode: 0o600 });
  assert.throws(() => playImport.sourcesFor({ slug: 'sample-app' }), /import-file-too-large/);
  assert.deepEqual(new PlayImport({ directory: process.cwd() }).sources(), { available: false, reason: 'unsafe-import-directory' });
  fs.chmodSync(root, 0o755);
  assert.deepEqual(playImport.sources(), { available: false, reason: 'unsafe-import-directory' });
  assert.throws(() => playImport.sourcesFor({ slug: 'sample-app' }), /unsafe-import-directory/);
});

test('vault marks a post-rename durability failure as committed', async t => {
  const original = fixture(t), { playImport } = importFixture(t);
  let calls = 0;
  const fsImpl = { ...fs, fsyncSync(fd) { calls++; if (calls === 2) throw new Error('injected directory fsync failure'); return fs.fsyncSync(fd); } };
  const vault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl });
  const service = new PlayService({ vault });
  const preview = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  await assert.rejects(playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 's', service, scope }), error => error.code === 'secret-store-write-unconfirmed' && error.committed === true);
  assert.equal(original.read(scope).signing.alias, 'upload');
});

test('vault pre-rename failure leaves the prior encrypted bytes untouched', async t => {
  const original = fixture(t); original.write(scope, { sentinel: 'before' });
  const prior = fs.readFileSync(original.file(scope));
  const fsImpl = { ...fs, openSync(file, flags, mode) { if (flags === 'wx' && String(file).endsWith('.enc.' + String(file).split('.').at(-1))) throw new Error('injected pre-rename failure'); return fs.openSync(file, flags, mode); } };
  const vault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl });
  assert.throws(() => vault.write(scope, { sentinel: 'after' }), error => error.committed !== true);
  assert.deepEqual(fs.readFileSync(original.file(scope)), prior);
});

test('release defaults read Gradle application IDs and bounded workspace notes safely', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-defaults-test-')); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'app')); fs.mkdirSync(path.join(root, 'release-notes'));
  fs.writeFileSync(path.join(root, 'app/build.gradle.kts'), 'android { defaultConfig { applicationId = "pl.example.app" } }');
  fs.writeFileSync(path.join(root, 'release-notes/pl-PL.txt'), 'Polski'); fs.writeFileSync(path.join(root, 'release-notes/en-US.txt'), 'E'.repeat(501));
  assert.deepEqual(getPlayReleaseDefaults(root), { packageName: 'pl.example.app', notes: { 'pl-PL': 'Polski', 'en-US': null }, notesTooLong: ['en-US'] });
  fs.writeFileSync(path.join(root, 'app/build.gradle.kts'), 'applicationId = "pl.example.app.dev"');
  assert.equal(getPlayReleaseDefaults(root).packageName, null);
  fs.unlinkSync(path.join(root, 'app/build.gradle.kts')); fs.writeFileSync(path.join(root, 'app/build.gradle'), "applicationId 'pl.legacy.app'");
  assert.equal(getPlayReleaseDefaults(root).packageName, 'pl.legacy.app');
  fs.writeFileSync(path.join(root, 'app/build.gradle'), "applicationId 'pl.first.app'\n" + 'x'.repeat(9000));
  assert.equal(getPlayReleaseDefaults(root).packageName, 'pl.first.app');
  fs.rmSync(path.join(root, 'release-notes/pl-PL.txt')); fs.symlinkSync('/etc/passwd', path.join(root, 'release-notes/pl-PL.txt'));
  assert.equal(getPlayReleaseDefaults(root).notes['pl-PL'], null);
});

test('OAuth import retains tokens for the same client and clears them for a changed client', async t => {
  const vault = fixture(t), { root, playImport } = importFixture(t), service = new PlayService({ vault });
  const importedClient = { clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: client.redirectUri };
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: client.clientSecret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  vault.write(scope, { oauth: importedClient, tokens: { refresh_token: 'keep-this' } });
  let preview = await playImport.preview({ oauth: true }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  assert.equal(preview.oauth.change, 'same'); assert.equal(JSON.stringify(preview).includes(client.clientSecret), false);
  await playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 's', service, scope });
  assert.equal(vault.read(scope).tokens.refresh_token, 'keep-this');
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: 'changed-secret', redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  preview = await playImport.preview({ oauth: true }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  assert.equal(preview.oauth.change, 'replace');
  await playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 's', service, scope });
  assert.equal(vault.read(scope).tokens, undefined);
});

test('import previews expire and debug signing aliases are refused', async t => {
  const vault = fixture(t), { root } = importFixture(t); let now = 100;
  const cert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
  const playImport = new PlayImport({ directory: root, now: () => now, runner: async () => cert });
  let preview = await playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope });
  now += 600001;
  await assert.rejects(playImport.apply(preview.previewId, { owner: 'owner', folder: '/project', session: 's', service: new PlayService({ vault }), scope }), /preview/);
  fs.writeFileSync(path.join(root, 'sample-app', 'upload-key.txt'), 'keystore=upload.jks\nalias=androiddebugkey\nstore_password=x\nkey_password=y\n', { mode: 0o600 });
  await assert.rejects(playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope }), /debug-signing-key/);
});

test('import sources report unavailable without a configured server directory', () => {
  assert.deepEqual(new PlayImport({ directory: '' }).sources(), { available: false, reason: 'import-not-configured' });
});

test('import preview binds one vault snapshot across paused keytool and rejects later apply', async t => {
  const vault = fixture(t), { root } = importFixture(t);
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: client.clientSecret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  vault.write(scope, { oauth: client, fingerprint: 'OLD' });
  let releaseRunner, enteredRunner;
  const entered = new Promise(resolve => { enteredRunner = resolve; });
  const paused = new Promise(resolve => { releaseRunner = resolve; });
  const cert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
  const playImport = new PlayImport({ directory: root, runner: async () => { enteredRunner(); await paused; return cert; } });
  const service = new PlayService({ vault });
  const context = { owner: 'owner', folder: '/project', session: 's', scope };
  const pending = playImport.preview({ slug: 'sample-app', oauth: true }, { ...context, vault });
  await entered;
  service.oauth.configure(scope, { ...client, clientSecret: 'changed-during-keytool' });
  const beforeApply = vault.read(scope);
  releaseRunner();
  const preview = await pending;
  assert.equal(preview.oauth.change, 'same');
  assert.equal(preview.signing.replacesFingerprint, 'OLD');
  await assert.rejects(playImport.apply(preview.previewId, { ...context, service }), /import-preview-stale/);
  assert.deepEqual(vault.read(scope), beforeApply);
});

test('import hashes raw config bytes, preserves large key bytes, and retains no preview secrets', async t => {
  const vault = fixture(t), { root } = importFixture(t);
  const app = path.join(root, 'sample-app'), key = Buffer.concat([Buffer.alloc(65536, 1), Buffer.alloc(100, 2)]);
  fs.writeFileSync(path.join(app, 'upload.jks'), key, { mode: 0o600 });
  const cert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
  let now = 100;
  const playImport = new PlayImport({ directory: root, now: () => now, runner: async (_command, args) => { assert.deepEqual(fs.readFileSync(args[args.indexOf('-keystore') + 1]), key); return cert; } });
  const context = { owner: 'owner', folder: '/project', session: 's', scope };
  const first = await playImport.preview({ slug: 'sample-app' }, { ...context, vault });
  assert.equal(first.signing.slug, 'sample-app');
  assert.equal(JSON.stringify([...playImport.previews.values()]).includes('private-store'), false);
  assert.equal(JSON.stringify([...playImport.previews.values()]).includes(key.toString('base64')), false);
  fs.appendFileSync(path.join(app, 'upload-key.txt'), 'unknown=changed\n');
  await assert.rejects(playImport.apply(first.previewId, { ...context, service: new PlayService({ vault }) }), /import-source-changed/);
  const second = await playImport.preview({ slug: 'sample-app' }, { ...context, vault });
  const result = await playImport.apply(second.previewId, { ...context, service: new PlayService({ vault }) });
  assert.equal(result.signing.slug, 'sample-app');
  assert.deepEqual(Buffer.from(vault.read(scope).signing.keystore, 'base64'), key);
  const expiring = await playImport.preview({ slug: 'sample-app' }, { ...context, vault });
  assert.equal(playImport.previews.has(expiring.previewId), true);
  now += 600001;
  await playImport.preview({ slug: 'sample-app' }, { ...context, vault });
  assert.equal(playImport.previews.has(expiring.previewId), false);
  assert.equal(playImport.previews.has(first.previewId), false);
  assert.equal(playImport.previews.has(second.previewId), false);
  for (let i = 0; i < 35; i++) await playImport.preview({ oauth: false, slug: 'sample-app' }, { ...context, vault });
  assert.equal(playImport.previews.size, 32);
});

test('temporary import key directory is removed when writing its key fails', async t => {
  const vault = fixture(t), { root } = importFixture(t);
  const playImport = new PlayImport({ directory: root });
  const original = fs.writeFileSync;
  let tempDir;
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (String(file).includes('cretli-play-import-')) { tempDir = path.dirname(file); original(file, Buffer.from('partial'), { mode: 0o600, flag: 'wx' }); throw new Error('injected temp write failure'); }
    return original(file, ...args);
  });
  await assert.rejects(playImport.preview({ slug: 'sample-app' }, { owner: 'owner', folder: '/project', session: 's', vault, scope }), /import-key-check-failed/);
  assert.ok(tempDir);
  assert.equal(fs.existsSync(tempDir), false);
});

test('OAuth apply clears pending only after rename and consumes preview on either write failure', async t => {
  const original = fixture(t), { root, playImport } = importFixture(t);
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: client.clientSecret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  original.write(scope, { oauth: { ...client, clientSecret: 'old-secret' }, tokens: { refresh_token: 'old-token' } });
  const context = { owner: 'owner', folder: '/project', session: 's', scope };
  const fsBefore = { ...fs, openSync(file, flags, mode) { if (flags === 'wx' && String(file).includes('.enc.')) throw new Error('injected pre-rename'); return fs.openSync(file, flags, mode); } };
  const beforeVault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsBefore });
  const beforeService = new PlayService({ vault: beforeVault });
  beforeService.oauth.pending.set('pending-before', { scope });
  const first = await playImport.preview({ oauth: true }, { ...context, vault: beforeVault });
  const encryptedBefore = fs.readFileSync(original.file(scope));
  await assert.rejects(playImport.apply(first.previewId, { ...context, service: beforeService }), /injected pre-rename/);
  assert.deepEqual(fs.readFileSync(original.file(scope)), encryptedBefore);
  assert.equal(beforeService.oauth.pending.has('pending-before'), true);
  await assert.rejects(playImport.apply(first.previewId, { ...context, service: beforeService }), /invalid-or-expired-import-preview/);
  let calls = 0;
  const fsAfter = { ...fs, fsyncSync(fd) { calls++; if (calls === 2) throw new Error('injected directory fsync'); return fs.fsyncSync(fd); } };
  const afterVault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsAfter });
  const afterService = new PlayService({ vault: afterVault });
  afterService.oauth.pending.set('pending-after', { scope });
  const second = await playImport.preview({ oauth: true }, { ...context, vault: afterVault });
  await assert.rejects(playImport.apply(second.previewId, { ...context, service: afterService }), error => error.code === 'secret-store-write-unconfirmed' && error.committed === true);
  assert.equal(afterService.status(scope).configured, true);
  assert.equal(original.read(scope).oauth.clientSecret, client.clientSecret);
  assert.equal(afterService.oauth.pending.has('pending-after'), false);
  await assert.rejects(playImport.apply(second.previewId, { ...context, service: afterService }), /invalid-or-expired-import-preview/);
});

test('Play MCP tool set remains limited to chat proposals', () => {
  assert.deepEqual(Object.keys(MCP_PLAY_TOOL_NAMES).sort(), ['installStats', 'listing', 'request', 'status', 'wait']);
});

test('OAuth inheritance resolves own > inherited > none, isolates owners, and supports reset', async t => {
  const vault = fixture(t);
  const service = new PlayService({ vault, fetcher: async () => ok({ access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: SCOPE }) });
  const folderA = 'owner\n/app-a', folderB = 'owner\n/app-b', otherOwnerFolder = 'other-owner\n/app-a';
  const installKey = installationScope('owner');
  const ownClient = { ...client, clientId: 'own.apps.googleusercontent.com', clientSecret: 'own-secret' };

  // None configured
  let st = service.status(folderA);
  assert.equal(st.configured, false);
  assert.equal(st.connected, false);
  assert.equal(st.oauthSource, 'none');
  assert.equal(st.clientId, null);
  assert.equal(st.redirectUri, null);

  // Configure installation default -> folderA and folderB inherit, otherOwner does not
  service.oauth.configure(installKey, client);
  st = service.status(folderA);
  assert.equal(st.configured, true);
  assert.equal(st.connected, false);
  assert.equal(st.oauthSource, 'inherited');
  assert.equal(st.clientId, client.clientId);
  assert.equal(st.redirectUri, client.redirectUri);
  assert.equal(JSON.stringify(st).includes(client.clientSecret), false);
  assert.equal(service.status(otherOwnerFolder).oauthSource, 'none');
  assert.equal(service.status(otherOwnerFolder).configured, false);

  // Connect folderA using inherited client
  const authUrl = new URL(service.oauth.start(folderA, 'sess'));
  assert.equal(authUrl.searchParams.get('client_id'), client.clientId);
  await service.finishOAuth(authUrl.searchParams.get('state'), 'auth-code', 'sess', 'owner');
  st = service.status(folderA);
  assert.equal(st.connected, true);
  assert.equal(st.oauthSource, 'inherited');
  assert.equal(service.status(folderB).connected, false);
  assert.equal(service.status(folderB).oauthSource, 'inherited');

  // Override folderA with own client -> own takes precedence and clears folderA tokens only
  service.oauth.configure(folderA, ownClient);
  st = service.status(folderA);
  assert.equal(st.oauthSource, 'own');
  assert.equal(st.clientId, ownClient.clientId);
  assert.equal(st.connected, false);
  assert.equal(st.installationOAuth.clientId, client.clientId);
  assert.equal(JSON.stringify(st).includes(ownClient.clientSecret), false);
  assert.equal(JSON.stringify(st).includes(client.clientSecret), false);

  // Connect folderA with own client, then revert to installation defaults -> deletes own.oauth and tokens
  const ownUrl = new URL(service.oauth.start(folderA, 'sess'));
  assert.equal(ownUrl.searchParams.get('client_id'), ownClient.clientId);
  await service.finishOAuth(ownUrl.searchParams.get('state'), 'code-2', 'sess', 'owner');
  assert.equal(service.status(folderA).connected, true);
  service.oauth.clearOverride(folderA);
  assert.equal(vault.read(folderA).oauth, undefined);
  assert.equal(vault.read(folderA).tokens, undefined);
  st = service.status(folderA);
  assert.equal(st.oauthSource, 'inherited');
  assert.equal(st.clientId, client.clientId);
  assert.equal(st.connected, false);
});

test('client generation invalidates tokens on secret/redirect change, A->B->A rotation, and preserves legacy vaults', async t => {
  const vault = fixture(t);
  let now = 1000;
  const oauth = new PlayOAuth(vault, { now: () => now, fetcher: async () => ok({ access_token: 'fresh-access', refresh_token: 'refresh-2', expires_in: 120, scope: SCOPE }) });
  const service = new PlayService({ vault, oauth });
  const folder = 'owner\n/app-gen', installKey = installationScope('owner');

  // 1. Secret change with same clientId invalidates inherited token lazily (no folder write)
  oauth.configure(installKey, client);
  const s1 = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  await oauth.callback(s1, 'c1', 'sess', 'owner');
  assert.equal(service.status(folder).connected, true);
  const rawFolderBefore = fs.readFileSync(vault.file(folder));
  oauth.configure(installKey, { ...client, clientSecret: 'rotated-secret' });
  assert.deepEqual(fs.readFileSync(vault.file(folder)), rawFolderBefore); // Lazy invalidation: folder file untouched
  let st = service.status(folder);
  assert.equal(st.connected, false);
  assert.equal(st.reason, 'oauth-config-changed');
  await assert.rejects(oauth.token(folder), /oauth-config-changed/);

  // 2. Redirect URI change with same clientId invalidates token
  const s2 = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  await oauth.callback(s2, 'c2', 'sess', 'owner');
  assert.equal(service.status(folder).connected, true);
  oauth.configure(installKey, { ...client, clientSecret: 'rotated-secret', redirectUri: 'https://other.example/api/devices/android/play/callback' });
  st = service.status(folder);
  assert.equal(st.connected, false);
  assert.equal(st.reason, 'oauth-config-changed');
  await assert.rejects(oauth.token(folder), /oauth-config-changed/);

  // 3. Rotation A -> B -> A without accessing folder in between invalidates token
  oauth.configure(installKey, client); // A
  const s3 = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  await oauth.callback(s3, 'c3', 'sess', 'owner');
  assert.equal(service.status(folder).connected, true);
  oauth.configure(installKey, { ...client, clientId: 'client-b.apps.googleusercontent.com' }); // B
  oauth.configure(installKey, client); // A again (new randomUUID generation)
  st = service.status(folder);
  assert.equal(st.connected, false);
  assert.equal(st.reason, 'oauth-config-changed');
  await assert.rejects(oauth.token(folder), /oauth-config-changed/);

  // 4. Legacy vault without generation fields remains connected without forced Connect and stamps generation on refresh
  const legacyFolder = 'owner\n/legacy-app';
  vault.write(legacyFolder, {
    oauth: { clientId: client.clientId, clientSecret: client.clientSecret, redirectUri: client.redirectUri },
    tokens: { access_token: 'legacy-access', refresh_token: 'legacy-refresh', expires: now + 120000 },
  });
  assert.equal(service.status(legacyFolder).connected, true);
  assert.equal(service.status(legacyFolder).oauthSource, 'own');
  assert.equal(await oauth.token(legacyFolder), 'legacy-access');
  now += 120000;
  assert.equal(await oauth.token(legacyFolder), 'fresh-access');
  assert.ok(vault.read(legacyFolder).tokens.generation);
  assert.equal(service.status(legacyFolder).connected, true);

  // 5. Legacy token without generation is NOT valid for an inherited-only folder
  const orphanFolder = 'owner\n/orphan-app';
  vault.write(orphanFolder, { tokens: { access_token: 'a', refresh_token: 'r', expires: now + 120000 } });
  assert.equal(service.status(orphanFolder).connected, false);
  assert.equal(service.status(orphanFolder).reason, 'oauth-config-changed');
  await assert.rejects(oauth.token(orphanFolder), /oauth-config-changed/);
});

test('concurrent installation OAuth change during callback or refresh rejects stale tokens without writing', async t => {
  const vault = fixture(t);
  let now = 1000, enteredExchange, releaseExchange;
  const resetGate = () => {
    const entered = new Promise(resolve => { enteredExchange = resolve; });
    const paused = new Promise(resolve => { releaseExchange = resolve; });
    return { entered, paused };
  };
  let gate = resetGate();
  const oauth = new PlayOAuth(vault, {
    now: () => now,
    fetcher: async () => {
      enteredExchange();
      await gate.paused;
      return ok({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 120, scope: SCOPE });
    },
  });
  const service = new PlayService({ vault, oauth });
  const folder = 'owner\n/race-app', installKey = installationScope('owner');

  // Race 0: installation OAuth changes between start() and callback() -> rejects before exchange
  oauth.configure(installKey, client);
  const preState = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  oauth.configure(installKey, { ...client, clientSecret: 'changed-before-callback' });
  await assert.rejects(service.finishOAuth(preState, 'code', 'sess', 'owner'), /oauth-config-changed/);
  assert.equal(vault.read(folder).tokens, undefined);

  // Race 1: installation OAuth changes during callback exchange -> callback rejects and does not write tokens
  oauth.configure(installKey, client);
  const state = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  const pendingCallback = service.finishOAuth(state, 'code', 'sess', 'owner');
  await gate.entered;
  await service.exclusive(installKey, () => oauth.configure(installKey, { ...client, clientSecret: 'changed-mid-callback' }));
  releaseExchange();
  await assert.rejects(pendingCallback, /oauth-config-changed/);
  assert.equal(vault.read(folder).tokens, undefined);

  // Connect cleanly with current generation
  gate = resetGate();
  const state2 = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  const cb2 = service.finishOAuth(state2, 'code2', 'sess', 'owner');
  await gate.entered;
  releaseExchange();
  await cb2;
  const savedTokens = vault.read(folder).tokens;
  assert.equal(savedTokens.access_token, 'new-access');

  // Race 2: installation OAuth changes during refresh exchange -> refresh rejects and does not overwrite tokens
  now += 120000;
  gate = resetGate();
  const pendingRefresh = oauth.token(folder);
  await gate.entered;
  await service.exclusive(installKey, () => oauth.configure(installKey, { ...client, clientSecret: 'changed-mid-refresh' }));
  releaseExchange();
  await assert.rejects(pendingRefresh, /oauth-config-changed/);
  assert.deepEqual(vault.read(folder).tokens, savedTokens);
});

test('two folders sharing installation client do not block each other and lock order is folder -> installation', async t => {
  const vault = fixture(t), { root, playImport } = importFixture(t);
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: client.clientSecret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  const service = new PlayService({ vault });
  const folderA = 'owner\n/app-a', folderB = 'owner\n/app-b', installKey = installationScope('owner');
  service.oauth.configure(installKey, client);

  // Two folders run exclusive operations concurrently without blocking each other
  let releaseA, enteredA;
  const aEntered = new Promise(resolve => { enteredA = resolve; });
  const aHold = new Promise(resolve => { releaseA = resolve; });
  const opA = service.exclusive(folderA, async () => { enteredA(); await aHold; return 'A'; });
  await aEntered;
  const opB = await service.exclusive(folderB, async () => service.status(folderB).oauthSource);
  assert.equal(opB, 'inherited');
  releaseA();
  assert.equal(await opA, 'A');

  // Installation-only import does not acquire folder lock
  const lockOrder = [];
  const origExclusive = service.exclusive.bind(service);
  service.exclusive = (lockScope, fn) => { lockOrder.push(lockScope); return origExclusive(lockScope, fn); };
  const installOnlyPreview = await playImport.preview({ oauth: true, oauthTarget: 'installation' }, { owner: 'owner', folder: '/app-a', session: 's', vault, scope: folderA });
  await playImport.apply(installOnlyPreview.previewId, { owner: 'owner', folder: '/app-a', session: 's', service, scope: folderA });
  assert.deepEqual(lockOrder, [installKey]);

  // Two-vault import (installation OAuth + folder signing) acquires folder -> installation in strict order
  lockOrder.length = 0;
  const bothPreview = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { owner: 'owner', folder: '/app-a', session: 's', vault, scope: folderA });
  assert.equal(bothPreview.oauth.target, 'installation');
  const bothApplied = await playImport.apply(bothPreview.previewId, { owner: 'owner', folder: '/app-a', session: 's', service, scope: folderA });
  assert.equal(bothApplied.state, 'imported');
  assert.deepEqual(lockOrder, [folderA, installKey]);
});

test('two-vault import binds targetHash to both vaults, reports partial failures, and handles write-unconfirmed per part', async t => {
  const original = fixture(t), { root, playImport } = importFixture(t);
  fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: client.clientSecret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  const folderScope = 'owner\n/two-vault-app', installKey = installationScope('owner');
  const ctx = { owner: 'owner', folder: '/two-vault-app', session: 's', scope: folderScope };

  // 1. targetHash detects changes in installation vault between preview and apply
  const p1 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: original });
  assert.equal(p1.oauth.target, 'installation');
  assert.equal(p1.oauth.change, 'new');
  original.write(installKey, { oauth: { ...client, clientSecret: 'sneaky-change' } });
  await assert.rejects(playImport.apply(p1.previewId, { ...ctx, service: new PlayService({ vault: original }) }), /import-preview-stale/);

  // 2. targetHash also detects changes in folder vault between preview and apply
  const p2 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: original });
  assert.equal(p2.oauth.change, 'replace');
  original.write(folderScope, { fingerprint: 'CHANGED-FOLDER' });
  await assert.rejects(playImport.apply(p2.previewId, { ...ctx, service: new PlayService({ vault: original }) }), /import-preview-stale/);

  // 2b. Pre-rename failure on installation write leaves both installation and folder vaults untouched and throws
  const installHash = digest(installKey);
  const fsFailInstall = {
    ...fs,
    openSync(file, flags, mode) {
      if (flags === 'wx' && String(file).includes(installHash + '.enc.')) throw new Error('injected-install-pre-rename');
      return fs.openSync(file, flags, mode);
    },
  };
  const failInstallVault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsFailInstall });
  const p2b = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: failInstallVault });
  await assert.rejects(playImport.apply(p2b.previewId, { ...ctx, service: new PlayService({ vault: failInstallVault }) }), /injected-install-pre-rename/);
  assert.equal(original.read(folderScope).signing, undefined);

  // 3. Partial write: installation succeeds, folder fails pre-rename -> state:'partial', preview consumed, re-preview reflects actual state
  const folderHash = digest(folderScope);
  const fsFailFolder = {
    ...fs,
    openSync(file, flags, mode) {
      if (flags === 'wx' && String(file).includes(folderHash + '.enc.')) throw new Error('injected-folder-failure');
      return fs.openSync(file, flags, mode);
    },
  };
  const failFolderVault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsFailFolder });
  const p3 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: failFolderVault });
  const partialRes = await playImport.apply(p3.previewId, { ...ctx, service: new PlayService({ vault: failFolderVault }) });
  assert.equal(partialRes.state, 'partial');
  assert.equal(partialRes.parts.oauth.status, 'imported');
  assert.equal(partialRes.parts.signing.status, 'failed');
  assert.equal(partialRes.signing, null);
  assert.equal(original.read(installKey).oauth.clientSecret, client.clientSecret);
  assert.equal(original.read(folderScope).signing, undefined);
  // Preview was invalidated
  await assert.rejects(playImport.apply(p3.previewId, { ...ctx, service: new PlayService({ vault: original }) }), /invalid-or-expired-import-preview/);
  // Next preview shows installation oauth is now 'same', and second apply succeeds idempotently
  const p4 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: original });
  assert.equal(p4.oauth.change, 'same');
  const generationAfterPartial = original.read(installKey).oauth.generation;
  assert.ok(generationAfterPartial);
  const fullRes = await playImport.apply(p4.previewId, { ...ctx, service: new PlayService({ vault: original }) });
  assert.equal(fullRes.state, 'imported');
  // 'same' skips the client write: the generation written by the first (partial) attempt survives the retry.
  assert.equal(original.read(installKey).oauth.generation, generationAfterPartial);
  assert.equal(original.read(folderScope).signing.alias, 'upload');

  // 4. secret-store-write-unconfirmed tracked independently per part (installation unconfirmed, folder imported)
  let dirFsyncCalls = 0;
  const fsUnconfirmedFirst = {
    ...fs,
    fsyncSync(fd) {
      dirFsyncCalls++;
      // Call 1 = temp file of install, Call 2 = dir of install (fail!), Call 3 = temp file of folder, Call 4 = dir of folder (ok)
      if (dirFsyncCalls === 2) throw new Error('injected-install-dir-fsync');
      return fs.fsyncSync(fd);
    },
  };
  // A 'same' client is never rewritten, so rotate the stored secret to force a real installation write here.
  original.write(installKey, { ...original.read(installKey), oauth: { ...client, clientSecret: 'rotated-4', generation: 'g-4' } });
  const unconfirmedVault = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsUnconfirmedFirst });
  const p5 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: unconfirmedVault });
  const res5 = await playImport.apply(p5.previewId, { ...ctx, service: new PlayService({ vault: unconfirmedVault }) });
  assert.equal(res5.state, 'partial');
  assert.equal(res5.parts.oauth.status, 'write-unconfirmed');
  assert.equal(res5.parts.oauth.committed, true);
  assert.equal(res5.parts.signing.status, 'imported');

  // 5. secret-store-write-unconfirmed on folder part only (installation imported, folder unconfirmed)
  let dirFsyncCalls2 = 0;
  const fsUnconfirmedSecond = {
    ...fs,
    fsyncSync(fd) {
      dirFsyncCalls2++;
      if (dirFsyncCalls2 === 4) throw new Error('injected-folder-dir-fsync');
      return fs.fsyncSync(fd);
    },
  };
  original.write(installKey, { ...original.read(installKey), oauth: { ...client, clientSecret: 'rotated-5', generation: 'g-5' } });
  const unconfirmedVault2 = new PlayVault({ directory: original.directory, keyFile: original.keyFile, fsImpl: fsUnconfirmedSecond });
  const p6 = await playImport.preview({ slug: 'sample-app', oauth: true, oauthTarget: 'installation' }, { ...ctx, vault: unconfirmedVault2 });
  const res6 = await playImport.apply(p6.previewId, { ...ctx, service: new PlayService({ vault: unconfirmedVault2 }) });
  assert.equal(res6.state, 'partial');
  assert.equal(res6.parts.oauth.status, 'imported');
  assert.equal(res6.parts.signing.status, 'write-unconfirmed');
  assert.equal(res6.parts.signing.committed, true);
});

test('Disconnect defaults to local-only without revoke, supports explicit revoke, and works in mixed own/inherited setup', async t => {
  const vault = fixture(t);
  const revokedTokens = [];
  const oauth = new PlayOAuth(vault, {
    fetcher: async (url, options) => {
      if (url === 'https://oauth2.googleapis.com/revoke') {
        revokedTokens.push(options.body.get('token'));
        return ok({});
      }
      return ok({ access_token: 'acc', refresh_token: 'ref-' + options.body.get('code'), expires_in: 3600, scope: SCOPE });
    },
  });
  const service = new PlayService({ vault, oauth });
  const folderA = 'owner\n/app-a', folderB = 'owner\n/app-b', installKey = installationScope('owner');

  // Mixed setup: same clientId is installation default (inherited by B) AND own in A
  oauth.configure(installKey, client);
  oauth.configure(folderA, client);
  assert.equal(service.status(folderA).oauthSource, 'own');
  assert.equal(service.status(folderB).oauthSource, 'inherited');
  assert.equal(service.status(folderA).clientId, service.status(folderB).clientId);

  const connect = async (folder, code) => {
    const state = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
    await oauth.callback(state, code, 'sess', 'owner');
  };
  await connect(folderA, 'A');
  await connect(folderB, 'B');

  // Local disconnect on B (default revoke=false) does NOT call Google revoke and leaves A connected
  const localRes = await oauth.disconnect(folderB);
  assert.deepEqual(localRes, { revoked: false });
  assert.deepEqual(revokedTokens, []);
  assert.equal(service.status(folderB).connected, false);
  assert.equal(service.status(folderA).connected, true);

  // Explicit revoke on A (own) calls Google revoke
  const revokeRes = await oauth.disconnect(folderA, { revoke: true });
  assert.deepEqual(revokeRes, { revoked: true });
  assert.deepEqual(revokedTokens, ['ref-A']);
  assert.equal(service.status(folderA).connected, false);
});

test('installation OAuth route enforces protectedOwnerAccess, rejects agent/MCP/widget/browser-agent, and exposes no clientSecret', async t => {
  assert.equal(auth.setPassword('play-install-route-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const vault = fixture(t);
  let revokeCalls = 0;
  const oauth = new PlayOAuth(vault, {
    fetcher: async (url) => {
      if (url === 'https://oauth2.googleapis.com/revoke') { revokeCalls++; return ok({}); }
      return ok({ access_token: 'a', refresh_token: 'r', expires_in: 3600, scope: SCOPE });
    },
  });
  const service = new PlayService({ vault, oauth });
  const app = express();
  app.use((req, _res, next) => { if (req.get('X-Widget')) req.widgetAccess = {}; if (req.get('X-Mcp')) req.mcpIntegration = {}; next(); });
  registerPlayRoutes(app, { service, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play`, query = '?workspaceFolder=/project';
  const installBody = JSON.stringify({ ...client, target: 'installation' });

  // Agent, widget, MCP, missing CSRF, unauthenticated, and browser-agent cannot write installation OAuth
  const previewToken = auth.createSession();
  const previewHeaders = { cookie: `cr_session=${previewToken}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(previewToken), 'content-type': 'application/json', [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { 'content-type': 'application/json' }, body: installBody })).status, 403);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: installBody })).status, 403);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { ...headers, cookie: `cr_session=${agent}` }, body: installBody })).status, 403);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: previewHeaders, body: installBody })).status, 403);
  for (const flag of ['X-Widget', 'X-Mcp']) {
    assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers: { ...headers, [flag]: '1' }, body: installBody })).status, 403);
  }

  // Owner session with CSRF succeeds (even without workspaceFolder query)
  const saved = await fetch(base + '/oauth/configure', { method: 'POST', headers, body: installBody });
  assert.equal(saved.status, 200);
  const installation = await (await fetch(base + '/installation-status', { headers })).json();
  assert.deepEqual(installation, { ok: true, installationOAuth: { clientId: client.clientId, redirectUri: client.redirectUri }, connected: false });
  assert.equal((await fetch(base + '/installation-status', { headers: { ...headers, 'X-Widget': '1' } })).status, 403);
  const statusRes = await (await fetch(base + '/status' + query, { headers })).json();
  assert.equal(statusRes.configured, true);
  assert.equal(statusRes.connected, false);
  assert.equal(statusRes.oauthSource, 'inherited');
  assert.equal(statusRes.clientId, client.clientId);
  assert.equal(JSON.stringify(statusRes).includes(client.clientSecret), false);

  // Connect and test HTTP /oauth/disconnect default (local) vs revoke:true
  const connectRes = await (await fetch(base + '/oauth/connect' + query, { method: 'POST', headers })).json();
  const state = new URL(connectRes.authorizationUrl).searchParams.get('state');
  assert.equal((await fetch(`${base}/callback?state=${encodeURIComponent(state)}&code=ok`, { headers })).status, 200);
  assert.equal((await (await fetch(base + '/status' + query, { headers })).json()).connected, true);

  const localDisconnect = await fetch(base + '/oauth/disconnect' + query, { method: 'POST', headers, body: JSON.stringify({}) });
  assert.equal(localDisconnect.status, 200);
  assert.equal((await localDisconnect.json()).revoked, false);
  assert.equal(revokeCalls, 0);

  // Reconnect, then revoke:true
  const connectRes2 = await (await fetch(base + '/oauth/connect' + query, { method: 'POST', headers })).json();
  const state2 = new URL(connectRes2.authorizationUrl).searchParams.get('state');
  const redirect = `${client.redirectUri}?state=${state2}&code=4%2Fprivate%2Bcode&scope=example`;
  const complete = (callbackUrl, folder = query, h = headers) => fetch(base + '/oauth/complete' + folder, {
    method: 'POST', headers: h, body: JSON.stringify({ callbackUrl }),
  });
  assert.equal((await complete(redirect, query, { cookie: headers.cookie })).status, 403);
  assert.equal((await complete(redirect, query, previewHeaders)).status, 403);
  assert.equal((await complete(redirect, '?workspaceFolder=/other')).status, 400);
  for (const bad of ['invalid', redirect.replace('/callback', '/other'), 'ftp://x/api/devices/android/play/callback?state=x&code=y', redirect + '&state=x', redirect + '&code=y', redirect + '&error=access_denied']) {
    const response = await complete(bad);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error: 'invalid-oauth-url' });
  }
  assert.deepEqual(await (await complete(redirect)).json(), { ok: true, state: 'connected' });
  assert.equal((await complete(redirect)).status, 400);
  const fullDisconnect = await fetch(base + '/oauth/disconnect' + query, { method: 'POST', headers, body: JSON.stringify({ revoke: true }) });
  assert.equal(fullDisconnect.status, 200);
  assert.equal((await fullDisconnect.json()).revoked, true);
  assert.equal(revokeCalls, 1);

  // Folder override + reset route + invalid target/disconnect validation
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers, body: JSON.stringify({ ...client, target: 'global' }) })).status, 400);
  assert.equal((await fetch(base + '/oauth/disconnect' + query, { method: 'POST', headers, body: JSON.stringify({ revoke: 'yes' }) })).status, 400);
  assert.equal((await fetch(base + '/oauth/configure' + query, { method: 'POST', headers, body: JSON.stringify({ ...client, clientId: 'override.apps.googleusercontent.com', target: 'folder' }) })).status, 200);
  assert.equal((await (await fetch(base + '/status' + query, { headers })).json()).oauthSource, 'own');
  assert.equal((await fetch(base + '/oauth/reset' + query, { method: 'POST', headers: { ...headers, cookie: `cr_session=${agent}` } })).status, 403);
  assert.equal((await fetch(base + '/oauth/reset' + query, { method: 'POST', headers })).status, 200);
  assert.equal((await (await fetch(base + '/status' + query, { headers })).json()).oauthSource, 'inherited');
});

/** Service whose real PlayOAuth refreshes through a fake token endpoint (rotating the refresh token) and fakes the Play API. */
function refreshingPublisher(t, bag, { rotate = true } = {}) {
  const vault = fixture(t); vault.write(scope, bag);
  const now = 1_000_000, bytes = Buffer.from('signed-test-bundle'), calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    if (url === 'https://oauth2.googleapis.com/token') return ok({ access_token: 'fresh-access', ...(rotate ? { refresh_token: 'rotated-refresh' } : {}), expires_in: 3600, scope: SCOPE });
    if (url.endsWith('/edits')) return ok({ id: 'our-edit', expiryTimeSeconds: '9999999999' });
    if (url.endsWith('/tracks')) return ok({ tracks: [] });
    if (url.endsWith('/bundles')) return ok({ bundles: [] });
    if (url.includes('uploadType=media')) return ok({ versionCode: 12, sha256: digest(bytes) });
    return ok({});
  };
  const oauth = new PlayOAuth(vault, { now: () => now, fetcher });
  const service = new PlayService({ vault, oauth, fetcher, builder: async () => ({ bytes, fingerprint: 'CERT' }) });
  return { service, vault, now };
}
const signing = { keystore: 'dGVzdA==', alias: 'upload', storePassword: 'secret', keyPassword: 'secret' };

test('prepare keeps the token refreshed mid-request (legacy token, rotated refresh_token) instead of reverting it', async t => {
  // Legacy bag: own client without generation, expired token without generation.
  const { service, vault, now } = refreshingPublisher(t, { oauth: { ...client }, signing, tokens: { access_token: 'old', refresh_token: 'legacy-refresh', expires: 1 } });
  assert.equal(vault.read(scope).tokens.generation, undefined);
  const release = await service.prepare(scope, '/project', config);
  assert.equal(release.state, 'ready');
  const after = vault.read(scope);
  assert.ok(after.tokens.generation, 'refresh stamps a generation');
  assert.equal(after.tokens.refresh_token, 'rotated-refresh');
  assert.equal(after.tokens.access_token, 'fresh-access');
  assert.ok(after.tokens.expires > now);
  assert.equal(after.release.state, 'ready');
  assert.equal(after.fingerprint, 'CERT');
  assert.equal(service.status(scope).connected, true);
});

test('submit keeps the token refreshed mid-request (expired token, rotated refresh_token) instead of reverting it', async t => {
  const { service, vault } = refreshingPublisher(t, { oauth: { ...client, generation: 'g1' }, signing, tokens: { access_token: 'old', refresh_token: 'r0', expires: 1e12, generation: 'g1' } });
  const release = await service.prepare(scope, '/project', config);
  // Expire the token between prepare and submit so submit's own request() refreshes it.
  const bag = vault.read(scope); bag.tokens.expires = 1; vault.write(scope, bag);
  const submitted = await service.submit(scope, confirmation(release));
  assert.equal(submitted.state, 'submitted');
  const after = vault.read(scope);
  assert.equal(after.tokens.refresh_token, 'rotated-refresh');
  assert.equal(after.tokens.access_token, 'fresh-access');
  assert.equal(after.tokens.generation, 'g1');
  assert.equal(after.release.state, 'submitted');
});

test('status uses one snapshot and an unavailable installation vault does not hide the folder\'s own client', t => {
  const vault = fixture(t);
  const folder = 'owner\n/own-app', installKey = installationScope('owner');
  vault.write(folder, { oauth: { ...client, generation: 'own-g' }, signing, tokens: { refresh_token: 'r', generation: 'own-g' }, release: { id: 'x', state: 'ready' } });
  vault.write(installKey, { oauth: { ...client, clientId: 'inst.apps.googleusercontent.com', generation: 'inst-g' } });
  const real = vault.read.bind(vault);
  vault.read = s => { if (s === installKey) throw new Error('installation-vault-unavailable'); return real(s); };
  const service = new PlayService({ vault });
  const st = service.status(folder);
  assert.equal(st.connected, true);
  assert.equal(st.oauthSource, 'own');
  assert.equal(st.signingConfigured, true);
  assert.equal(st.release.state, 'ready');
  assert.equal(st.installationOAuth, null);
  assert.equal(st.installationUnavailable, true);
  assert.equal(st.state, undefined);
  // A folder without its own client cannot resolve one while the installation vault is unreadable.
  vault.write('owner\n/inherit-app', { tokens: { refresh_token: 'r', generation: 'inst-g' } });
  const inherit = service.status('owner\n/inherit-app');
  assert.equal(inherit.configured, false);
  assert.equal(inherit.installationUnavailable, true);
});

// ---- Global Google Play connection (installation tokens inherited by folders) ----
const installKey = installationScope('owner');
const tokenReply = (extra = {}) => ok({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, scope: SCOPE, ...extra });
async function connectScope(oauth, target, code = 'code') {
  const state = new URL(oauth.start(target, 'sess')).searchParams.get('state');
  await oauth.callback(state, code, 'sess', 'owner');
}
function globalFixture(t, fetcher = async () => tokenReply(), now = () => 1_000_000) {
  const vault = fixture(t);
  const oauth = new PlayOAuth(vault, { fetcher, now });
  const service = new PlayService({ vault, oauth, fetcher });
  oauth.configure(installKey, client);
  return { vault, oauth, service };
}

test('one global connection serves folders: own tokens win, a folder with its own client is not connected, overriding the client keeps global tokens', async t => {
  const { vault, oauth, service } = globalFixture(t);
  const folderA = 'owner\n/app-a', folderB = 'owner\n/app-b';
  assert.equal(service.status(installKey).connected, false);
  await connectScope(oauth, installKey);
  assert.equal(service.status(installKey).connected, true);
  let st = service.status(folderA);
  assert.equal(st.connected, true); assert.equal(st.tokenSource, 'inherited'); assert.equal(st.installationConnected, true);
  assert.equal(JSON.stringify(st).includes('refresh-1'), false);
  // own tokens take precedence over the installation ones
  const stateB = new URL(oauth.start(folderB, 'sess')).searchParams.get('state');
  await oauth.callback(stateB, 'c2', 'sess', 'owner');
  assert.equal(service.status(folderB).tokenSource, 'own');
  assert.equal(vault.read(installKey).tokens.refresh_token, 'refresh-1');
  // folder client override: own client + no own tokens -> not connected, no oauth-config-changed
  oauth.configure(folderA, { ...client, clientId: 'own.apps.googleusercontent.com' });
  st = service.status(folderA);
  assert.equal(st.connected, false); assert.equal(st.tokenSource, 'none'); assert.equal(st.reason, undefined); assert.equal(st.installationConnected, true);
  await assert.rejects(oauth.token(folderA), /oauth-not-connected/);
  // overriding a client in B deletes B's own tokens and leaves the global ones intact
  oauth.configure(folderB, { ...client, clientId: 'own-b.apps.googleusercontent.com' });
  assert.equal(vault.read(folderB).tokens, undefined);
  assert.equal(service.status(installKey).connected, true);
  assert.equal(vault.read(installKey).tokens.refresh_token, 'refresh-1');
});

test('prepare and submit run on inherited installation tokens', async t => {
  const bytes = Buffer.from('signed-test-bundle');
  const fetcher = async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') return tokenReply();
    assert.equal(options.headers.Authorization, 'Bearer access-1');
    if (url.endsWith('/edits')) return ok({ id: 'our-edit', expiryTimeSeconds: '9999999999' });
    if (url.endsWith('/tracks')) return ok({ tracks: [] });
    if (url.endsWith('/bundles')) return ok({ bundles: [] });
    if (url.includes('uploadType=media')) return ok({ versionCode: 12, sha256: digest(bytes) });
    return ok({});
  };
  const { vault, oauth, service } = globalFixture(t, fetcher);
  service.builder = async () => ({ bytes, fingerprint: 'CERT' });
  vault.write(scope, { signing });
  await connectScope(oauth, installKey);
  const release = await service.prepare(scope, '/project', config);
  assert.equal(release.state, 'ready');
  assert.equal((await service.submit(scope, confirmation(release))).state, 'submitted');
  assert.equal(vault.read(scope).tokens, undefined, 'the folder never receives a copy of the global tokens');
});

test('changing the installation client drops installation tokens and pending state; an identical save keeps them', async t => {
  const { vault, oauth, service } = globalFixture(t);
  const folder = 'owner\n/app-a';
  await connectScope(oauth, installKey);
  const generation = vault.read(installKey).oauth.generation;
  const pendingUrl = new URL(oauth.start(installKey, 'sess'));
  oauth.configure(installKey, { ...client });
  assert.equal(vault.read(installKey).oauth.generation, generation);
  assert.equal(vault.read(installKey).tokens.refresh_token, 'refresh-1');
  assert.equal(oauth.pending.size, 1);
  // own tokens of a folder that inherits the installation client go stale on a client change
  const stateF = new URL(oauth.start(folder, 'sess')).searchParams.get('state');
  await oauth.callback(stateF, 'c', 'sess', 'owner');
  oauth.configure(installKey, { ...client, clientSecret: 'rotated-secret' });
  assert.equal(vault.read(installKey).tokens, undefined);
  assert.equal(oauth.pending.size, 0);
  await assert.rejects(oauth.callback(pendingUrl.searchParams.get('state'), 'c', 'sess', 'owner'), /state/);
  assert.equal(service.status(installKey).connected, false);
  const st = service.status(folder);
  assert.equal(st.connected, false); assert.equal(st.reason, 'oauth-config-changed');
  await assert.rejects(oauth.token(folder), /oauth-config-changed/);
});

test('import of an installation client: replace drops installation tokens and pending, same keeps them', async t => {
  const { vault, oauth, service } = globalFixture(t);
  const { root, playImport } = importFixture(t);
  const write = secret => fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: secret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  const folder = 'owner\n/app-a', ctx = { owner: 'owner', folder: '/app-a', session: 's', scope: folder };
  await connectScope(oauth, installKey);
  const run = async () => { const p = await playImport.preview({ oauth: true, oauthTarget: 'installation' }, { ...ctx, vault }); return playImport.apply(p.previewId, { ...ctx, service }); };
  write(client.clientSecret);
  assert.equal((await run()).oauth.change, 'same');
  assert.equal(vault.read(installKey).tokens.refresh_token, 'refresh-1');
  oauth.start(installKey, 'sess');
  write('replaced-secret');
  assert.equal((await run()).oauth.change, 'replace');
  assert.equal(vault.read(installKey).tokens, undefined);
  assert.equal(oauth.pending.size, 0);
});

test('disconnect only touches the tokens of its own scope and never claims a revoke that did not happen', async t => {
  const revoked = [];
  const { oauth, service } = globalFixture(t, async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/revoke') { revoked.push(options.body.get('token')); return ok({}); }
    return tokenReply();
  });
  const folder = 'owner\n/app-a';
  await connectScope(oauth, installKey);
  assert.deepEqual(await oauth.disconnect(folder, { revoke: true }), { revoked: false, reason: 'nothing-to-disconnect' });
  assert.deepEqual(revoked, []);
  assert.equal(service.status(folder).connected, true, 'folder disconnect leaves the global connection');
  assert.deepEqual(await oauth.disconnect(installKey, { revoke: true }), { revoked: true });
  assert.deepEqual(revoked, ['refresh-1']);
  assert.equal(service.status(folder).connected, false);
  assert.deepEqual(await oauth.disconnect(installKey), { revoked: false, reason: 'nothing-to-disconnect' });
});

test('an unreadable installation vault reports a disconnected folder without throwing', async t => {
  const { vault, oauth, service } = globalFixture(t);
  await connectScope(oauth, installKey);
  const real = vault.read.bind(vault);
  vault.read = s => { if (s === installKey) throw new Error('unavailable'); return real(s); };
  const st = service.status('owner\n/app-a');
  assert.equal(st.connected, false); assert.equal(st.tokenSource, 'none'); assert.equal(st.installationUnavailable, true);
});

function refreshGate() {
  let release; const gate = new Promise(resolve => { release = resolve; });
  return { gate, release };
}
function expiredInstallBag(extra = {}) {
  return { oauth: { ...client, generation: 'g1' }, tokens: { access_token: 'stale', refresh_token: 'r-old', expires: 1, generation: 'g1', connectionId: 'conn-1', ...extra } };
}

test('two independent services refresh the shared installation tokens once without release-busy', async t => {
  const gate = refreshGate(); let refreshes = 0;
  const fetcher = async url => { if (url.endsWith('/token')) { refreshes++; await gate.gate; return tokenReply({ access_token: 'fresh', refresh_token: undefined }); } return ok({}); };
  const vault = fixture(t); vault.write(installKey, expiredInstallBag());
  const a = new PlayService({ vault, fetcher }), b = new PlayService({ vault, fetcher });
  const held = a.exclusive('owner\n/app-a', async () => { const x = a.oauth.token('owner\n/app-a'); const y = b.oauth.token('owner\n/app-b'); await new Promise(r => setImmediate(r)); gate.release(); return Promise.all([x, y]); });
  assert.deepEqual(await held, ['fresh', 'fresh']);
  assert.equal(refreshes, 1);
  assert.equal(vault.read(installKey).tokens.connectionId, 'conn-1');
  assert.equal(vault.read(installKey).tokens.refresh_token, 'r-old');
});

test('a folder that overrides its client while a shared refresh runs fails, the other folder still gets its token', async t => {
  const gate = refreshGate();
  const fetcher = async () => { await gate.gate; return tokenReply({ access_token: 'fresh' }); };
  const vault = fixture(t); vault.write(installKey, expiredInstallBag());
  const oauth = new PlayOAuth(vault, { fetcher, now: () => 1_000_000 });
  const a = oauth.token('owner\n/app-a'), b = oauth.token('owner\n/app-b');
  await new Promise(r => setImmediate(r));
  oauth.configure('owner\n/app-b', { ...client, clientId: 'b.apps.googleusercontent.com' });
  gate.release();
  await assert.rejects(b, /oauth-config-changed|oauth-not-connected/);
  assert.equal(await a, 'fresh');
});

test('disconnect + reconnect with an identical refresh token during a refresh is rejected for every caller', async t => {
  const gate = refreshGate();
  const fetcher = async (url) => { if (url.endsWith('/token')) { await gate.gate; return tokenReply({ access_token: 'old-connection-access', refresh_token: 'r-old' }); } return ok({}); };
  const vault = fixture(t); vault.write(installKey, expiredInstallBag());
  const oauth = new PlayOAuth(vault, { fetcher, now: () => 1_000_000 });
  const first = oauth.token('owner\n/app-a');
  await new Promise(r => setImmediate(r));
  const joined = oauth.token('owner\n/app-b');
  await oauth.disconnect(installKey);
  const bag = vault.read(installKey); bag.tokens = { access_token: 'new', refresh_token: 'r-old', expires: 1, generation: 'g1', connectionId: 'conn-2' }; vault.write(installKey, bag);
  gate.release();
  await assert.rejects(first, /oauth-config-changed/);
  await assert.rejects(joined, /oauth-config-changed/);
  assert.equal(vault.read(installKey).tokens.access_token, 'new');
});

test('a failed shared refresh fails every caller, clears the coordinator, and the next call retries', async t => {
  let mode = 'fail', calls = 0;
  const fetcher = async () => { calls++; if (mode === 'fail') return new Response('{}', { status: 500 }); return tokenReply({ access_token: 'recovered' }); };
  const vault = fixture(t); vault.write(installKey, expiredInstallBag());
  const oauth = new PlayOAuth(vault, { fetcher, now: () => 1_000_000 });
  const results = await Promise.allSettled([oauth.token('owner\n/app-a'), oauth.token('owner\n/app-b')]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'rejected']);
  assert.equal(calls, 1);
  mode = 'ok';
  assert.equal(await oauth.token('owner\n/app-a'), 'recovered');
  assert.equal(calls, 2);
  // a committed-but-unconfirmed write surfaces to every caller too and still clears the coordinator
  const bag = vault.read(installKey); bag.tokens.expires = 1; vault.write(installKey, bag);
  const realWrite = vault.write.bind(vault);
  vault.write = () => { throw Object.assign(new Error('secret-store-write-unconfirmed'), { code: 'secret-store-write-unconfirmed', committed: true }); };
  const unconfirmed = await Promise.allSettled([oauth.token('owner\n/app-a'), oauth.token('owner\n/app-b')]);
  assert.deepEqual(unconfirmed.map(r => r.reason?.code), ['secret-store-write-unconfirmed', 'secret-store-write-unconfirmed']);
  vault.write = realWrite;
  assert.equal(await oauth.token('owner\n/app-a'), 'recovered');
});

// ---- Pasting the callback address ----
const withCode = (stateValue, code = 'g-code') => `${client.redirectUri}?state=${encodeURIComponent(stateValue)}&code=${encodeURIComponent(code)}`;

test('pasting a callback address rejects wrong, foreign, expired, replayed and cross-section state with opaque codes and never consumes on a wrong target', async t => {
  let clock = 1_000_000;
  const { vault, oauth, service } = globalFixture(t, async () => tokenReply(), () => clock);
  const folder = 'owner\n/app-a';
  const stateOf = target => new URL(oauth.start(target, 'sess')).searchParams.get('state');
  const opaque = (promise, code) => assert.rejects(promise, error => error.code === code);
  // wrong state
  await opaque(service.finishOAuthUrl(installKey, withCode('nope'), 'sess', 'owner'), 'invalid-or-expired-oauth-state');
  // foreign session
  let state = stateOf(installKey);
  await opaque(service.finishOAuthUrl(installKey, withCode(state), 'other-session', 'owner'), 'invalid-or-expired-oauth-state');
  assert.equal(oauth.pending.has(state), true, 'a foreign session does not consume the state');
  // installation state pasted into the folder section (and vice versa)
  await opaque(service.finishOAuthUrl(folder, withCode(state), 'sess', 'owner'), 'invalid-or-expired-oauth-state');
  assert.equal(oauth.pending.has(state), true);
  const folderState = stateOf(folder);
  await opaque(service.finishOAuthUrl(installKey, withCode(folderState), 'sess', 'owner'), 'invalid-or-expired-oauth-state');
  assert.equal(oauth.pending.has(folderState), true);
  // wrong path / protocol / credentials / fragment / duplicates / error do not consume the state either
  for (const bad of [withCode(state).replace('/callback', '/other'), withCode(state).replace('https:', 'ftp:'), withCode(state).replace('https://', 'https://u:p@'), withCode(state) + '#x', withCode(state) + '&state=y', withCode(state) + '&code=y', withCode(state) + '&error=access_denied']) {
    await opaque(service.finishOAuthUrl(installKey, bad, 'sess', 'owner'), 'invalid-oauth-url');
    assert.equal(oauth.pending.has(state), true);
  }
  // another host (phone address) is fine; the state is single-use
  await service.finishOAuthUrl(installKey, withCode(state).replace('cretli.example', '192.168.1.20:3011'), 'sess', 'owner');
  assert.equal(service.status(installKey).connected, true);
  await opaque(service.finishOAuthUrl(installKey, withCode(state), 'sess', 'owner'), 'invalid-or-expired-oauth-state');
  // expired
  state = stateOf(installKey); clock += 600001;
  await opaque(service.finishOAuthUrl(installKey, withCode(state), 'sess', 'owner'), 'invalid-or-expired-oauth-state');
  assert.equal(vault.read(installKey).tokens.refresh_token, 'refresh-1');
});

test('codes, tokens and Google error text never reach the console', async t => {
  const secrets = ['super-code-marker', 'access-marker', 'refresh-marker'];
  const logged = [];
  for (const level of ['log', 'warn', 'error', 'info', 'debug']) t.mock.method(console, level, (...args) => logged.push(args.map(String).join(' ')));
  const fetcher = async (url, options) => {
    if (url === 'https://oauth2.googleapis.com/token') return options.body.get('grant_type') === 'authorization_code' ? tokenReply({ access_token: 'access-marker', refresh_token: 'refresh-marker', expires_in: 1 }) : tokenReply({ access_token: 'access-marker' });
    return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: 'bad Bearer access-marker and ya29.leaked-token and refresh-marker', errors: [{ reason: 'forbidden' }] } }), { status: 403 });
  };
  const { oauth, service } = globalFixture(t, fetcher, () => 1_000_000);
  const state = new URL(oauth.start(installKey, 'sess')).searchParams.get('state');
  await service.finishOAuthUrl(installKey, withCode(state, 'super-code-marker'), 'sess', 'owner');
  await assert.rejects(service.request(scope.replace('/project', '/x'), 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/p/edits', 'POST', {}), error => error.code === 'google-request-rejected-403');
  await assert.rejects(service.finishOAuthUrl(installKey, withCode('x', 'super-code-marker'), 'sess', 'owner'));
  const output = logged.join('\n');
  assert.ok(output.includes('google') || output.includes('play request rejected'), 'the rejected call is still logged');
  for (const secret of [...secrets, 'ya29.leaked-token']) assert.equal(output.includes(secret), false, secret);
});

test('global OAuth routes: owner-only, agent/MCP/widget/browser-agent refused without vault or state change, target validated, folder routes blocked for the agent browser', async t => {
  assert.equal(auth.setPassword('play-global-route-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const agentPageToken = auth.createSession();
  const browserAgent = { cookie: `cr_session=${agentPageToken}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agentPageToken), 'content-type': 'application/json', [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
  const { vault, service } = globalFixture(t, async () => tokenReply());
  const owner = auth.getInstallationOwnerIdentity();
  assert.ok(owner);
  const app = express();
  app.use((req, _res, next) => { if (req.get('X-Widget')) req.widgetAccess = {}; if (req.get('X-Mcp')) req.mcpIntegration = {}; next(); });
  registerPlayRoutes(app, { service, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play`, query = '?workspaceFolder=/project';
  const instKey = installationScope(owner);
  const roleService = service; roleService.oauth.configure(instKey, client);
  const post = (route, body, h = headers, q = '') => fetch(base + route + q, { method: 'POST', headers: h, body: JSON.stringify(body) });
  const before = () => JSON.stringify([vault.read(instKey), vault.read(owner + '\n/project'), [...service.oauth.pending.keys()]]);
  const snapshot = before();
  for (const h of [{ 'content-type': 'application/json' }, { cookie: headers.cookie, 'content-type': 'application/json' }, { ...headers, cookie: `cr_session=${agent}` }, browserAgent, { ...headers, 'X-Widget': '1' }, { ...headers, 'X-Mcp': '1' }]) {
    for (const route of ['/oauth/connect', '/oauth/disconnect', '/oauth/complete']) {
      assert.equal((await post(route, { target: 'installation', callbackUrl: withCode('x') }, h)).status, 403, route);
    }
  }
  // the agent browser is also refused on the folder routes, before any change
  for (const route of ['/oauth/connect', '/oauth/disconnect', '/oauth/reset', '/oauth/configure']) {
    assert.equal((await post(route, { ...client }, browserAgent, query)).status, 403, route);
  }
  assert.equal((await post('/oauth/connect', { target: 'installation' }, browserAgent)).status, 403);
  assert.equal((await fetch(base + '/callback?state=x&code=y', { headers: browserAgent })).status, 403);
  assert.equal(before(), snapshot);
  { const r = await post('/oauth/connect', { target: 'global' }); assert.equal(r.status, 400, await r.text()); }
  // global connect + paste; a folder section cannot finish an installation state
  const connected = await (await post('/oauth/connect', { target: 'installation' })).json();
  const state = new URL(connected.authorizationUrl).searchParams.get('state');
  assert.equal((await post('/oauth/complete', { callbackUrl: withCode(state) }, headers, query)).status, 400);
  assert.equal(service.oauth.pending.has(state), true);
  assert.equal((await post('/oauth/complete', { target: 'installation', callbackUrl: withCode(state) })).status, 200);
  const info = await (await fetch(base + '/installation-status', { headers })).json();
  assert.equal(info.connected, true);
  const inherited = await (await fetch(base + '/status' + query, { headers })).json();
  assert.equal(inherited.connected, true); assert.equal(inherited.tokenSource, 'inherited');
  assert.equal(JSON.stringify(inherited).includes('refresh-1'), false);
  // positive GET callback from a human session still works
  const second = await (await post('/oauth/connect', { target: 'installation' })).json();
  assert.equal((await fetch(`${base}/callback?state=${encodeURIComponent(new URL(second.authorizationUrl).searchParams.get('state'))}&code=ok`, { headers })).status, 200);
  const dropped = await (await post('/oauth/disconnect', { target: 'installation' })).json();
  assert.equal(dropped.revoked, false);
  assert.equal((await (await fetch(base + '/status' + query, { headers })).json()).connected, false);
});

test('a rejected Google call on an inherited connection never stores a secret in errorDetail, status() or play_status', async t => {
  const marker = 'refresh-secret-marker';
  const bytes = Buffer.from('signed-test-bundle');
  const fetcher = async url => {
    if (url === 'https://oauth2.googleapis.com/token') return tokenReply();
    if (url.endsWith('/edits')) return new Response(JSON.stringify({ error: { status: 'PERMISSION_DENIED', message: `bad ${marker}`, errors: [{ reason: marker }, { reason: 'forbidden', message: marker }] } }), { status: 403 });
    return ok({});
  };
  const { vault, oauth, service } = globalFixture(t, fetcher);
  service.builder = async () => ({ bytes, fingerprint: 'CERT' });
  vault.write(scope, { signing });
  await connectScope(oauth, installKey);
  const logged = [];
  for (const level of ['log', 'warn', 'error']) t.mock.method(console, level, (...args) => logged.push(args.join(' ')));
  await assert.rejects(service.prepare(scope, '/project', config), /google-request-rejected-403/);
  const stored = vault.read(scope).release;
  assert.equal(stored.state, 'preparation-failed');
  const { createPlayRequests } = await import('../lib/android/play/requests.js');
  const requests = createPlayRequests({ service, ownerIdentity: () => 'owner', notify: () => {} });
  const viaRequests = await requests.status(scope.slice('owner\n'.length));
  for (const text of [JSON.stringify(service.status(scope)), JSON.stringify(viaRequests), logged.join('\n')]) assert.equal(text.includes(marker), false);
  assert.match(stored.errorDetail, /PERMISSION_DENIED \| forbidden$/);
});

test('installation client write: pending cleared on success and on a committed-unconfirmed write, kept on an uncommitted failure and on an identical save', async t => {
  const { vault, oauth } = globalFixture(t);
  const newClient = { ...client, clientSecret: 'another-secret' };
  const realWrite = vault.write.bind(vault);
  const withPending = () => { oauth.start(installKey, 'sess'); assert.equal(oauth.pending.size, 1); };
  withPending();
  vault.write = () => { throw Object.assign(new Error('write-failed'), { code: 'write-failed' }); };
  assert.throws(() => oauth.configure(installKey, newClient), /write-failed/);
  assert.equal(oauth.pending.size, 1, 'uncommitted failure keeps pending');
  vault.write = () => { throw Object.assign(new Error('secret-store-write-unconfirmed'), { committed: true }); };
  assert.throws(() => oauth.configure(installKey, newClient), /unconfirmed/);
  assert.equal(oauth.pending.size, 0, 'committed write clears pending');
  vault.write = realWrite;
  withPending(); oauth.configure(installKey, client);
  assert.equal(oauth.pending.size, 1, 'identical save keeps pending');
  oauth.configure(installKey, newClient);
  assert.equal(oauth.pending.size, 0);
});

test('import of an installation client only clears pending when the client changes and the write may have committed', async t => {
  const { vault, oauth, service } = globalFixture(t);
  const { root, playImport } = importFixture(t);
  const write = secret => fs.writeFileSync(path.join(root, 'oauth-client.json'), JSON.stringify({ web: { client_id: client.clientId, client_secret: secret, redirect_uris: [client.redirectUri] } }), { mode: 0o600 });
  const folder = 'owner\n/app-a', ctx = { owner: 'owner', folder: '/app-a', session: 's', scope: folder };
  const run = async () => { const p = await playImport.preview({ oauth: true, oauthTarget: 'installation' }, { ...ctx, vault }); return playImport.apply(p.previewId, { ...ctx, service }); };
  const realWrite = vault.write.bind(vault);
  oauth.start(installKey, 'sess');
  write(client.clientSecret);
  await run();
  assert.equal(oauth.pending.size, 1, 'same client: pending kept');
  write('changed-secret');
  vault.write = () => { throw Object.assign(new Error('boom'), { code: 'boom' }); };
  await assert.rejects(run(), /boom/);
  assert.equal(oauth.pending.size, 1, 'uncommitted failure: pending kept');
  vault.write = () => { throw Object.assign(new Error('secret-store-write-unconfirmed'), { committed: true }); };
  await assert.rejects(run(), /unconfirmed/);
  assert.equal(oauth.pending.size, 0, 'committed failure: pending cleared');
  vault.write = realWrite;
  oauth.start(installKey, 'sess');
  await run();
  assert.equal(oauth.pending.size, 0, 'success: pending cleared');
});
