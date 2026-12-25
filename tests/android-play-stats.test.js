import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import express from 'express';
import * as auth from '../lib/auth.js';
import { BROWSER_AGENT_PAGE_HEADER, getBrowserAgentPageToken } from '../lib/local-login.js';
import { PlayService } from '../lib/android/play/service.js';
import { createPlayRequests } from '../lib/android/play/requests.js';
import { registerPlayRoutes, getAndroidAppLabel } from '../lib/android/play/routes.js';
import { chartGeometry, niceMax, periodView } from '../app_front/features/devices/playStatsModel.js';
import { PlayVault } from '../lib/android/play/vault.js';
import { PlayOAuth, installationScope } from '../lib/android/play/oauth.js';
import { PlayStats, REPORTS_SCOPE, reportsScope, parseReportsBucket, parseCsv, decodeReport, summarizeOverview, summarizeBreakdown } from '../lib/android/play/stats.js';

const OWNER = 'owner', BUCKET = 'pubsite_prod_rev_0123456789';
const utf16 = (text) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
const OVERVIEW = 'Date,Package Name,Daily Device Installs,Daily Device Uninstalls,Daily Device Upgrades,Active Device Installs\n';
const reply = (value, status = 200) => new Response(value instanceof Buffer ? value : JSON.stringify(value), { status });

