import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import * as auth from '../lib/auth.js';
import { PlayVault } from '../lib/android/play/vault.js';
import { PlayService } from '../lib/android/play/service.js';
import { PlayImport } from '../lib/android/play/import.js';
import { PlayBulkImport } from '../lib/android/play/bulk-import.js';
import { registerPlayRoutes } from '../lib/android/play/routes.js';
import { getBrowserAgentPageToken, BROWSER_AGENT_PAGE_HEADER } from '../lib/local-login.js';

const cert = fs.readFileSync(new URL('./fixtures/play-upload-public-cert.txt', import.meta.url), 'utf8');
const scopeOf = folder => 'owner\n' + path.resolve(folder);

function setup(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'play-bulk-test-'))); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const vaultDir = path.join(root, 'vault'), keyFile = path.join(root, 'master');
  fs.mkdirSync(vaultDir, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const vault = new PlayVault({ directory: vaultDir, keyFile });
  const importDir = path.join(root, 'import'); fs.mkdirSync(importDir, { mode: 0o700 });
  const addApp = (slug, extra = '') => {
    const dir = path.join(importDir, slug); fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'upload-key.txt'), `keystore=upload.jks\nalias=upload\nstore_password=private-store\nkey_password=private-key\n${extra}`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'upload.jks'), `keystore-${slug}`, { mode: 0o600 });
  };
  const projects = path.join(root, 'projects'); fs.mkdirSync(projects);
  const project = (name, packageName) => { const dir = path.join(projects, name); fs.mkdirSync(dir); return { dir, packageName }; };
  const folders = [project('CrejtAlpha', 'com.example.alpha'), project('BetaApp', 'com.example.beta'), project('Twin', 'com.example.twin'), project('twin-copy', 'com.example.twin')];
  const packages = new Map(folders.map(item => [item.dir, item.packageName]));
  const playImport = new PlayImport({ directory: importDir, runner: async () => cert });
  const bulk = new PlayBulkImport({ playImport, listFolders: () => [...folders.map(item => item.dir), folders[0].dir, '/does/not/exist', 'relative'], packageOf: folder => packages.get(folder) || null });
  return { root, vault, importDir, addApp, folders, playImport, bulk, service: new PlayService({ vault }) };
}

test('bulk import matches apps to project folders by name, package or folder line and never guesses', async t => {
  const { vault, addApp, folders, bulk, service } = setup(t);
  addApp('crejt-alpha');                                  // name match: CrejtAlpha
  addApp('beta', 'package=com.example.beta\n');           // package match: BetaApp
  addApp('twin-by-package', 'package=com.example.twin\n'); // two folders share the package
  addApp('twin', `folder=${folders[2].dir}\n`);            // explicit folder wins
  addApp('nowhere');                                      // no folder
  addApp('outside', 'folder=/etc\n');                     // not a registered folder
  const preview = await bulk.preview({ owner: 'owner', session: 's', vault, scopeOf });
  const by = Object.fromEntries(preview.items.map(item => [item.slug, item]));
  assert.equal(by['crejt-alpha'].folder, folders[0].dir); assert.equal(by['crejt-alpha'].status, 'ready');
  assert.equal(by['crejt-alpha'].packageName, 'com.example.alpha'); assert.match(by['crejt-alpha'].fingerprint, /^[A-F0-9:]+$/);
  assert.equal(by.beta.folder, folders[1].dir);
  assert.equal(by.twin.folder, folders[2].dir);
  assert.deepEqual([by['twin-by-package'].status, by['twin-by-package'].error], ['unmatched', 'import-folder-ambiguous']);
  assert.deepEqual([by.nowhere.status, by.nowhere.error], ['unmatched', 'import-folder-not-found']);
  assert.deepEqual([by.outside.status, by.outside.error], ['unmatched', 'import-folder-not-found']);
  const json = JSON.stringify(preview);
  assert.equal(json.includes('private-'), false, 'no password in the preview');
  assert.equal(json.includes('previewId'), false, 'per-app preview ids stay on the server');
  assert.ok(preview.bulkId);

  // Bound to owner and session, single use.
  await assert.rejects(bulk.apply(preview.bulkId, { owner: 'owner', session: 'other', service, scopeOf }), /invalid-or-expired-import-preview/);
  const again = await bulk.preview({ owner: 'owner', session: 's', vault, scopeOf });
  const applied = await bulk.apply(again.bulkId, { owner: 'owner', session: 's', service, scopeOf });
  assert.equal(applied.state, 'imported');
  assert.deepEqual(applied.results.map(item => item.slug).sort(), ['beta', 'crejt-alpha', 'twin']);
  for (const folder of [folders[0].dir, folders[1].dir, folders[2].dir]) {
    const bag = vault.read(scopeOf(folder));
    assert.equal(bag.signing.alias, 'upload'); assert.match(bag.fingerprint, /^[A-F0-9:]+$/);
  }
  assert.deepEqual(vault.read(scopeOf(folders[3].dir)), {}, 'the ambiguous twin is untouched');
  await assert.rejects(bulk.apply(again.bulkId, { owner: 'owner', session: 's', service, scopeOf }), /invalid-or-expired-import-preview/);

  // Keys already saved are reported, not rewritten.
  const third = await bulk.preview({ owner: 'owner', session: 's', vault, scopeOf });
  assert.equal(third.items.find(item => item.slug === 'crejt-alpha').status, 'current');
  assert.equal(third.bulkId, null);
});

