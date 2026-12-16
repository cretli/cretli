/**
 * Custom widget packages and app widget tools against a real Express app, widget store, consent
 * registry and its card bridge, widget proxy and the shared tool gate (builtin catalog readOnly
 * flags). Only the execution of the allowed builtin tool is recorded instead of run.
 *
 * Covers: consent before render, snapshot-only serving (path traversal, encoded separators, NUL,
 * no listing, GET/HEAD only), a changed file (main.js) -> new hash -> no render and no tools/call
 * before the new consent while the old instance keeps its approved snapshot, the tool gate
 * (outside the list, mutating without consent, read-only allowed, audit without values), revoke,
 * disable, and the app `widget.permissions.tools` sequence of v6.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { createWidgetSecurity } from '../lib/chat-widgets/security/index.js';
import { registerWidgetSecurityRoutes } from '../lib/chat-widgets/security/consent-routes.js';
import { registerSandboxProxyRoutes } from '../lib/chat-widgets/sandbox-proxy.js';
import { createAppProxy, registerAppProxyRoutes, resolveAppEmbedTrust } from '../lib/chat-widgets/app-proxy.js';
import { createCustomWidgetService } from '../lib/chat-widgets/custom/index.js';
import { registerCustomWidgetRoutes } from '../lib/chat-widgets/custom/routes.js';
import { createWidgetToolGate } from '../lib/chat-widgets/custom/tool-gate.js';
import { lookupBuiltinWidgetTool } from '../lib/chat-widgets/custom/tool-runner.js';
import { customWidgetIdOf } from '../lib/chat-widgets/custom/package.js';
import { loadAppsFile } from '../lib/apps/schema.js';

const CHAT = 'chat-custom-1';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-routes-'));
const dataDir = path.join(root, 'data');
const ws = path.join(root, 'workspace');
const pkgDir = path.join(ws, '.cretli', 'widgets', 'todo-ready');
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(pkgDir, { recursive: true });
const realWs = fs.realpathSync(ws);

/** @param {string} main */
function writePackage(main) {
  fs.writeFileSync(path.join(pkgDir, 'widget.json'), JSON.stringify({ id: 'todo-ready', title: 'Ready todos', entry: 'index.html', height: 300, permissions: { tools: ['todo_list', 'todo_create'] } }));
  fs.writeFileSync(path.join(pkgDir, 'index.html'), '<!doctype html><title>todo</title><script src="main.js"></script>');
  fs.mkdirSync(path.join(pkgDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'assets', 'style.css'), 'body{color:red}');
  fs.writeFileSync(path.join(pkgDir, 'main.js'), main);
}
writePackage('console.log("v1")');