function fixture(t, { files = {}, storageError = null, folders = [], packages = {}, labels = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-stats-')); fs.chmodSync(root, 0o700);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'vault'), keyFile = path.join(root, 'master');
  fs.mkdirSync(directory, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const vault = new PlayVault({ directory, keyFile }), calls = [];
  vault.write(installationScope(OWNER), { oauth: { clientId: 'c.apps.googleusercontent.com', clientSecret: 's', redirectUri: 'https://cretli.example/api/devices/android/play/callback', generation: 'g1' }, tokens: { access_token: 'release-token', refresh_token: 'release-refresh', expires: Date.now() + 3600000, generation: 'g1', connectionId: 'r' } });
  const grant = { scope: REPORTS_SCOPE };
  const fetcher = async (raw, options = {}) => {
    const url = new URL(raw); calls.push({ url, options });
    if (url.hostname === 'oauth2.googleapis.com') return reply({ access_token: 'reports-token', refresh_token: 'reports-refresh', expires_in: 3600, scope: grant.scope });
    if (storageError) return reply(storageError.body, storageError.status);
    if (url.searchParams.get('alt') === 'media') return reply(files[decodeURIComponent(url.pathname.split('/o/')[1])]);
    const names = Object.keys(files).filter((name) => name.startsWith(url.searchParams.get('prefix'))), page = Number(url.searchParams.get('pageToken') || 0);
    return reply({ items: names.slice(page, page + 2).map((name) => ({ name, generation: '1', size: String(files[name].length) })), ...(page + 2 < names.length ? { nextPageToken: String(page + 2) } : {}) });
  };
  const stats = new PlayStats({ vault, fetcher, listFolders: () => folders, packageOf: (folder) => packages[folder] || null, labelOf: (folder) => labels[folder] || null });
  const connect = async () => {
    const url = new URL(stats.connect(OWNER, 'session').authorizationUrl);
    assert.equal(url.searchParams.get('scope'), REPORTS_SCOPE);
    await stats.finish(url.searchParams.get('state'), 'code', 'session', OWNER);
  };
  return { vault, stats, calls, grant, connect, storage: () => calls.filter(({ url }) => url.hostname === 'storage.googleapis.com') };
}
const file = (pkg, month, dimension) => `stats/installs/installs_${pkg}_${month}_${dimension}.csv`;

test('the bucket is read from the copied address or a bare name, nothing else', () => {
  assert.equal(parseReportsBucket(` gs://${BUCKET}/stats/installs/ `), BUCKET);
  assert.equal(parseReportsBucket('pubsite_prod_5889897652380280304'), 'pubsite_prod_5889897652380280304');
  for (const bad of ['', null, 'gs://other-bucket/', `https://evil.example/${BUCKET}`, `${BUCKET}/../x?y`, `${BUCKET}@evil`]) assert.throws(() => parseReportsBucket(bad), /invalid-reports-bucket/);
});

test('reports are decoded from UTF-16 or UTF-8 and quoted cells stay whole', () => {
  const text = 'Date,Device\r\n2026-12-01,"Galaxy, ""S25"""\r\n';
  for (const bytes of [utf16(text), Buffer.from(text), Buffer.from('\uFEFF' + text)]) assert.deepEqual(parseCsv(decodeReport(bytes)), [{ Date: '2026-12-01', Device: 'Galaxy, "S25"' }]);
  assert.deepEqual(parseCsv(''), []);
});

test('the overview lists 90 calendar days at most, fills missing days and keeps unknown apart from zero', () => {
  const row = (date, installs, active) => ({ Date: date, 'Daily Device Installs': installs, 'Active Device Installs': active });
  const value = summarizeOverview([row('2026-12-10', '2', '7'), row('2026-12-07', '0', '5'), row('2026-12-11', '', '')]);
  assert.deepEqual([value.date, value.active], ['2026-12-11', 7]);
  assert.deepEqual(value.days.map((day) => [day.date, day.installs, day.active]), [['2026-12-07', 0, 5], ['2026-12-08', null, null], ['2026-12-09', null, null], ['2026-12-10', 2, 7], ['2026-12-11', null, null]]);
  const long = summarizeOverview([row('2026-01-01', '1', '1'), row('2026-12-11', '1', '1')]).days;
  assert.deepEqual([long.length, long[0].date], [90, '2026-09-13']);
  assert.equal(summarizeOverview([]), null);
});

test('a period sums daily counts, takes the newest level and compares only with a fully covered period', () => {
  const days = Array.from({ length: 20 }, (_, i) => ({ date: String(i), active: i, installs: 1, upgrades: null, uninstalls: i < 13 ? 2 : 0 }));
  const view = periodView(days, 7);
  assert.equal(view.days.length, 7);
  assert.deepEqual(view.totals, { active: { value: 19, change: 7 }, installs: { value: 7, change: 0 }, upgrades: { value: null, change: null }, uninstalls: { value: 0, change: -14 } });
  assert.equal(periodView(days.slice(-13), 7).totals.installs.change, null, 'one day short');
});

test('the chart starts at zero, rounds its scale and breaks the line at unknown days', () => {
  assert.deepEqual([0, 1, 3, 10, 11, 480].map(niceMax), [1, 1, 5, 10, 20, 500]);
  const { max, points, path } = chartGeometry([0, 4, null, 5], { width: 400, height: 100 });
  assert.deepEqual([max, points.map((point) => point.y)], [5, [100, 20, null, 0]]);
  assert.equal(path, 'M50.00 100.00L150.00 20.00M350.00 0.00');
  assert.equal(chartGeometry([null], { width: 1, height: 1 }).path, '');
});

test('a breakdown uses the newest day only and folds the tail', () => {
  const rows = [{ Date: '2026-12-01', Country: 'DE', 'Active Device Installs': '99' }, ...Array.from({ length: 10 }, (_, i) => ({ Date: '2026-12-02', Country: 'C' + i, 'Active Device Installs': String(i) }))];
  const value = summarizeBreakdown(rows, 'Country');
  assert.deepEqual([value.items.length, value.items[0], value.rest], [8, { key: 'C9', active: 9 }, 1]);
});

test('statistics need their own grant and never use or change the release connection', async (t) => {
  const f = fixture(t), release = JSON.stringify(f.vault.read(installationScope(OWNER)));
  assert.deepEqual(f.stats.status(OWNER), { clientConfigured: true, connected: false, reconnect: false, bucket: null });
  f.stats.setBucket(OWNER, BUCKET);
  await assert.rejects(f.stats.apps(OWNER), /reports-not-connected/);
  assert.equal(f.storage().length, 0);
  await f.connect();
  assert.equal(f.stats.status(OWNER).connected, true);
  assert.equal(f.stats.status(OWNER).bucket, BUCKET);
  await f.stats.apps(OWNER);
  assert.ok(f.storage().every(({ options }) => options.headers.Authorization === 'Bearer reports-token'));
  await f.stats.disconnect(OWNER);
  assert.equal(f.stats.status(OWNER).connected, false);
  assert.equal(f.calls.some(({ url }) => url.pathname === '/revoke'), false);
  assert.equal(JSON.stringify(f.vault.read(installationScope(OWNER))), release);
  // A grant without the reports permission is refused, and the release client keeps asking for its own one.
  f.grant.scope = 'https://www.googleapis.com/auth/androidpublisher';
  await assert.rejects(f.connect(), /google-oauth-invalid-response/);
  assert.match(new PlayOAuth(f.vault).start(installationScope(OWNER), 's'), /androidpublisher/);
});

test('apps are named by their launcher label; a dropped package keeps the folder name; a sent release waits for a report', async (t) => {
  const folders = ['/work/AutoKoszt', '/work/ShoppingList', '/work/CrejtBluetooth', '/work/CrejtWake'];
  const files = {
    [file('pl.autokoszt.app', '202612', 'overview')]: utf16(OVERVIEW + '2026-12-01,pl.autokoszt.app,0,0,0,4\n'),
    [file('pl.shoppinglist.app', '202612', 'overview')]: utf16(OVERVIEW + '2026-12-01,pl.shoppinglist.app,1,0,0,11\n'),
    [file('pl.unknown.app', '202612', 'overview')]: utf16(OVERVIEW + '2026-12-01,pl.unknown.app,0,0,0,1\n'),
  };
  const packages = { '/work/AutoKoszt': 'com.crejt.garage', '/work/ShoppingList': 'pl.shoppinglist.app', '/work/CrejtBluetooth': 'pl.crejt.bluetooth', '/work/CrejtWake': 'pl.crejt.wake' };
  const labels = { '/work/AutoKoszt': 'Crejt Garage', '/work/ShoppingList': 'Crejt Shopping List', '/work/CrejtBluetooth': 'Crejt Bluetooth' };
  const f = fixture(t, { files, folders, packages, labels });
  f.vault.write(OWNER + '\n/work/CrejtBluetooth', { history: [{ packageName: 'pl.crejt.bluetooth', versionCode: 19, versionName: '1.0' }] });
  f.stats.setBucket(OWNER, BUCKET); await f.connect();
  const { apps } = await f.stats.apps(OWNER);
  assert.deepEqual(apps.map((app) => [app.packageName, app.name, app.published]), [
    ['pl.shoppinglist.app', 'Crejt Shopping List', undefined], ['pl.autokoszt.app', 'AutoKoszt', undefined], ['pl.unknown.app', 'pl.unknown.app', undefined],
    ['pl.crejt.bluetooth', 'Crejt Bluetooth', true], ['com.crejt.garage', 'Crejt Garage', false], ['pl.crejt.wake', 'CrejtWake', false]]);
});

test('the launcher label comes from app_name or the default appLabel placeholder', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-label-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = (name, files) => { const dir = path.join(root, name); for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); } return dir; };
  assert.equal(getAndroidAppLabel(project('a', { 'app/src/main/res/values/strings.xml': `<resources><string name="app_name">Tom\\'s &amp; List</string></resources>` })), "Tom's & List");
  assert.equal(getAndroidAppLabel(project('b', { 'app/build.gradle.kts': 'defaultConfig {\n manifestPlaceholders["appLabel"] = "Crejt Bluetooth"\n}\nbuildTypes { debug { manifestPlaceholders["appLabel"] = "Crejt Bluetooth Test" } }' })), 'Crejt Bluetooth');
  assert.equal(getAndroidAppLabel(project('c', { 'app/src/main/res/values/strings.xml': '<resources><string name="app_name">@string/other</string></resources>' })), null);
  assert.equal(getAndroidAppLabel(project('d', { 'app/src/main/res/values/strings.xml': '<resources><string name="app_name" translatable="false">Big</string>' + '<string name="x">y</string>'.repeat(5000) + '</resources>' })), 'Big', 'a large strings file is read from its head');
  assert.equal(getAndroidAppLabel(path.join(root, 'missing')), null);
});