test('bulk import reports a changed source per app and keeps applying the others', async t => {
  const { vault, importDir, addApp, folders, bulk, service } = setup(t);
  addApp('crejt-alpha'); addApp('beta', 'package=com.example.beta\n');
  const preview = await bulk.preview({ owner: 'owner', session: 's', vault, scopeOf });
  fs.writeFileSync(path.join(importDir, 'beta', 'upload.jks'), 'changed', { mode: 0o600 });
  const applied = await bulk.apply(preview.bulkId, { owner: 'owner', session: 's', service, scopeOf });
  assert.equal(applied.state, 'partial');
  const by = Object.fromEntries(applied.results.map(item => [item.slug, item]));
  assert.equal(by['crejt-alpha'].status, 'imported');
  assert.deepEqual([by.beta.status, by.beta.error], ['failed', 'import-source-changed']);
  assert.deepEqual(vault.read(scopeOf(folders[1].dir)), {});
});

test('bulk import is unavailable without an import folder and expires', async t => {
  const { vault, addApp, playImport, folders, service } = setup(t);
  let now = 1000;
  const unavailable = new PlayBulkImport({ playImport: new PlayImport({ directory: '' }), listFolders: () => [], packageOf: () => null });
  await assert.rejects(unavailable.preview({ owner: 'owner', session: 's', vault, scopeOf }), /import-not-configured/);
  addApp('crejt-alpha');
  const bulk = new PlayBulkImport({ playImport, listFolders: () => [folders[0].dir], packageOf: () => null, now: () => now });
  const preview = await bulk.preview({ owner: 'owner', session: 's', vault, scopeOf });
  now += 600001;
  await assert.rejects(bulk.apply(preview.bulkId, { owner: 'owner', session: 's', service, scopeOf }), /invalid-or-expired-import-preview/);
});

test('bulk routes need the owner session and CSRF and refuse widget, MCP and agent Browser requests', async t => {
  const { vault, importDir, addApp, folders } = setup(t);
  addApp('crejt-alpha');
  assert.equal(auth.setPassword('play-bulk-route-test').ok, true);
  const token = auth.createSession(), agent = auth.createSession({ agentSession: true });
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
  const service = new PlayService({ vault }), playImport = new PlayImport({ directory: importDir, runner: async () => cert });
  const bulkImport = new PlayBulkImport({ playImport, listFolders: () => [folders[0].dir], packageOf: () => 'com.example.alpha' });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Widget')) req.widgetAccess = {}; if (req.get('X-Mcp')) req.mcpIntegration = {}; next(); });
  registerPlayRoutes(app, { service, playImport, bulkImport, readSettings: () => ({}) });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/play`;
  const preview = await (await fetch(base + '/import/bulk-preview', { method: 'POST', headers, body: '{}' })).json();
  assert.equal(preview.ok, true); assert.equal(preview.items[0].folder, folders[0].dir);
  const applied = await (await fetch(base + '/import/bulk-apply', { method: 'POST', headers, body: JSON.stringify({ bulkId: preview.bulkId }) })).json();
  assert.equal(applied.state, 'imported');
  for (const route of ['/import/bulk-preview', '/import/bulk-apply']) {
    assert.equal((await fetch(base + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(base + route, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    assert.equal((await fetch(base + route, { method: 'POST', headers: { ...headers, cookie: `cr_session=${agent}` }, body: '{}' })).status, 403);
    assert.equal((await fetch(base + route, { method: 'POST', headers: { ...headers, [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() }, body: '{}' })).status, 403);
    for (const flag of ['X-Widget', 'X-Mcp']) assert.equal((await fetch(base + route, { method: 'POST', headers: { ...headers, [flag]: '1' }, body: '{}' })).status, 403);
  }
});
