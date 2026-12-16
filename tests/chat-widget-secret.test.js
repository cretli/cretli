/**
 * `secret_request` widget: server-only type, name/target validation, the side channel
 * (one-time token, UI session, 0600 atomic write, no overwrite without Replace), cancel/timeout
 * without a write, and the redaction net of lib/secret-scan.js.
 */
import './helpers/isolated-data-dir.js';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { isServerOnlyChatWidgetType, validateChatWidget } from '../lib/chat-widgets/registry.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { registerChatWidgetSecretRoute, registerSecretRequestTestHook, isSecretHumanCaller, SECRET_REQUEST_TEST_HOOK_ENV } from '../lib/chat-widgets/secret-route.js';
import { BROWSER_AGENT_PAGE_HEADER, getBrowserAgentPageToken } from '../lib/local-login.js';
import {
  createSecretRequestBridge, setSecretRequestBridge, secretFingerprint, checkSecretValue, secretTargetPath,
} from '../lib/chat-widgets/types/secret-request.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { redactSecretText, redactSecretValue } from '../lib/secret-scan.js';
import { secretRequestView, secretSubmitRequest, secretErrorKey } from '../app_front/features/chat/widgets/secret/secretRequestModel.js';

const CHAT = 'aaaaaaaa-0000-4000-8000-000000000001';
const OTHER_CHAT = 'aaaaaaaa-0000-4000-8000-000000000002';
const widgetShow = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'widget_show').handler;
const secretRequest = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'secret_request').handler;


/**
 * @param {string} dataDir
 * @param {Record<string, any>} [options]
 */
function setup(dataDir, options = {}) {
  const store = createChatWidgetStore({ dataDir });
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });
  const histories = [];
  const bridge = createSecretRequestBridge({
    getStore: () => store,
    getDataDir: () => dataDir,
    appendHistory: async (chatId, widgetId) => { histories.push({ chatId, widgetId }); return { ok: true }; },
    warn: () => {},
    ...options,
  });
  setSecretRequestBridge(bridge);
  return { store, bridge, histories };
}

/** @param {ReturnType<typeof setup>} env @param {string} widgetId */
function tokenOf(env, widgetId) {
  const item = env.bridge.enrich(env.store.get(widgetId, CHAT), env.store);
  return item.secret.token;
}