test('apps come from all report pages; a project without reports is listed without data', async (t) => {
  const folders = ['/work/CrejtA', '/work/CrejtB'];
  const files = {
    [file('pl.a', '202611', 'overview')]: utf16(OVERVIEW + '2026-11-30,pl.a,1,0,0,3\n'),
    [file('pl.a', '202612', 'overview')]: utf16(OVERVIEW + '2026-12-01,pl.a,2,1,4,5\n'),
    [file('pl.a', '202612', 'app_version')]: utf16('Date,Package Name,App Version Code,Active Device Installs\n2026-12-01,pl.a,14,4\n2026-12-01,pl.a,6,1\n'),
    [file('pl.a_b', '202612', 'overview')]: utf16(OVERVIEW + '2026-12-01,pl.a_b,9,0,0,9\n'),
  };
  const f = fixture(t, { files, folders, packages: { '/work/CrejtA': 'pl.a', '/work/CrejtB': 'pl.b' } });
  f.vault.write(OWNER + '\n/work/CrejtA', { release: { packageName: 'pl.a', versionCode: 14, versionName: '0.5.0' } });
  f.stats.setBucket(OWNER, BUCKET); await f.connect();
  const { apps } = await f.stats.apps(OWNER);
  assert.deepEqual(apps.map((app) => [app.name, app.overview?.active ?? null, app.published]), [['pl.a_b', 9, undefined], ['CrejtA', 5, undefined], ['CrejtB', null, false]]);
  const before = f.storage().filter(({ url }) => url.searchParams.get('alt')).length;
  const detail = await f.stats.app(OWNER, 'pl.a');
  assert.deepEqual(detail.overview.days.map((day) => [day.date, day.installs, day.upgrades]), [['2026-11-30', 1, 0], ['2026-12-01', 2, 4]]);
  assert.deepEqual(detail.versions.items, [{ key: '14', active: 4, name: '0.5.0' }, { key: '6', active: 1 }]);
  assert.equal(detail.countries, null);
  assert.equal(f.storage().filter(({ url }) => url.searchParams.get('alt')).length, before + 1, 'only the version file is new');
  assert.equal((await f.stats.app(OWNER, 'pl.b')).overview, null);
  await assert.rejects(f.stats.app(OWNER, '../x'), /invalid-production-package/);
});