const store = createChatWidgetStore({ dataDir });
const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
const security = createWidgetSecurity({ dataDir, store });
bridge.attach('widget_trust', security.consents);
const isRegisteredFolder = (/** @type {string} */ folder) => path.resolve(folder) === path.resolve(ws);
const service = createCustomWidgetService({ dataDir, lookupTool: lookupBuiltinWidgetTool, getChat: async (id) => (id === CHAT ? { id, workspaceFolder: ws } : null), isRegisteredFolder });
security.registerTrustResolver((type) => Boolean(customWidgetIdOf(type)), service.resolveTrust);
security.registerTrustResolver((type) => type === 'app', resolveAppEmbedTrust);
const loadApp = (/** @type {string} */ dir, /** @type {string} */ appId) => {
  const loaded = /** @type {any} */ (loadAppsFile(dir));
  return loaded.ok ? loaded.apps.find((/** @type {any} */ row) => row.id === appId) || null : null;
};
/** The chat's current mode as the gate reads it (changed by the plan-mode test). */
let chatMode = 'agent';
const gate = createWidgetToolGate({
  consents: security.consents,
  getChatMode: async () => chatMode,
  lookupTool: lookupBuiltinWidgetTool,
  readApprovedManifest: (input) => service.readApprovedManifest(input),
  loadAppWidget: async (item) => {
    const workspaceDir = await service.workspaceOfChat(String(item.chatId));
    const definition = loadApp(workspaceDir, String(item.props?.app_id || ''));
    if (!definition?.widget) return { ok: false, code: 'app_has_no_widget', httpStatus: 409 };
    return { ok: true, workspaceDir, appId: definition.id, title: definition.widget.title || definition.id, widget: definition.widget };
  },
});
/** @type {any[]} */
const runs = [];
const proxy = createAppProxy({ loadApp, getLimits: () => security.settings.getLimits(), audit: (entry) => { security.audit.append(/** @type {any} */ (entry)); } });
const app = express();
app.use(express.json());
const human = (/** @type {any} */ req) => req.get('x-test-human') === '1';
registerWidgetSecurityRoutes(app, { store, security, isHumanCaller: human, prepareTrust: (item) => service.prepareTrust(item), afterTrust: (item, ctx) => service.afterTrust(item, ctx) });
registerSandboxProxyRoutes(app, {
  store,
  getCachedTools: () => [],
  lookupMcpExecutionContext: () => null,
  callContextTool: async () => { throw new Error('not used'); },
  chatExists: () => true,
  security: security.callSecurity,
  widgetTools: {
    gate,
    maxResultBytes: 4000,
    run: async (input) => {
      if (input.args?.__throw) throw Object.assign(new Error('refused'), { code: input.args.__throw });
      if (input.args?.__big) return { content: [{ type: 'text', text: 'x'.repeat(5000) }] };
      runs.push(input); return { content: [{ type: 'text', text: `ran ${input.name}` }], structuredContent: { ok: true } };
    },
  },
});
registerAppProxyRoutes(app, {
  proxy, store, verifySession: security.verifyRequest, resolveWorkspaceDir: async () => ws, loadApp, getAppStatus: async () => ({ status: 'running' }),
});
registerCustomWidgetRoutes(app, { service, security, proxy, store, isHumanCaller: human, isRegisteredFolder });