describe('secret_request type', () => {
  it('is server-only: widget_show refuses it and the store needs createdBy server', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-type-'));
    try {
      const env = setup(dataDir);
      assert.equal(isServerOnlyChatWidgetType('secret_request'), true);
      assert.equal(validateChatWidget('secret_request', { name: 'api-token', label: 'Token' }).ok, true);
      assert.equal(validateChatWidget('secret_request', { name: '../x', label: 'Token' }).ok, false);
      assert.equal(validateChatWidget('secret_request', { name: 'a', label: 'T', path: '/etc/passwd' }).ok, false);
      await assert.rejects(
        widgetShow({ type: 'secret_request', props: { name: 'a', label: 'T' } }, { session: { chatId: CHAT, workspaceFolder: dataDir } }),
        (error) => error.code === 'VALIDATION_ERROR' && /server only/.test(error.message),
      );
      assert.throws(() => env.store.create({ chatId: CHAT, type: 'secret_request', props: { name: 'a', label: 'T' }, createdBy: 'tool' }), /server/);
      assert.equal(env.store.list(CHAT).length, 0);
    } finally {
      setSecretRequestBridge(null);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('rejects names with a path, "..", upper case or a chosen target with VALIDATION_ERROR', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-name-'));
    try {
      const env = setup(dataDir);
      const session = { chatId: CHAT, workspaceFolder: dataDir };
      for (const name of ['a/b', '../x', '..', '.env', '/etc/passwd', 'Upper', '', 'a\\b', 'x'.repeat(65)]) {
        await assert.rejects(secretRequest({ name, label: 'Token', wait_ms: 0 }, { session }), (error) => error.code === 'VALIDATION_ERROR', `name ${JSON.stringify(name)}`);
      }
      for (const key of ['target', 'path', 'file']) {
        await assert.rejects(secretRequest({ name: 'ok', label: 'Token', [key]: '/tmp/x', wait_ms: 0 }, { session }), (error) => error.code === 'VALIDATION_ERROR');
      }
      await assert.rejects(secretRequest({ name: 'ok', label: '', wait_ms: 0 }, { session }), (error) => error.code === 'VALIDATION_ERROR');
      await assert.rejects(secretRequest({ name: 'ok', label: 'T', validate: '^(a+)+$', wait_ms: 0 }, { session }), (error) => error.code === 'VALIDATION_ERROR');
      await assert.rejects(secretRequest({ name: 'ok', label: 'T' }, { session: { workspaceFolder: dataDir } }), /calling chat/);
      assert.equal(env.store.list(CHAT).length, 0, 'no card for an invalid request');
      assert.throws(() => secretTargetPath(dataDir, '../x'), /Invalid secret name/);
      assert.equal(secretTargetPath(dataDir, 'api.token'), path.join(path.resolve(dataDir), 'secrets', 'api.token'));
    } finally {
      setSecretRequestBridge(null);
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('checks values per validate kind', () => {
    assert.deepEqual(checkSecretValue('single_line', '  tok\n'), { ok: true, value: 'tok' });
    assert.equal(checkSecretValue('single_line', 'a\nb').ok, false);
    assert.equal(checkSecretValue('single_line', '   ').ok, false);
    assert.deepEqual(checkSecretValue('any', ' a\nb '), { ok: true, value: ' a\nb ' });
    assert.equal(checkSecretValue('url', 'javascript:alert(1)').ok, false);
    assert.equal(checkSecretValue('url', 'https://example.test/cb?code=1').ok, true);
    assert.equal(checkSecretValue('any', 'x'.repeat(16 * 1024 + 1)).ok, false);
    assert.equal(secretFingerprint('abc'), 'ba7816bf');
  });
});

describe('side channel', () => {
  /** @type {string} */
  let dataDir;
  /** @type {ReturnType<typeof setup>} */
  let env;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-side-'));
    env = setup(dataDir);
  });
  afterEach(() => {
    env.bridge.dispose();
    setSecretRequestBridge(null);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('writes data/secrets/<name> with mode 600 and settles done with the fingerprint only', async () => {
    const request = env.bridge.request({ chatId: CHAT, name: 'api-token', label: 'API token' });
    assert.equal(request.created, true);
    assert.deepEqual(env.histories, []);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(env.histories, [{ chatId: CHAT, widgetId: request.widgetId }], 'one meta/chatWidget record');
    const live = env.store.get(request.widgetId, CHAT);
    assert.deepEqual(live.props, { name: 'api-token', label: 'API token' });
    assert.equal(live.createdBy, 'server');
    assert.equal(live.secret, undefined, 'the token is never stored with the instance');
    const token = tokenOf(env, request.widgetId);
    assert.match(token, /^[0-9a-f]{64}$/);

    const value = 'sk-test-VALUE-123';
    const result = env.bridge.submit({ widgetId: request.widgetId, chatId: CHAT, token, value, replace: false });
    assert.deepEqual(result, { status: 200, body: { ok: true, stored: true, name: 'api-token', length: value.length, fingerprint: secretFingerprint(value) } });
    const file = path.join(dataDir, 'secrets', 'api-token');
    assert.equal(fs.readFileSync(file, 'utf8'), value);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['api-token'], 'no temporary file left');
    const settled = env.store.get(request.widgetId, CHAT);
    assert.equal(settled.state, 'done');
    assert.equal(settled.resolution.decision, 'stored');
    assert.match(settled.resolution.summary, new RegExp(`api-token · ${value.length} chars · sha256:${secretFingerprint(value)}`));
    assert.ok(!JSON.stringify(settled).includes(value));

    const outcome = await env.bridge.wait(request.widgetId, 0);
    assert.deepEqual(outcome, { stored: true, name: 'api-token', length: value.length, fingerprint: secretFingerprint(value), replaced: false });
  });

  it('refuses a reused or foreign token with 401 and keeps the file', () => {
    const first = env.bridge.request({ chatId: CHAT, name: 'first', label: 'First' });
    const second = env.bridge.request({ chatId: CHAT, name: 'second', label: 'Second' });
    const firstToken = tokenOf(env, first.widgetId);
    const secondToken = tokenOf(env, second.widgetId);
    assert.equal(env.bridge.submit({ widgetId: first.widgetId, token: secondToken, value: 'value-one' }).status, 401, 'foreign token');
    assert.equal(env.bridge.submit({ widgetId: first.widgetId, token: '', value: 'value-one' }).status, 401, 'no token');
    assert.equal(env.bridge.submit({ widgetId: first.widgetId, chatId: OTHER_CHAT, token: firstToken, value: 'value-one' }).status, 401, 'another chat');
    assert.equal(env.bridge.submit({ widgetId: first.widgetId, token: firstToken, value: 'value-one' }).status, 200);
    const reused = env.bridge.submit({ widgetId: first.widgetId, token: firstToken, value: 'value-two', replace: true });
    assert.deepEqual(reused, { status: 401, body: { ok: false, code: 'invalid_secret_token' } });
    assert.equal(fs.readFileSync(path.join(dataDir, 'secrets', 'first'), 'utf8'), 'value-one');
    assert.equal(env.bridge.submit({ widgetId: first.widgetId, token: firstToken, action: 'cancel' }).status, 401);
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'second')), false);
  });

  it('does not overwrite an existing file without Replace, and replaces it with Replace', () => {
    fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true, mode: 0o700 });
    const file = path.join(dataDir, 'secrets', 'existing');
    fs.writeFileSync(file, 'old-value', { mode: 0o600 });
    const request = env.bridge.request({ chatId: CHAT, name: 'existing', label: 'Existing' });
    const live = env.bridge.enrich(env.store.get(request.widgetId, CHAT), env.store);
    assert.equal(live.secret.exists, true);
    const refused = env.bridge.submit({ widgetId: request.widgetId, token: live.secret.token, value: 'new-value', replace: false });
    assert.deepEqual(refused, { status: 409, body: { ok: false, code: 'secret_exists' } });
    assert.equal(fs.readFileSync(file, 'utf8'), 'old-value', 'no write without Replace');
    assert.equal(env.store.get(request.widgetId, CHAT).state, 'live', 'the card stays open for Replace');
    const invalid = env.bridge.submit({ widgetId: request.widgetId, token: live.secret.token, value: 'two\nlines', replace: true });
    assert.equal(invalid.status, 422, 'a rejected value keeps the token');
    const replaced = env.bridge.submit({ widgetId: request.widgetId, token: live.secret.token, value: 'new-value', replace: true });
    assert.equal(replaced.status, 200);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new-value');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });

  it('refuses a symlinked target even with Replace', { skip: process.platform === 'win32' }, () => {
    fs.mkdirSync(path.join(dataDir, 'secrets'), { recursive: true, mode: 0o700 });
    const outside = path.join(dataDir, 'outside.txt');
    fs.writeFileSync(outside, 'outside');
    fs.symlinkSync(outside, path.join(dataDir, 'secrets', 'link'));
    const request = env.bridge.request({ chatId: CHAT, name: 'link', label: 'Link' });
    const token = tokenOf(env, request.widgetId);
    assert.equal(env.bridge.submit({ widgetId: request.widgetId, token, value: 'value', replace: true }).status, 409);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
  });

  it('cancel ends expired without a file, and the tool reports it', async () => {
    const session = { chatId: CHAT, workspaceFolder: dataDir };
    const pending = await secretRequest({ name: 'cancelled', label: 'Cancel me', wait_ms: 0 }, { session });
    assert.equal(pending.structuredContent.state, 'pending');
    const [item] = env.store.list(CHAT);
    const again = await secretRequest({ name: 'cancelled', label: 'Cancel me', wait_ms: 0 }, { session });
    assert.equal(again.structuredContent.state, 'pending');
    assert.equal(env.store.list(CHAT).length, 1, 'a repeated call keeps waiting on the same card');
    const token = tokenOf(env, item.id);
    const waiting = secretRequest({ name: 'cancelled', label: 'Cancel me', wait_ms: 5000 }, { session });
    assert.deepEqual(env.bridge.submit({ widgetId: item.id, token, action: 'cancel' }).body, { ok: true, state: 'expired', stored: false, name: 'cancelled' });
    const result = await waiting;
    assert.deepEqual(result.structuredContent, { stored: false, name: 'cancelled', state: 'expired', reason: 'cancelled' });
    const settled = env.store.get(item.id, CHAT);
    assert.equal(settled.state, 'expired');
    assert.equal(settled.resolution.decision, 'cancelled');
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'cancelled')), false);
    // The outcome was read: the next call opens a new card.
    await secretRequest({ name: 'cancelled', label: 'Cancel me', wait_ms: 0 }, { session });
    assert.equal(env.store.list(CHAT).length, 2);
  });

  it('timeout ends expired without a file and invalidates the token', async () => {
    env.bridge.dispose();
    env = setup(dataDir, { timeoutMs: 30 });
    const request = env.bridge.request({ chatId: CHAT, name: 'slow', label: 'Slow' });
    const token = tokenOf(env, request.widgetId);
    const outcome = await env.bridge.wait(request.widgetId, 2000);
    assert.deepEqual(outcome, { stored: false, name: 'slow', state: 'expired', reason: 'timeout' });
    assert.equal(env.store.get(request.widgetId, CHAT).state, 'expired');
    assert.equal(env.store.get(request.widgetId, CHAT).resolution.decision, 'timeout');
    assert.equal(env.bridge.submit({ widgetId: request.widgetId, token, value: 'late-value' }).status, 401);
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'slow')), false);
  });

  it('settles a live instance unknown to this process (restart) as expired', () => {
    const item = env.store.create({ chatId: CHAT, type: 'secret_request', props: { name: 'orphan', label: 'Orphan' }, createdBy: 'server' });
    const read = env.bridge.enrich(item, env.store);
    assert.equal(read.state, 'expired');
    assert.equal(read.resolution.decision, 'unavailable');
    assert.equal(read.secret, undefined);
  });
});