test('Google errors become stable codes without Google text', async (t) => {
  for (const [status, reason, code] of [[403, 'accessNotConfigured', 'reports-api-disabled'], [403, 'forbidden', 'reports-access-denied'], [404, 'notFound', 'reports-bucket-not-found'], [500, 'backendError', 'reports-unavailable']]) {
    const f = fixture(t, { storageError: { status, body: { error: { message: 'secret text', errors: [{ reason }] } } } });
    f.stats.setBucket(OWNER, BUCKET); await f.connect();
    await assert.rejects(f.stats.apps(OWNER), (error) => error.code === code && !error.message.includes('secret'));
  }
});

test('a changed OAuth client asks to connect again', async (t) => {
  const f = fixture(t); f.stats.setBucket(OWNER, BUCKET); await f.connect();
  const bag = f.vault.read(installationScope(OWNER)); bag.oauth.generation = 'g2'; f.vault.write(installationScope(OWNER), bag);
  assert.deepEqual([f.stats.status(OWNER).connected, f.stats.status(OWNER).reconnect], [false, true]);
  await assert.rejects(f.stats.apps(OWNER), /oauth-config-changed/);
  assert.ok(f.vault.read(reportsScope(OWNER)).bucket);
});

test('routes: owner session with CSRF only, setup never from the agent Browser, one callback for both connections', async (t) => {
  const f = fixture(t);
  const service = new PlayService({ vault: f.vault, fetcher: async () => reply({}, 500) });
  const requests = createPlayRequests({ service, ownerIdentity: () => OWNER, notify: () => {} });
  t.after(() => requests.close());
  assert.equal(auth.setPassword('play-stats-test').ok, true);
  const token = auth.createSession(), owner = auth.getInstallationOwnerIdentity();
  assert.ok(owner, 'the installation has an owner');
  f.vault.write(installationScope(owner), f.vault.read(installationScope(OWNER)));
  const app = express();
  app.use((req, _res, next) => { if (req.headers['x-mcp']) /** @type {any} */ (req).mcpIntegration = true; next(); });
  registerPlayRoutes(app, { service, requests, readSettings: () => ({ workspaces: [] }), playStats: f.stats });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); t.after(() => new Promise((resolve) => server.close(resolve)));
  const root = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/api/devices/android/play/`;
  const headersOf = (session) => ({ cookie: `cr_session=${session}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session), 'content-type': 'application/json' });
  const headers = headersOf(token);
  const call = (route, body, extra = headers) => fetch(root + route, { method: body ? 'POST' : 'GET', headers: extra, ...(body ? { body: JSON.stringify(body) } : {}) });

  assert.equal((await call('stats/status', undefined, {})).ok, false);
  assert.equal((await call('stats/bucket', { bucket: BUCKET }, { cookie: headers.cookie, 'content-type': 'application/json' })).status, 403, 'no CSRF');
  assert.equal((await call('stats/bucket', { bucket: BUCKET }, { ...headers, 'x-mcp': '1' })).status, 403);
  for (const [route, body] of [['stats/bucket', { bucket: BUCKET }], ['stats/connect', {}], ['stats/complete', { callbackUrl: 'https://x/?state=a&code=b' }], ['stats/disconnect', {}]]) {
    const agent = { ...headersOf(auth.createSession()), [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
    assert.equal((await call(route, body, agent)).status, 403, route);
  }
  assert.equal((await (await call('stats/status')).json()).bucket, null, 'the refused calls changed nothing');
  assert.equal((await call('stats/bucket', { bucket: BUCKET })).status, 200);

  // A release state pasted into the statistics step is refused and stays usable for its own connection.
  const releaseState = new URL(service.oauth.start(installationScope(owner), token)).searchParams.get('state');
  const refused = await call('stats/complete', { callbackUrl: `https://cretli.example/cb?state=${releaseState}&code=c` });
  assert.equal((await refused.json()).error, 'invalid-or-expired-oauth-state');
  assert.equal(service.oauth.pending.has(releaseState), true);

  const { authorizationUrl } = await (await call('stats/connect', {})).json();
  const state = new URL(authorizationUrl).searchParams.get('state');
  const done = await (await call(`callback?state=${state}&code=c`)).json();
  assert.match(done.message, /statistics connected/);
  assert.equal((await (await call('stats/status')).json()).connected, true);
  assert.deepEqual((await (await call('stats/apps')).json()).apps, []);
});