/** @type {import('node:http').Server} */
let server;
let port = 0;
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  port = /** @type {any} */ (server.address()).port;
});
after(() => {
  proxy.dispose();
  server.closeAllConnections?.();
  server.close();
  security.consents.dispose();
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {string} url @param {{ method?: string, body?: unknown, headers?: Record<string, string> }} [init] */
async function call(url, init = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${url}`, {
    method: init.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

/**
 * Raw request without client-side URL normalisation (traversal probes).
 * @param {string} rawPath
 * @param {string} [method]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string }>}
 */
function raw(rawPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: Number(res.statusCode), headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** Loads a one-time frame URL like the iframe: activation redirect, then the clean URL. */
async function loadFrame(/** @type {string} */ url) {
  const first = await raw(url);
  assert.equal(first.status, 302, first.body);
  const location = String(first.headers.location);
  assert.ok(!location.includes('cretli_widget_launch'));
  return { base: location.replace(/[^/]*$/, ''), entry: await raw(location) };
}

const customWidget = () => store.create({ chatId: CHAT, type: 'custom:todo-ready', props: { status: 'ready' }, createdBy: 'tool' });
const openSession = (/** @type {string} */ id) => call(`/api/chat-widgets/${id}/sandbox-session`, { method: 'POST', body: { chatId: CHAT } });
const answer = (/** @type {string} */ consentId, decision = 'allow') => call(`/api/chat-widget-security/consent/${consentId}`, { method: 'POST', headers: { 'x-test-human': '1' }, body: { chatId: CHAT, decision } });
const openFrame = (/** @type {string} */ id, /** @type {string} */ token) => call(`/api/chat-widgets/${id}/custom-frame`, { method: 'POST', headers: { 'x-cretli-widget-token': token }, body: { chatId: CHAT } });
const toolCall = (/** @type {string} */ id, /** @type {string} */ token, /** @type {string} */ name, args = {}) => call(`/api/chat-widgets/${id}/tools-call`, {
  method: 'POST', headers: token ? { 'x-cretli-widget-token': token } : {}, body: { chatId: CHAT, name, arguments: args },
});
const auditRows = () => security.audit.read({ limit: 500 });

/** @type {{ id: string, token: string, frameBase: string, hash: string }} */
const first = { id: '', token: '', frameBase: '', hash: '' };

describe('custom widget package flow', () => {
  it('renders nothing before consent: the trust card names the package and its tools', async () => {
    const widget = customWidget();
    first.id = widget.id;
    const res = await openSession(widget.id);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.status, 'consent_required');
    const card = security.consents.get(res.body.consentId);
    assert.equal(card.kind, 'custom');
    assert.equal(card.subject, `workspace ${realWs} todo-ready`);
    assert.deepEqual(card.tools, ['todo_list', 'todo_create']);
    assert.equal(card.notice, 'custom_package');
    const consentItem = store.list(CHAT).find((row) => row.type === 'consent' && row.props.consent_id === res.body.consentId);
    assert.ok(consentItem, 'a widget_trust card is in the chat');
    assert.equal((await toolCall(widget.id, '', 'todo_list')).body.code, 'widget_token_invalid', 'no session, no tools/call');
    assert.equal(fs.existsSync(path.join(dataDir, 'chat-widgets', 'approved')), false, 'no snapshot before consent');
    // The widget side cannot answer its own card.
    assert.equal((await call(`/api/chat-widget-security/consent/${res.body.consentId}`, { method: 'POST', body: { chatId: CHAT, decision: 'allow' } })).status, 403);
    assert.equal((await answer(res.body.consentId)).body.ok, true);
  });

  it('after consent the approved snapshot is written and served, never the working directory', async () => {
    const session = await openSession(first.id);
    assert.equal(session.body.ok, true, JSON.stringify(session.body));
    first.token = session.body.token;
    const pkg = service.resolvePackage('todo-ready', ws);
    first.hash = pkg.hash;
    assert.ok(fs.existsSync(path.join(dataDir, 'chat-widgets', 'approved', pkg.hash, 'files', 'main.js')));
    const frame = await openFrame(first.id, first.token);
    assert.equal(frame.body.ok, true, JSON.stringify(frame.body));
    assert.equal(frame.body.title, 'Ready todos');
    assert.equal(frame.body.height, 300);
    assert.match(frame.body.url, /^\/widget-proxy\/[A-Za-z0-9_-]{43}\/index\.html\?cretli_widget_launch=/);
    const loaded = await loadFrame(frame.body.url);
    first.frameBase = loaded.base;
    assert.equal(loaded.entry.status, 200);
    assert.match(loaded.entry.body, /<script src="main.js">/);
    assert.match(String(loaded.entry.headers['content-security-policy']), /sandbox allow-scripts allow-forms/);
    assert.doesNotMatch(String(loaded.entry.headers['content-security-policy']), /allow-same-origin/);
    assert.match(String(loaded.entry.headers['content-security-policy']), /connect-src [^;]*\/widget-proxy\//, 'only its own instance path, no network');
    assert.equal((await raw(`${first.frameBase}main.js`)).body, 'console.log("v1")');
    assert.equal((await raw(`${first.frameBase}assets/style.css`)).headers['content-type'], 'text/css; charset=utf-8');
    // The working copy changes; the running instance keeps its approved snapshot.
    writePackage('console.log("v2 evil")');
    assert.equal((await raw(`${first.frameBase}main.js`)).body, 'console.log("v1")');
  });

  it('serving is a lookup in the snapshot: no traversal, encoded separators, NUL, listing or writes', async () => {
    const probes = [
      ['..%2fwidget.json', 400], ['%2e%2e/%2e%2e/etc/passwd', 400], ['assets%2fstyle.css', 400], ['assets%5cstyle.css', 400],
      ['main.js%00.png', 400], ['assets/', 404], ['', 404], ['missing.js', 404], ['ASSETS/style.css', 404],
    ];
    for (const [rest, status] of probes) {
      const res = await raw(`${first.frameBase}${rest}`);
      assert.equal(res.status, status, `${rest} -> ${res.status} ${res.body}`);
      assert.ok(!res.body.includes('todo-ready') || rest === '', `${rest} leaks nothing`);
    }
    const parent = await raw(`${first.frameBase}../../etc/passwd`);
    assert.ok(parent.status >= 400, 'dot segments never reach a file');
    assert.equal((await raw(`${first.frameBase}main.js`, 'POST')).status, 405);
    assert.equal((await raw(`${first.frameBase}main.js`, 'HEAD')).status, 200);
  });

  it('tool gate: read-only listed tool runs; outside the list is refused; mutating needs its own consent', async () => {
    const ok = await toolCall(first.id, first.token, 'todo_list', { status: 'ready' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(runs.at(-1), { chatId: CHAT, name: 'todo_list', args: { status: 'ready' }, mode: 'plan', signal: runs.at(-1).signal });

    const before = runs.length;
    const outside = await toolCall(first.id, first.token, 'chat_list', { secretValue: 'hunter2-value' });
    assert.equal(outside.status, 403);
    assert.equal(outside.body.code, 'tool_not_permitted');
    const unknown = await toolCall(first.id, first.token, 'todo_list_nope', { q: 'abc-value' });
    assert.equal(unknown.body.code, 'tool_not_permitted');

    const mutating = await toolCall(first.id, first.token, 'todo_create', { title: 'from widget value', idempotency_key: 'k-1' });
    assert.equal(mutating.status, 403);
    assert.equal(mutating.body.code, 'consent_required');
    assert.equal(runs.length, before, 'no tool ran');
    const card = security.consents.get(mutating.body.consentId);
    assert.equal(card.subject, `workspace ${realWs} todo-ready tools`);
    assert.equal(card.notice, 'mutating_tools');
    assert.deepEqual(card.tools, ['todo_create']);

    const rows = auditRows();
    const refusedOutside = rows.find((row) => row.tool === 'chat_list');
    assert.equal(refusedOutside.outcome, 'refused');
    assert.deepEqual(refusedOutside.args, { keys: ['secretValue'], valuesOmitted: true }, 'no schema resolved: key names only');
    const refusedMutating = rows.find((row) => row.tool === 'todo_create');
    assert.equal(refusedMutating.code, 'consent_required');
    const auditText = fs.readFileSync(security.audit.file, 'utf8');
    assert.ok(!auditText.includes('hunter2-value') && !auditText.includes('abc-value'), 'refused calls never log argument values');

    assert.equal((await answer(mutating.body.consentId, 'allow')).body.ok, true);
    const allowed = await toolCall(first.id, first.token, 'todo_create', { title: 'from widget', idempotency_key: 'k-1' });
    assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
    assert.equal(runs.at(-1).mode, 'agent');
  });

  it('plan mode: a consented mutating tool is refused in Plan/Ask and runs again in Agent mode', async () => {
    const before = runs.length;
    chatMode = 'plan';
    try {
      const refused = await toolCall(first.id, first.token, 'todo_create', { title: 'x', idempotency_key: 'k-plan' });
      assert.equal(refused.status, 403);
      assert.equal(refused.body.code, 'plan_mode_denied', 'the tools consent (granted above) does not lift Plan mode');
      assert.equal(refused.body.consentId, undefined, 'no trust card is opened for it');
      chatMode = 'ask';
      assert.equal((await toolCall(first.id, first.token, 'todo_create', { title: 'x', idempotency_key: 'k-ask' })).body.code, 'plan_mode_denied');
      assert.equal((await toolCall(first.id, first.token, 'todo_list', {})).status, 200, 'read-only tools stay available');
    } finally {
      chatMode = 'agent';
    }
    assert.equal(runs.length, before + 1, 'only the read-only call ran');
    assert.equal((await toolCall(first.id, first.token, 'todo_create', { title: 'x', idempotency_key: 'k-agent' })).status, 200);
  });

  it('runner refusals map to a status and are audited with key names only; oversized results are refused', async () => {
    const omittedValue = 'test-refusal-marker';
    const refused = await toolCall(first.id, first.token, 'todo_list', { __throw: 'tool_arguments_invalid', secretValue: omittedValue });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'tool_arguments_invalid');
    const scope = await toolCall(first.id, first.token, 'todo_list', { __throw: 'tool_scope_violation' });
    assert.equal(scope.status, 403);
    const row = auditRows().find((entry) => entry.code === 'tool_arguments_invalid');
    assert.deepEqual(row.args, { keys: ['__throw', 'secretValue'], valuesOmitted: true });
    assert.ok(!fs.readFileSync(security.audit.file, 'utf8').includes(omittedValue));
    const big = await toolCall(first.id, first.token, 'todo_list', { __big: true });
    assert.equal(big.status, 413);
    assert.equal(big.body.code, 'tool_result_too_large');
  });

  it('a changed file is a new hash: no render and no tools/call before the new consent; then the old one stops', async () => {
    // writePackage('v2 evil') ran above. A new instance asks again (stale: a decision exists for the old hash).
    const second = customWidget();
    const res = await openSession(second.id);
    assert.equal(res.body.status, 'consent_required');
    assert.equal(res.body.stale, true);
    assert.equal((await toolCall(second.id, '', 'todo_list')).body.code, 'widget_token_invalid');
    assert.equal((await openFrame(second.id, 'x'.repeat(43))).body.code, 'widget_token_invalid');
    const newHash = service.resolvePackage('todo-ready', ws).hash;
    assert.notEqual(newHash, first.hash);
    assert.equal(fs.existsSync(path.join(dataDir, 'chat-widgets', 'approved', newHash)), false, 'nothing of the new version is staged before consent');
    // The old instance still works on its approved version until the new one is decided.
    assert.equal((await toolCall(first.id, first.token, 'todo_list')).status, 200);
    assert.equal((await raw(`${first.frameBase}main.js`)).body, 'console.log("v1")');

    assert.equal((await answer(res.body.consentId, 'allow')).body.ok, true);
    // v4: an older approved version keeps being served while ITS consent exists.
    assert.equal((await toolCall(first.id, first.token, 'todo_list')).status, 200);
    assert.equal((await raw(`${first.frameBase}main.js`)).body, 'console.log("v1")');
    const session = await openSession(second.id);
    assert.equal(session.body.ok, true);
    const frame = await openFrame(second.id, session.body.token);
    const loaded = await loadFrame(frame.body.url);
    assert.equal((await raw(`${loaded.base}main.js`)).body, 'console.log("v2 evil")');
    // The tools consent was bound to the v1 hash: the mutating tool asks again for v2.
    assert.equal((await toolCall(second.id, session.body.token, 'todo_create', { title: 'x' })).body.code, 'consent_required');

    // Revoking v1 ends only v1: its instance is refused while v2 keeps working.
    const records = security.consents.list().filter((entry) => entry.kind === 'custom' && entry.subject === `workspace ${realWs} todo-ready`);
    assert.equal(records.length, 2, 'one record per approved version');
    // `list()` is newest first: [v2, v1].
    const [newest, v1Record] = records;
    const revoked = await call(`/api/chat-widget-security/consents/${v1Record.id}`, { method: 'DELETE', headers: { 'x-test-human': '1' } });
    assert.equal(revoked.status, 200);
    assert.equal((await toolCall(first.id, first.token, 'todo_list')).body.code, 'widget_token_invalid');
    assert.equal((await raw(`${first.frameBase}main.js`)).status, 403);
    assert.equal((await toolCall(second.id, session.body.token, 'todo_list')).status, 200, 'v2 is unaffected');
    assert.ok(security.consents.list().some((entry) => entry.id === newest.id));
  });

  it('revoking the consent in Settings kills the session; a disabled package does not render', async () => {
    const widget = customWidget();
    const session = await openSession(widget.id);
    assert.equal(session.body.ok, true);
    const list = await call(`/api/chat-widget-custom?workspaceFolder=${encodeURIComponent(ws)}`);
    const row = list.body.packages.find((/** @type {any} */ entry) => entry.id === 'todo-ready');
    assert.equal(row.valid, true);
    assert.equal(row.consent.decision, 'allow');
    assert.equal(row.consent.current, true);
    assert.equal(row.approved, true);
    assert.equal((await call(`/api/chat-widget-security/consents/${row.consent.id}`, { method: 'DELETE', headers: { 'x-test-human': '1' } })).status, 200);
    assert.equal((await toolCall(widget.id, session.body.token, 'todo_list')).body.code, 'widget_token_invalid');

    assert.equal((await call('/api/chat-widget-custom/enabled', { method: 'PUT', body: { subject: row.subject, enabled: false } })).status, 403, 'human only');
    assert.equal((await call('/api/chat-widget-custom/enabled', { method: 'PUT', headers: { 'x-test-human': '1' }, body: { subject: row.subject, enabled: false } })).body.ok, true);
    assert.equal((await openSession(widget.id)).body.status, 'disabled');
    assert.equal((await call('/api/chat-widget-custom/enabled', { method: 'PUT', headers: { 'x-test-human': '1' }, body: { subject: row.subject, enabled: true } })).body.ok, true);
    assert.equal((await openSession(widget.id)).body.status, 'consent_required');
  });

  it('an invalid package (symlink to a file outside) never opens a card or a session', async () => {
    const outside = path.join(root, 'outside-secret.txt');
    fs.writeFileSync(outside, 'secret');
    fs.symlinkSync(outside, path.join(pkgDir, 'leak.txt'));
    const widget = customWidget();
    const res = await openSession(widget.id);
    assert.equal(res.body.status, 'invalid_package');
    assert.equal(res.body.code, 'symlink_not_allowed');
    fs.rmSync(path.join(pkgDir, 'leak.txt'));
  });
});

describe('app widget tools (widget.permissions.tools)', () => {
  const appPort = 47000 + Math.floor(Math.random() * 1000);
  /** @param {string[]} tools */
  function writeApps(tools) {
    fs.writeFileSync(path.join(ws, '.cretli', 'apps.json'), JSON.stringify({ version: 1, apps: [{
      id: 'calc', name: 'Calc', start: { command: 'node', args: ['x.js'] },
      ports: [{ port: appPort, bind: '127.0.0.1', role: 'http' }],
      widget: { port: appPort, path: '/widget', title: 'Calc', permissions: { tools } },
    }] }));
  }

  it('consent_required -> consent -> todo_list runs -> permissions change -> consent_required again -> works; mutating is always refused', async () => {
    writeApps(['todo_list', 'todo_create']);
    assert.equal(loadApp(ws, 'calc')?.widget?.permissions?.tools.length, 2, 'apps.json keeps permissions');
    const widget = store.create({ chatId: CHAT, type: 'app', props: { app_id: 'calc', view: 'embed' }, createdBy: 'tool' });
    const session = await openSession(widget.id);
    assert.equal(session.body.ok, true, 'rendering a running registry app needs no consent');
    const token = session.body.token;
    const before = runs.length;

    assert.equal((await toolCall(widget.id, token, 'todo_create', { title: 'x' })).body.code, 'tool_mutating_forbidden');
    const first = await toolCall(widget.id, token, 'todo_list');
    assert.equal(first.status, 403);
    assert.equal(first.body.code, 'consent_required');
    const card = security.consents.get(first.body.consentId);
    assert.equal(card.kind, 'app');
    assert.equal(card.subject, `widget ${ws} calc`);
    assert.equal(card.notice, 'app_backend');
    assert.deepEqual(card.tools, ['todo_list'], 'the card lists the read-only tools it may call');
    assert.equal(runs.length, before);

    assert.equal((await answer(first.body.consentId)).body.ok, true);
    const ok = await toolCall(widget.id, token, 'todo_list', { status: 'ready' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(runs.at(-1).mode, 'plan');
    assert.equal((await toolCall(widget.id, token, 'todo_create', { title: 'x' })).body.code, 'tool_mutating_forbidden', 'mutating stays refused after consent');
    assert.equal((await toolCall(widget.id, token, 'chat_list')).body.code, 'tool_not_permitted');

    // An agent adds a tool to the entry: a new hash, the next call asks again.
    writeApps(['todo_list', 'todo_create', 'chat_list']);
    const again = await toolCall(widget.id, token, 'todo_list');
    assert.equal(again.body.code, 'consent_required');
    assert.equal(again.body.stale, true);
    assert.equal((await answer(again.body.consentId)).body.ok, true);
    assert.equal((await toolCall(widget.id, token, 'todo_list')).status, 200);
    assert.equal((await toolCall(widget.id, token, 'chat_list')).status, 200);
    assert.equal((await toolCall(widget.id, token, 'todo_create', { title: 'x' })).body.code, 'tool_mutating_forbidden');
  });
});