describe('HTTP route', () => {
  /** @type {string} */
  let dataDir;
  /** @type {ReturnType<typeof setup>} */
  let env;
  /** @type {http.Server} */
  let server;
  /** @type {string} */
  let base;
  beforeEach(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-route-'));
    env = setup(dataDir);
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (req.headers.authorization) /** @type {any} */ (req).widgetAccess = { id: 'w' };
      next();
    });
    const getSessionId = (req) => req.headers['x-test-session'] || null;
    // Same wiring as lib/register-app-routes.js: `x-test-preview` stands for a Browser preview
    // (self-login) session; the agent-page check is the real header check of lib/local-login.js.
    const callerDeps = {
      getSessionId,
      isAgentSession: (req) => req.headers['x-test-agent'] === '1',
      isOwnerSession: (req) => req.headers['x-test-preview'] !== '1',
    };
    registerChatWidgetRoutes(app, {
      store: env.store, getSessionId, consent: null,
      syncItem: (item, req) => env.bridge.enrich(item, env.store, { withToken: isSecretHumanCaller(req, callerDeps) }),
    });
    registerChatWidgetSecretRoute(app, { ...callerDeps, warn: () => {} });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`;
  });
  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    env.bridge.dispose();
    setSecretRequestBridge(null);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /** @param {string} id @param {Record<string, any>} body @param {Record<string, string>} [headers] */
  const post = (id, body, headers = { 'x-test-session': 's1' }) => fetch(`${base}/api/chat-widgets/${id}/secret`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });

  it('needs a UI session, refuses widget/agent callers and a reused token with 401', async () => {
    const request = env.bridge.request({ chatId: CHAT, name: 'route-token', label: 'Route' });
    const read = await (await fetch(`${base}/api/chat-widgets/${request.widgetId}?chatId=${CHAT}`, { headers: { 'x-test-session': 's1' } })).json();
    const token = read.item.secret.token;
    assert.equal((await fetch(`${base}/api/chat-widgets/${request.widgetId}?chatId=${CHAT}`)).status, 401, 'no session, no token');
    assert.equal((await post(request.widgetId, { token, value: 'route-value' }, {})).status, 401);
    assert.equal((await post(request.widgetId, { token, value: 'route-value' }, { 'x-test-session': 's1', authorization: 'Bearer w' })).status, 401);
    assert.equal((await post(request.widgetId, { token, value: 'route-value' }, { 'x-test-session': 's1', 'x-test-agent': '1' })).status, 401);
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'route-token')), false);
    const ok = await post(request.widgetId, { token, chatId: CHAT, value: 'route-value' });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await ok.json(), { ok: true, stored: true, name: 'route-token', length: 11, fingerprint: secretFingerprint('route-value') });
    assert.equal((await post(request.widgetId, { token, value: 'route-value-2', replace: true })).status, 401);
    assert.equal((await post('not-a-widget', { token, value: 'x' })).status, 401);
    const settled = await (await fetch(`${base}/api/chat-widgets/${request.widgetId}?chatId=${CHAT}`, { headers: { 'x-test-session': 's1' } })).json();
    assert.equal(settled.item.state, 'done');
    assert.equal(settled.item.secret, undefined);
  });

  it('refuses agent-driven Browser pages and preview sessions: no token on read, 401 on submit', async () => {
    const request = env.bridge.request({ chatId: CHAT, name: 'preview-token', label: 'Preview' });
    const agentPage = { 'x-test-session': 's1', [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() };
    const preview = { 'x-test-session': 's1', 'x-test-preview': '1' };
    for (const headers of [agentPage, preview]) {
      const read = await (await fetch(`${base}/api/chat-widgets/${request.widgetId}?chatId=${CHAT}`, { headers })).json();
      assert.equal(read.item.state, 'live');
      assert.equal(read.item.secret.token, undefined, 'no token for an agent page / preview session');
      assert.equal(typeof read.item.secret.expiresAt, 'string');
      const list = await (await fetch(`${base}/api/chat-widgets?chatId=${CHAT}`, { headers })).json();
      assert.equal(list.items.find((entry) => entry.id === request.widgetId).secret.token, undefined);
    }
    // Even with a token leaked from a human read, an agent page cannot store, replace or cancel.
    const token = tokenOf(env, request.widgetId);
    for (const headers of [agentPage, preview]) {
      assert.equal((await post(request.widgetId, { token, value: 'agent-value', replace: true }, headers)).status, 401);
      assert.equal((await post(request.widgetId, { token, action: 'cancel' }, headers)).status, 401);
    }
    assert.equal(fs.existsSync(path.join(dataDir, 'secrets', 'preview-token')), false);
    // A forged agent-page header value is not the agent page: a human session still works.
    const human = await (await fetch(`${base}/api/chat-widgets/${request.widgetId}?chatId=${CHAT}`, { headers: { 'x-test-session': 's1', [BROWSER_AGENT_PAGE_HEADER]: 'nope' } })).json();
    assert.equal(human.item.secret.token, token);
    assert.equal((await post(request.widgetId, { token, chatId: CHAT, value: 'human-value' })).status, 200);
    assert.equal(fs.readFileSync(path.join(dataDir, 'secrets', 'preview-token'), 'utf8'), 'human-value');
  });

  it('registers the e2e tool hook only with its env flag, and only for a UI session', async () => {
    const hookBody = { chatId: CHAT, workspaceFolder: dataDir, name: 'hook-token', label: 'Hook', wait_ms: 0 };
    const callHook = (/** @type {string} */ origin, /** @type {Record<string, string>} */ headers = { 'x-test-session': 's1' }) => fetch(`${origin}/api/test/chat-widgets/secret-request`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(hookBody),
    });
    assert.equal((await callHook(base)).status, 404, 'the default app has no hook');

    const app = express();
    app.use(express.json());
    registerSecretRequestTestHook(app, { getSessionId: (req) => req.headers['x-test-session'] || null, isAgentSession: (req) => req.headers['x-test-agent'] === '1' }, { [SECRET_REQUEST_TEST_HOOK_ENV]: '1' });
    const hookServer = http.createServer(app);
    await new Promise((resolve) => hookServer.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${/** @type {any} */ (hookServer.address()).port}`;
    try {
      assert.equal((await callHook(origin, {})).status, 401, 'no session');
      assert.equal((await callHook(origin, { 'x-test-session': 's1', 'x-test-agent': '1' })).status, 401, 'agent session');
      assert.equal((await callHook(origin, { 'x-test-session': 's1', [BROWSER_AGENT_PAGE_HEADER]: getBrowserAgentPageToken() })).status, 401, 'agent Browser page');
      const ok = await callHook(origin);
      assert.equal(ok.status, 200);
      const { result } = await ok.json();
      assert.deepEqual({ stored: result.structuredContent.stored, name: result.structuredContent.name, state: result.structuredContent.state }, { stored: false, name: 'hook-token', state: 'pending' });
      assert.equal(env.histories.length, 1, 'the real tool opened one card');
    } finally {
      await new Promise((resolve) => hookServer.close(resolve));
    }
  });
});

