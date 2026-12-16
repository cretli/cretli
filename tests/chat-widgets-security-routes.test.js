/**
 * Widget security routes against a real Express app, widget store and consent widget bridge:
 * allowlist fallback, sandbox session + token on `tools/call`, the trust card (`consent` widget,
 * kind `widget_trust`) and its human answer, re-consent after a resource hash change, revoke,
 * and readable errors for every limit (HTML size, active widgets per chat, tools/call per minute).
 */
import './helpers/isolated-data-dir.js';
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { createWidgetSecurity } from '../lib/chat-widgets/security/index.js';
import { registerWidgetSecurityRoutes } from '../lib/chat-widgets/security/consent-routes.js';
import { WIDGET_SECURITY_FILE } from '../lib/chat-widgets/security/settings.js';
import { registerSandboxProxyRoutes } from '../lib/chat-widgets/sandbox-proxy.js';

const CHAT = 'chat-sec-1';
const HTML_A = '<!doctype html><p>view A</p>';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const HASH_BIG = 'c'.repeat(64);

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-widget-sec-routes-'));
const mediaRoot = path.join(dataDir, 'media');
const sidecar = path.join(mediaRoot, CHAT, 'mcp-apps');
fs.mkdirSync(sidecar, { recursive: true });
fs.writeFileSync(path.join(sidecar, `${HASH_A}.html`), HTML_A);
fs.writeFileSync(path.join(sidecar, `${HASH_B}.html`), '<!doctype html><p>view B</p>');
fs.writeFileSync(path.join(sidecar, `${HASH_BIG}.html`), `<!doctype html>${'x'.repeat(4096)}`);

const store = createChatWidgetStore({ dataDir });
/** @type {any[]} */
const historyRecords = [];
const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async (chatId, widgetId) => { historyRecords.push({ chatId, widgetId }); } });
const security = createWidgetSecurity({ dataDir, store, getMediaDir: (chatId) => path.join(mediaRoot, chatId) });
bridge.attach('widget_trust', security.consents);

/** @param {Record<string, unknown>} limits */
function writeLimits(limits) {
  const file = path.join(dataDir, WIDGET_SECURITY_FILE);
  const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: 1, uiServers: [] };
  fs.writeFileSync(file, JSON.stringify({ ...current, limits }));
}

/** @type {any[]} */
const toolCalls = [];
const app = express();
app.use(express.json());
registerWidgetSecurityRoutes(app, { store, security, isHumanCaller: (req) => req.get('x-test-human') === '1' });
registerSandboxProxyRoutes(app, {
  store,
  getCachedTools: () => [{ name: 'conf_tool', inputSchema: { type: 'object', properties: { note: { type: 'string', 'x-confidential': true } } } }, { name: 'app_tool', inputSchema: { type: 'object', properties: { password: { type: 'string', writeOnly: true }, q: { type: 'string' } } } }],
  lookupMcpExecutionContext: ({ chatId }) => ({ sessionId: 's', chatId, harness: 'openrouter', getMode: () => 'agent' }),
  callContextTool: async (_context, serverId, name, args) => { toolCalls.push({ serverId, name, args }); return { ok: true, output: 'ok', raw: { content: [{ type: 'text', text: 'ok' }] } }; },
  chatExists: () => true,
  getMediaDir: (chatId) => path.join(mediaRoot, chatId),
  security: security.callSecurity,
});

