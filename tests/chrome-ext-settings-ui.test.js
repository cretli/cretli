/**
 * Settings -> Browser -> Cretli Chrome extension panel. Behavioural tests drive the
 * panel model (state + REST actions) against a fake fetch; no DOM library is a
 * devDependency, so rendering is covered by source assertions for the template.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import {
  state, statusKey, permissionKey, updateKey, extensionUrls, refreshChromeExtSettings, pair, unpair, setKilled, setDiagnostics, addDomain, removeDomain,
  saveInstallDir,
} from '../app_front/features/settings/chromeExtModel.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const panel = read('app_front/features/settings/chromeExtSettings.js');
const tabs = read('app_front/app/appShell/settingsTabs.js');
const tools = read('app_front/app/appShell/browserStorageTools.js');
const html = read('public/index.html');

const B = '/api/browser/chrome-ext';
let calls;
let routes;
let repaints;
function reply(status, body) {
  return { ok: status < 400, status, json: async () => body };
}
function reset(handlers = {}) {
  calls = [];
  repaints = 0;
  routes = handlers;
  Object.assign(state, { status: null, pairing: null, audit: [], domainDraft: '', busy: false, message: '', messageTone: '', onChange: () => { repaints += 1; } });
  state.fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : undefined });
    return (routes[`${method} ${url}`] || (() => reply(200, { ok: true })))();
  };
}
const STATUS = { ok: true, paired: true, connected: true, killed: false, label: 'Chrome', allowedDomains: ['a.example.com'], pendingDomains: ['b.example.com'] };

test('refresh loads status and audit and picks the status text', async () => {
  reset({ [`GET ${B}/status`]: () => reply(200, STATUS), [`GET ${B}/audit?limit=50`]: () => reply(200, { ok: true, entries: [{ domain: 'a.example.com' }] }),
    [`GET ${B}/local-install`]: () => reply(200, { ok: true, installDir: 'C:\\Cretli\\cretli-chrome', configured: true, installedVersion: '0.2.6', publishedVersion: '0.2.6' }) });
  await refreshChromeExtSettings();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`GET ${B}/status`, `GET ${B}/audit?limit=50`, `GET ${B}/local-install`]);
  assert.equal(state.installDirDraft, 'C:\\Cretli\\cretli-chrome');
  assert.equal(state.status.allowedDomains[0], 'a.example.com');
  assert.equal(state.audit.length, 1);
  assert.equal(statusKey(state.status), 'settings.chromeExtStatusConnected');
  assert.equal(statusKey({ paired: true, killed: true }), 'settings.chromeExtStatusKilled');
  assert.equal(statusKey({ paired: false }), 'settings.chromeExtStatusUnpaired');
  assert.equal(state.busy, false);
  assert.ok(repaints >= 2);
});

test('pair POSTs /pairing and keeps the one-time code', async () => {
  reset({ [`POST ${B}/pairing`]: () => reply(200, { ok: true, code: 'ABCD2345', expiresAt: '2030-01-01T00:00:00Z' }) });
  await pair();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${B}/pairing`]);
  assert.equal(state.pairing.code, 'ABCD2345');
});

test('kill switch sends PUT /kill with the new value and adopts the server state', async () => {
  reset({ [`PUT ${B}/kill`]: () => reply(200, { ...STATUS, paired: false, connected: false, killed: true }) });
  await setKilled(true);
  assert.deepEqual(calls, [{ method: 'PUT', url: `${B}/kill`, body: { killed: true } }]);
  assert.equal(state.status.killed, true);
  assert.equal(state.status.paired, false, 'the real server revokes the install on kill');
  assert.equal(statusKey(state.status), 'settings.chromeExtStatusKilled');
});

test('unpair DELETEs /install and drops the pairing code', async () => {
  reset({ [`DELETE ${B}/install`]: () => reply(200, { ok: true, removed: true, paired: false, allowedDomains: [], pendingDomains: [] }) });
  state.pairing = { code: 'X' };
  await unpair();
  assert.equal(calls[0].method, 'DELETE');
  assert.equal(state.pairing, null);
  assert.equal(state.status.paired, false);
});

test('approve POSTs the host, remove DELETEs the encoded host', async () => {
  reset({ [`GET ${B}/status`]: () => reply(200, STATUS) });
  state.domainDraft = 'typed';
  await addDomain(' b.example.com ');
  assert.deepEqual(calls[0], { method: 'POST', url: `${B}/domains`, body: { domain: 'b.example.com' } });
  assert.equal(state.domainDraft, '');
  await removeDomain('a b.example.com:8443');
  assert.equal(calls.at(-2).method, 'DELETE');
  assert.equal(calls.at(-2).url, `${B}/domains?domain=${encodeURIComponent('a b.example.com:8443')}`);
  calls.length = 0;
  await addDomain('   ');
  assert.equal(calls.length, 0, 'empty input sends nothing');
});

test('403 human-required shows the dedicated message; other errors show the server text', async () => {
  reset({ [`POST ${B}/pairing`]: () => reply(403, { ok: false, error: 'An interactive login is required', code: 'human-required' }) });
  await pair();
  assert.equal(state.message, en.settings.chromeExtHumanRequired);
  assert.equal(state.messageTone, 'error');
  assert.equal(state.pairing, null);
  assert.equal(state.busy, false);
  routes[`POST ${B}/pairing`] = () => reply(400, { ok: false, error: 'Boom' });
  await pair();
  assert.equal(state.message, 'Boom');
});

test('extensionUrls computes local ws:// and remote wss:// URLs for HTTPS, HTTP and disabled loopback', () => {
  assert.deepEqual(
    extensionUrls({ loopbackWsPort: 3012 }, { protocol: 'https:', host: 'cretli.tailnet.ts.net:3011', port: '3011' }),
    { localUrl: 'ws://localhost:3012/ws-chrome-ext', remoteUrl: 'wss://cretli.tailnet.ts.net:3011/ws-chrome-ext' },
  );
  assert.deepEqual(
    extensionUrls({ loopbackWsPort: null }, { protocol: 'https:', host: '127.0.0.1:3011', port: '3011' }),
    { localUrl: null, remoteUrl: 'wss://127.0.0.1:3011/ws-chrome-ext' },
  );
  assert.deepEqual(
    extensionUrls({ loopbackWsPort: null }, { protocol: 'http:', host: '127.0.0.1:3011', port: '3011' }),
    { localUrl: 'ws://localhost:3011/ws-chrome-ext', remoteUrl: 'wss://127.0.0.1:3011/ws-chrome-ext' },
  );
});

test('template renders the controls, binds the kill switch and uses cr-* components', () => {
  for (const role of ['status', 'ws-urls', 'local-url', 'remote-url', 'pair', 'unpair', 'pairing', 'kill', 'domains', 'pending', 'add-domain', 'approve-domain', 'remove-domain', 'audit']) {
    assert.match(panel, new RegExp(`data-role="${role}"`), `${role} is rendered`);
  }
  assert.match(panel, /data-role="kill" \.checked=\$\{state\.status\?\.killed === true\}/);
  assert.match(panel, /setKilled\(event\.target\.checked\)/);
  assert.doesNotMatch(panel, /innerHTML|fetch\(/);
});

test('panel is mounted in the Browser tab; policy toggle and hints are wired separately', () => {
  assert.match(html, /class="chrome-ext-settings-root"/);
  assert.match(tabs, /tabId === 'interface-browser'[\s\S]{0,200}chromeExtSettings\.js/);
  assert.match(tools, /cretliChromeExt\.checked = result\?\.policy\?\.allowCretliChromeExtension === true/);
  assert.match(tools, /allowCretliChromeExtension: cretliChromeExt\.checked/);
  const claude = html.indexOf('id="browser-policy-claude-chrome"');
  const cretli = html.indexOf('id="browser-policy-cretli-chrome-ext"');
  const claudeHint = html.indexOf('settings.browserAllowClaudeChromeHint');
  const cretliHint = html.indexOf('settings.browserAllowCretliChromeExtensionHint');
  assert.ok(claude < claudeHint && claudeHint < cretli && cretli < cretliHint, 'each hint follows its own toggle');
  assert.equal(html.split('browserAllowClaudeChromeHint').length, 2);
});

test('settings keys used exist in en and pl; no Polish literals or hardcoded colours', () => {
  const model = read('app_front/features/settings/chromeExtModel.js');
  const keys = new Set([...(panel + model).matchAll(/'(settings\.[A-Za-z]+)'/g)].map((m) => m[1].slice('settings.'.length)));
  keys.add('browserAllowCretliChromeExtension');
  keys.add('browserAllowCretliChromeExtensionHint');
  for (const key of keys) {
    assert.equal(typeof en.settings[key], 'string', `en.settings.${key}`);
    assert.equal(typeof pl.settings[key], 'string', `pl.settings.${key}`);
  }
  assert.doesNotMatch(panel + model, /[ąćęłńóśźż]/i);
  assert.doesNotMatch(panel, /#[0-9a-f]{3,6}\b/i);
});

test('saving the install folder PUTs it and reports the sync', async () => {
  reset({ [`PUT ${B}/local-install`]: () => reply(200, { ok: true, installDir: 'C:\\X\\cretli-chrome', configured: true, sync: { ok: true, version: '0.2.6', copied: true } }) });
  state.installDirDraft = 'C:\\X\\cretli-chrome';
  await saveInstallDir();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`PUT ${B}/local-install`]);
  assert.equal(state.localInstall.configured, true);
  assert.equal(state.messageTone, '');
});


test('diagnostics toggle adopts server setting, refreshes audit and exposes translated UI', async () => {
  reset({ [`PUT ${B}/diagnostics`]: () => reply(200, { ...STATUS, diagnosticsEnabled: true }),
    [`GET ${B}/audit?limit=50`]: () => reply(200, { entries: [{ tool: 'diagnostics_setting' }] }) });
  await setDiagnostics(true);
  assert.deepEqual(calls[0], { method: 'PUT', url: `${B}/diagnostics`, body: { enabled: true } });
  assert.equal(state.status.diagnosticsEnabled, true);
  assert.equal(state.audit[0].tool, 'diagnostics_setting');
  assert.match(panel, /data-role="diagnostics"/);
  assert.match(panel, /chromeExtAuditTool/);
  for (const dict of [en, pl]) for (const key of ['chromeExtDiagnostics', 'chromeExtDiagnosticsHint', 'chromeExtAuditTool']) assert.ok(dict.settings[key]);
});


test('permission, stopped and update states are reported without guessing offline data', async () => {
  const extensionStatus = { webRequest: true, debugger: false, advancedEnabled: false, version: '0.2.16', update: { latestVersion: '0.2.17', available: true, localInstall: true, failed: false } };
  reset({ [`GET ${B}/status`]: () => reply(200, { ...STATUS, stopped: true, extensionStatus }) });
  await refreshChromeExtSettings();
  assert.equal(statusKey(state.status), 'settings.chromeExtStatusStopped');
  assert.equal(statusKey({ ...state.status, killed: true }), 'settings.chromeExtStatusKilled');
  assert.equal(permissionKey(state.status), 'settings.chromeExtPermissionGranted');
  assert.equal(updateKey(state.status), 'settings.chromeExtUpdateReload');
  assert.equal(permissionKey({ ...STATUS, extensionStatus: { webRequest: false } }), 'settings.chromeExtPermissionDenied');
  for (const status of [STATUS, { ...STATUS, connected: false, extensionStatus }]) {
    assert.equal(permissionKey(status), 'settings.chromeExtUnknown');
    assert.equal(updateKey(status), 'settings.chromeExtUpdateUnknown');
  }
  const updated = (update) => ({ ...STATUS, extensionStatus: { ...extensionStatus, update } });
  assert.equal(updateKey(updated({ latestVersion: '0.2.16', available: false })), 'settings.chromeExtUpdateCurrent');
  assert.equal(updateKey(updated({ latestVersion: '0.2.17', available: true })), 'settings.chromeExtUpdateAvailable');
  assert.equal(updateKey(updated({ latestVersion: '0.2.17', available: true, failed: true })), 'settings.chromeExtUpdateFailed');
  assert.match(panel, /data-role="web-request"[\s\S]*permissionKey\(state.status\)/);
  assert.match(panel, /data-role="update-state"[\s\S]*extensionStatus\?\.version[\s\S]*extensionStatus\?\.update\?\.latestVersion/);
  for (const dict of [en, pl]) for (const key of ['chromeExtWebRequest', 'chromeExtPermissionGranted', 'chromeExtPermissionDenied', 'chromeExtUnknown', 'chromeExtStatusStopped', 'chromeExtUpdateVersions', 'chromeExtUpdateUnknown', 'chromeExtUpdateFailed', 'chromeExtUpdateCurrent', 'chromeExtUpdateReload', 'chromeExtUpdateAvailable']) assert.ok(dict.settings[key], key);
});

test('authenticated status report is allowlisted, connection scoped and cannot resume a stopped agent', async () => {
  const { createFixture, OWNER } = await import('./helpers/chrome-ext-fixture.js');
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    const flush = async () => { client.json({ type: 'ping' }); await client.next('pong'); };
    assert.equal(fx.bridge.status(OWNER).extensionStatus, null);
    client.json({ type: 'agent.state', stopped: true });
    client.json({ type: 'extension.status', stopped: false, webRequest: true, version: '0.2.16', update: { latestVersion: '0.2.17', available: true, localInstall: false, error: 'private error', downloadUrl: 'private URL' } });
    await flush();
    assert.deepEqual(fx.bridge.status(OWNER).extensionStatus, { webRequest: true, debugger: false, advancedEnabled: false, version: '0.2.16', update: { latestVersion: '0.2.17', available: true, localInstall: false, failed: true } });
    assert.equal(fx.bridge.status(OWNER).stopped, true);
    client.json({ type: 'extension.status', webRequest: 'yes', version: 'private', update: { latestVersion: 'bad' } });
    await flush();
    assert.equal(fx.bridge.status(OWNER).extensionStatus.webRequest, null);
    assert.equal(fx.bridge.status(OWNER).extensionStatus.version, null);
    const replacement = await fx.pairedClient();
    await client.closed;
    assert.equal(fx.bridge.status(OWNER).extensionStatus, null, 'a new connection cannot inherit a prior report');
    replacement.ws.close();
    await replacement.closed;
    assert.equal(fx.bridge.status(OWNER).extensionStatus, null);
  } finally { await fx.close(); }
});
