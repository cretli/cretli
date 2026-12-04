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
  state, statusKey, refreshChromeExtSettings, pair, unpair, setKilled, addDomain, removeDomain,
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
  reset({ [`GET ${B}/status`]: () => reply(200, STATUS), [`GET ${B}/audit?limit=50`]: () => reply(200, { ok: true, entries: [{ domain: 'a.example.com' }] }) });
  await refreshChromeExtSettings();
  assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`GET ${B}/status`, `GET ${B}/audit?limit=50`]);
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

test('template renders the controls, binds the kill switch and uses cr-* components', () => {
  for (const role of ['status', 'pair', 'unpair', 'pairing', 'kill', 'domains', 'pending', 'add-domain', 'approve-domain', 'remove-domain', 'audit']) {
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