describe('redaction net', () => {
  it('masks pattern tokens and literal values, also JSON-escaped and nested', () => {
    const literal = 'my "quoted" secret';
    assert.equal(redactSecretText(`key=${literal}`, [literal]), 'key=[REDACTED:value]');
    assert.equal(redactSecretText(JSON.stringify({ v: literal }), [literal]), '{"v":"[REDACTED:value]"}');
    const token = `ghp_${'a'.repeat(36)}`;
    assert.equal(redactSecretText(`token ${token}`), 'token [REDACTED:github-pat]');
    assert.equal(redactSecretText('ghp_test_token'), 'ghp_test_token');
    assert.equal(redactSecretText('abc', ['abc']), 'abc', 'very short literals are not masked');
    const nested = redactSecretValue({ a: [{ b: `x ${literal} y` }], n: 1, e: new Error(`boom ${literal}`) }, [literal]);
    assert.deepEqual(nested, { a: [{ b: 'x [REDACTED:value] y' }], n: 1, e: 'boom [REDACTED:value]' });
  });
});

describe('client view model', () => {
  it('reads only server data and builds the side-channel request', () => {
    const view = secretRequestView({ props: { name: 'n', label: 'L' }, secret: { token: 't1', expiresAt: '2030-01-01T00:00:00.000Z', exists: true } });
    assert.deepEqual(view, { name: 'n', label: 'L', validate: 'single_line', token: 't1', expiresAt: '2030-01-01T00:00:00.000Z', exists: true, missing: false });
    assert.equal(secretRequestView({ props: { name: 'n', label: 'L' } }).missing, true);
    assert.deepEqual(secretSubmitRequest('w 1', 'c', 't', { action: 'store', value: 'v', replace: true }), { url: '/api/chat-widgets/w%201/secret', body: { token: 't', chatId: 'c', action: 'store', value: 'v', replace: true } });
    assert.deepEqual(secretSubmitRequest('w', 'c', 't', { action: 'cancel' }), { url: '/api/chat-widgets/w/secret', body: { token: 't', chatId: 'c', action: 'cancel' } });
    assert.equal(secretSubmitRequest('w', 'c', '', { action: 'cancel' }), null);
    assert.equal(secretSubmitRequest('w', 'c', 't', { action: 'store', value: '', replace: false }), null);
    assert.equal(secretErrorKey('secret_exists'), 'chatWidgets.secret.error.secret_exists');
    assert.equal(secretErrorKey('weird'), 'chatWidgets.secret.error.generic');
  });
});