/** @type {import('node:http').Server} */
let server;
let base = '';
before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
});
after(() => {
  server.close();
  security.consents.dispose();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** @param {string} url @param {{ method?: string, body?: unknown, headers?: Record<string, string> }} [init] */
async function call(url, init = {}) {
  const response = await fetch(`${base}${url}`, {
    method: init.method || 'GET',
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
}

function newWidget(props = {}) {
  return store.create({ chatId: CHAT, type: 'mcp-app', props: { server_id: 'srv', resource_uri: 'ui://srv/view.html', call_id: `c-${Math.random()}`, ...props }, createdBy: 'server' });
}

/** @param {string} id @param {Record<string, unknown>} [extra] */
const openSession = (id, extra = {}) => call(`/api/chat-widgets/${id}/sandbox-session`, { method: 'POST', body: { chatId: CHAT, resourceHash: HASH_A, ...extra } });
/** @param {string} id @param {string} token @param {Record<string, unknown>} [args] */
const toolCall = (id, token, args = { q: 'x' }, name = 'app_tool') => call(`/api/chat-widgets/${id}/tools-call`, {
  method: 'POST', headers: token ? { 'x-cretli-widget-token': token } : {}, body: { chatId: CHAT, name, arguments: args },
});

describe('widget security routes', () => {
  it('a server outside the allowlist gets the text fallback, not a session', async () => {
    const widget = newWidget();
    const res = await openSession(widget.id);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: false, status: 'not_allowlisted', serverId: 'srv' });
    assert.equal(security.sessions.countActive(CHAT), 0);
  });

  it('only a human caller edits the allowlist', async () => {
    assert.equal((await call('/api/chat-widget-security/allowlist', { method: 'PUT', body: { servers: ['srv'] } })).status, 403);
    const res = await call('/api/chat-widget-security/allowlist', { method: 'PUT', headers: { 'x-test-human': '1' }, body: { servers: ['srv'] } });
    assert.deepEqual(res.body, { ok: true, allowlist: ['srv'] });
    assert.deepEqual((await call('/api/chat-widget-security')).body.allowlist, ['srv']);
  });

  it('no declared domains: allowed with the default CSP; tools/call needs the bound token', async () => {
    const widget = newWidget();
    const res = await openSession(widget.id, { csp: { connectDomains: [`${base}`, 'http://localhost:1'] } });
    assert.equal(res.body.ok, true, JSON.stringify(res.body));
    assert.deepEqual(res.body.csp.connectDomains, [], 'Cretli and loopback sources are stripped, so no consent is needed');
    assert.equal(typeof res.body.token, 'string');
    assert.equal((await toolCall(widget.id, '')).status, 403, 'no token');
    const other = newWidget();
    const otherSession = await openSession(other.id);
    assert.equal((await toolCall(widget.id, otherSession.body.token)).body.code, 'widget_token_invalid', 'a token of another widget is refused');
    const ok = await toolCall(widget.id, res.body.token, { q: 'hello', password: 'hunter2' });
    assert.equal(ok.status, 200);
    assert.deepEqual(toolCalls.at(-1), { serverId: 'srv', name: 'app_tool', args: { q: 'hello', password: 'hunter2' } });
    const auditText = fs.readFileSync(security.audit.file, 'utf8');
    assert.ok(auditText.includes('"tool":"app_tool"'));
    assert.ok(!auditText.includes('hunter2'), 'confidential argument values never reach the audit log');
    // Release both sessions so later limit checks start clean.
    for (const [id, token] of [[widget.id, res.body.token], [other.id, otherSession.body.token]]) {
      assert.equal((await call(`/api/chat-widgets/${id}/sandbox-session?chatId=${CHAT}`, { method: 'DELETE', headers: { 'x-cretli-widget-token': token } })).status, 200);
    }
  });

  it('declared domains open a trust card; the human answer settles it and allows the View', async () => {
    const widget = newWidget();
    const csp = { connectDomains: ['https://api.example.com'] };
    const first = await openSession(widget.id, { csp, permissions: { camera: {} } });
    assert.equal(first.body.status, 'consent_required');
    const card = store.list(CHAT).find((row) => row.type === 'consent' && row.props.consent_id === first.body.consentId);
    assert.ok(card, 'a server-only consent widget was created');
    assert.equal(card.props.kind, 'widget_trust');
    assert.equal(card.createdBy, 'server');
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(historyRecords.some((row) => row.widgetId === card.id), 'a meta/chatWidget record was appended');
    const presented = bridge.enrich(card, store);
    assert.deepEqual(presented.consent.domains.connect, ['https://api.example.com']);
    assert.deepEqual(presented.consent.permissions, ['camera']);
    assert.equal((await openSession(widget.id, { csp, permissions: { camera: {} } })).body.consentId, first.body.consentId, 'one card per View');

    assert.equal((await call(`/api/chat-widget-security/consent/${first.body.consentId}`, { method: 'POST', body: { chatId: CHAT, decision: 'allow' } })).status, 403, 'an agent cannot answer');
    const answer = await call(`/api/chat-widget-security/consent/${first.body.consentId}`, { method: 'POST', headers: { 'x-test-human': '1' }, body: { chatId: CHAT, decision: 'allow' } });
    assert.deepEqual(answer.body, { ok: true, decision: 'allow' });
    const settled = store.get(card.id, CHAT);
    assert.equal(settled.state, 'done');
    assert.equal(settled.resolution.decision, 'allow');

    const allowed = await openSession(widget.id, { csp, permissions: { camera: {} } });
    assert.equal(allowed.body.ok, true);
    assert.deepEqual(allowed.body.csp.connectDomains, ['https://api.example.com']);
    assert.deepEqual(allowed.body.permissions, ['camera']);

    // A new resource version (hash) needs a new consent.
    const changed = await openSession(widget.id, { csp, permissions: { camera: {} }, resourceHash: HASH_B });
    assert.equal(changed.body.status, 'consent_required');
    assert.equal(changed.body.stale, true);
    // So does a wider CSP for the same resource.
    const wider = await openSession(widget.id, { csp: { connectDomains: ['https://api.example.com', 'https://evil.example'] }, permissions: { camera: {} } });
    assert.equal(wider.body.status, 'consent_required');

    // Revoke from Settings: the record goes and the open session dies.
    const list = (await call('/api/chat-widget-security')).body.consents;
    const row = list.find((entry) => entry.decision === 'allow');
    assert.ok(row);
    assert.equal((await call(`/api/chat-widget-security/consents/${row.id}`, { method: 'DELETE' })).status, 403);
    assert.equal((await call(`/api/chat-widget-security/consents/${row.id}`, { method: 'DELETE', headers: { 'x-test-human': '1' } })).status, 200);
    assert.equal((await toolCall(widget.id, allowed.body.token)).body.code, 'widget_token_invalid');
    assert.equal((await openSession(widget.id, { csp, permissions: { camera: {} } })).body.status, 'consent_required');
  });

  it('a denied View stays blocked', async () => {
    const widget = newWidget({ resource_uri: 'ui://srv/denied.html' });
    const csp = { connectDomains: ['https://api.example.com'] };
    const first = await openSession(widget.id, { csp });
    await call(`/api/chat-widget-security/consent/${first.body.consentId}`, { method: 'POST', headers: { 'x-test-human': '1' }, body: { chatId: CHAT, decision: 'deny' } });
    assert.deepEqual((await openSession(widget.id, { csp })).body, { ok: false, status: 'denied' });
  });

  it('limits answer with readable errors', async () => {
    writeLimits({ maxHtmlBytes: 1024, maxActivePerChat: 1, toolCallsPerMinute: 2 });
    const big = newWidget({ resource_uri: 'ui://srv/big.html' });
    const tooLarge = await openSession(big.id, { resourceHash: HASH_BIG });
    assert.equal(tooLarge.status, 413);
    assert.deepEqual([tooLarge.body.status, tooLarge.body.code, tooLarge.body.maxBytes], ['html_too_large', 'widget_html_too_large', 1024]);

    const one = newWidget();
    const session = await openSession(one.id);
    assert.equal(session.body.ok, true);
    const two = newWidget();
    const full = await openSession(two.id);
    assert.equal(full.status, 429);
    assert.deepEqual([full.body.status, full.body.limit], ['too_many_active_widgets', 1]);

    assert.equal((await toolCall(one.id, session.body.token)).status, 200);
    assert.equal((await toolCall(one.id, session.body.token)).status, 200);
    const limited = await toolCall(one.id, session.body.token);
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'tool_call_rate_limited');
    assert.ok(limited.body.retryAfterMs > 0);

    // Front audit batch: metadata only, bound to the token.
    const audit = await call(`/api/chat-widgets/${one.id}/sandbox-audit`, {
      method: 'POST', headers: { 'x-cretli-widget-token': session.body.token },
      body: { chatId: CHAT, entries: [{ dir: 'view->host', method: 'ui/message', kind: 'request', outcome: 'received', bytes: 10, params: { text: 'do-not-log-me' } }, { dir: 'host->server' }] },
    });
    assert.deepEqual(audit.body, { ok: true, accepted: 1 });
    assert.ok(!fs.readFileSync(security.audit.file, 'utf8').includes('do-not-log-me'));
    assert.equal((await call(`/api/chat-widgets/${one.id}/sandbox-audit`, { method: 'POST', body: { chatId: CHAT, entries: [] } })).status, 403);
    writeLimits({});
  });

  it('removing a server from the allowlist kills its sessions', async () => {
    const widget = newWidget();
    const session = await openSession(widget.id);
    assert.equal(session.body.ok, true);
    await call('/api/chat-widget-security/allowlist', { method: 'PUT', headers: { 'x-test-human': '1' }, body: { servers: [] } });
    assert.equal((await toolCall(widget.id, session.body.token)).body.code, 'widget_token_invalid');
    assert.equal((await openSession(widget.id)).body.status, 'not_allowlisted');
  });

  it('other sandbox types without a registered resolver are unsupported; a resolver plugs them in', async () => {
    const appWidget = store.create({ chatId: CHAT, type: 'app', props: { app_id: 'demo', view: 'embed' }, createdBy: 'tool' });
    assert.deepEqual((await call(`/api/chat-widgets/${appWidget.id}/sandbox-session`, { method: 'POST', body: { chatId: CHAT } })).body, { ok: false, status: 'unsupported' });
    security.registerTrustResolver((type) => type === 'app', () => ({ ok: true, subject: { kind: 'app', subject: 'app demo', resourceHash: HASH_A, htmlBytes: 10 } }));
    const res = await call(`/api/chat-widgets/${appWidget.id}/sandbox-session`, { method: 'POST', body: { chatId: CHAT, csp: { connectDomains: ['https://x.example'] } } });
    assert.equal(res.body.status, 'consent_required', 'the shared consent mechanism covers app embed');
  });

  it('refusals logged before the tool schema is resolved never write argument values', async () => {
    // `note` looks harmless by name; only the tool schema (x-confidential) marks it as secret.
    const auditRecords = () => security.audit.read({ limit: 500 });
    const noLeak = (/** @type {string} */ secret, /** @type {string} */ code) => {
      assert.ok(!fs.readFileSync(security.audit.file, 'utf8').includes(secret), `${code}: value must not reach the audit file`);
      const record = auditRecords().find((row) => row.code === code && row.tool === 'conf_tool');
      assert.ok(record, `${code} was audited`);
      assert.deepEqual(record.args, { keys: ['note'], valuesOmitted: true });
    };
    security.setAllowlist(['srv']);

    // widget_token_invalid
    const bare = newWidget();
    assert.equal((await toolCall(bare.id, '', { note: 'LEAK-TOKEN-INVALID' }, 'conf_tool')).body.code, 'widget_token_invalid');
    noLeak('LEAK-TOKEN-INVALID', 'widget_token_invalid');

    // widget_server_not_allowlisted: valid token, allowlist emptied behind the open session.
    const live = newWidget();
    const session = await openSession(live.id);
    assert.equal(session.body.ok, true);
    security.settings.setAllowlist([]);
    assert.equal((await toolCall(live.id, session.body.token, { note: 'LEAK-NOT-ALLOWLISTED' }, 'conf_tool')).body.code, 'widget_server_not_allowlisted');
    noLeak('LEAK-NOT-ALLOWLISTED', 'widget_server_not_allowlisted');
    security.settings.setAllowlist(['srv']);

    // tool_call_rate_limited
    writeLimits({ toolCallsPerMinute: 1 });
    assert.equal((await toolCall(live.id, session.body.token, { note: 'first-ok' }, 'conf_tool')).status, 200);
    const limited = await toolCall(live.id, session.body.token, { note: 'LEAK-RATE-LIMITED' }, 'conf_tool');
    assert.equal(limited.body.code, 'tool_call_rate_limited');
    noLeak('LEAK-RATE-LIMITED', 'tool_call_rate_limited');
    // Allowed calls keep schema-based redaction.
    assert.ok(!fs.readFileSync(security.audit.file, 'utf8').includes('first-ok'));
    writeLimits({});
    await call(`/api/chat-widgets/${live.id}/sandbox-session?chatId=${CHAT}`, { method: 'DELETE', headers: { 'x-cretli-widget-token': session.body.token } });
  });
});
