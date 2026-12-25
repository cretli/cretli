import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFirebaseLogin } from '../lib/firebase/login.js';
import { createSecretRequestBridge } from '../lib/chat-widgets/types/secret-request.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';

const prompt = { loginUrl: 'https://auth.firebase.tools/login?session=abcde123&attest=private', sessionIdPrefix: 'ABCDE' };

function setup(t, timeoutMs) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-widget-'));
  const store = createChatWidgetStore({ dataDir });
  const history = [];
  const bridge = createSecretRequestBridge({
    getStore: () => store, getDataDir: () => dataDir, timeoutMs,
    appendHistory: async (_, id) => history.push(id),
  });
  t.after(() => { bridge.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const worker = Object.assign(new EventEmitter(), {
    send(code) { this.code = code; },
    kill() { this.stopped = true; },
  });
  const login = createFirebaseLogin(() => worker, () => bridge);
  const poll = (ms = 1000) => login('chat', 'my-project', ms);
  return { dataDir, history, bridge, worker, login, poll, item: () => store.get(history[0]) };
}

test('Firebase waits on one card, isolates chats and forwards a code once without persistence', async t => {
  const { poll, login, worker, bridge, item, history, dataDir } = setup(t);
  const first = poll(1);
  worker.emit('message', prompt);
  assert.equal(await first, 'pending');
  assert.equal(await login('other', 'my-project'), 'busy');
  assert.equal(await poll(1), 'pending');
  assert.equal(history.length, 1);
  const hidden = bridge.enrich(item(), undefined, { withToken: false });
  assert.equal(hidden.secret.firebaseUrl, undefined);
  const { token, firebaseUrl } = bridge.enrich(item()).secret;
  assert.equal(firebaseUrl, prompt.loginUrl);
  const input = { widgetId: item().id, token, value: 'sample-authorization-code' };
  assert.equal(bridge.submit({ ...input, chatId: 'other' }).status, 401);
  assert.equal(bridge.submit({ ...input, value: 'bad\ncode' }).status, 422);
  assert.deepEqual(bridge.submit(input).body, { ok: true, submitted: true });
  assert.equal(worker.code, input.value);
  assert.equal(bridge.submit(input).status, 401);
  assert.equal(fs.existsSync(path.join(dataDir, 'secrets')), false);
  assert.doesNotMatch(JSON.stringify(item()), /sample-authorization-code|attest=private/);
  assert.equal(item().state, 'done');
  worker.emit('message', { state: 'ready' });
  assert.equal(await poll(), 'ready');
});

for (const state of ['cancelled', 'timeout', 'failed']) {
  test('Firebase closes the card and worker on ' + state, async t => {
    const { poll, worker, bridge, item } = setup(t, state === 'timeout' ? 30 : 5000);
    const result = poll();
    worker.emit('message', prompt);
    await Promise.resolve();
    if (state === 'cancelled') bridge.submit({ widgetId: item().id, token: bridge.enrich(item()).secret.token, action: 'cancel' });
    if (state === 'failed') worker.emit('exit', 1);
    assert.equal(await result, state);
    assert.equal(worker.stopped, true);
    assert.equal(item().state, 'expired');
  });
}

test('Firebase rejects foreign links and generic requests for the login card', async t => {
  const { login, poll, worker, bridge, history } = setup(t);
  assert.equal(await login('chat', '../my-project'), 'invalid_request');
  assert.throws(() => bridge.request({ chatId: 'chat', name: 'firebase-login', label: 'fake' }));
  const result = poll();
  worker.emit('message', { ...prompt, loginUrl: 'https://example.com/login?session=abcde123' });
  assert.equal(await result, 'failed');
  assert.equal(history.length, 0);
});

test('Firebase verifies access before saving a replacement and reuses an authorized default', async () => {
  const { connectAccount } = await import('../lib/firebase/account.js');
  let saved;
  const auth = {
    getGlobalDefaultAccount: () => ({ tokens: { refresh_token: 'old' } }),
    getAccessToken: async (_, scopes) => {
      scopes.sort();
      return { access_token: 'current' };
    },
    loginRemotelyStart: async () => ({ ...prompt, codeVerifier: 'private' }),
    loginRemotelyComplete: async (code, verifier) => {
      assert.equal(code, 'code');
      assert.equal(verifier, 'private');
      return { tokens: { access_token: 'new', refresh_token: 'replacement' } };
    },
    recordCredentials: credentials => { saved = credentials; },
  };
  const request = async data => { assert.deepEqual(data, prompt); return 'code'; };
  assert.equal(await connectAccount(auth, async () => true, assert.fail), 'ready');
  assert.equal(await connectAccount(auth, async () => false, request), 'no_access');
  assert.equal(saved, undefined);
  assert.equal(await connectAccount(auth, async token => token === 'new', request), 'ready');
  assert.equal(saved.tokens.refresh_token, 'replacement');
});

test('settings expose a card only to the calling chat and retry after cancellation', async t => {
  const { login, worker, bridge, item } = setup(t);
  const start = () => login('chat', 'my-project', 1, true);
  const first = start();
  worker.emit('message', prompt);
  assert.equal(await first, 'pending');
  assert.deepEqual(login.status('other'), { state: 'idle' });
  assert.equal(login.status('chat').widgetId, item().id);
  bridge.submit({ widgetId: item().id, token: bridge.enrich(item()).secret.token, action: 'cancel' });
  await Promise.resolve();
  assert.equal(login.status('chat').state, 'cancelled');
  const next = start();
  worker.emit('message', { state: 'ready' });
  assert.equal(await next, 'ready');
});

test('Firebase settings require an owner and an existing chat, GET only reads status', async () => {
  const { registerFirebaseRoutes } = await import('../lib/firebase/routes.js');
  const routes = {};
  const app = { get: (_, fn) => { routes.GET = fn; }, put() {}, post: (_, fn) => { routes.POST = fn; } };
  let starts = 0;
  const login = Object.assign(async () => { starts++; return 'pending'; }, { status: () => ({ state: 'idle' }) });
  registerFirebaseRoutes(app, { login, isOwner: req => req.owner, getChat: async id => id === 'chat' ? { workspaceId: 'sample' } : null });
  const call = (method, owner, chatId) => routes[method]({ method, owner, params: { chatId } }, {
    setHeader() {}, status(code) { return { json: () => code }; }, json: value => value.state,
  });
  assert.equal(await call('POST', false, 'chat'), 403);
  assert.equal(await call('POST', true, 'unknown'), 404);
  assert.equal(await call('GET', true, 'chat'), 'idle');
  assert.equal(starts, 0);
  await call('POST', true, 'chat');
  assert.equal(starts, 1);
});

test('Firebase connection tests never prompt and reconnect always asks before replacing credentials', async () => {
  const { connectAccount } = await import('../lib/firebase/account.js');
  const auth = {
    getGlobalDefaultAccount: () => ({ tokens: { refresh_token: 'old' } }),
    getAccessToken: async () => ({ access_token: 'current' }),
    loginRemotelyStart: async () => prompt,
    loginRemotelyComplete: async () => ({ tokens: { refresh_token: 'other', access_token: 'new' } }),
    recordCredentials: assert.fail,
  };
  const check = async token => token === 'current';
  assert.equal(await connectAccount(auth, check, assert.fail, 'test'), 'ready');
  assert.equal(await connectAccount(auth, async () => false, assert.fail, 'test'), 'no_access');
  assert.equal(await connectAccount(auth, check, async () => 'code', 'reconnect'), 'no_access');
});

test('Firebase remembers successful checks across chats only for the same CLI account', async () => {
  let worker;
  const login = createFirebaseLogin(() => {
    worker = Object.assign(new EventEmitter(), { kill() {} });
    return worker;
  });
  const result = login('chat', 'my-project', 1000, true, 'test');
  worker.emit('message', { state: 'ready', email: 'user@example.com' });
  assert.equal(await result, 'ready');
  async function inspect(email) {
    const account = login.account();
    worker.emit('message', { state: 'configured', email, tokens: 'private' });
    return account;
  }
  const account = await inspect('user@example.com');
  assert.equal(account.last.project, 'my-project');
  assert.ok(account.last.checkedAt);
  assert.equal(account.tokens, undefined);
  assert.equal((await inspect('other@example.com')).last, null);
});

test('Firebase project picker follows pagination and returns only names and IDs', async () => {
  const { listProjects } = await import('../lib/firebase/projects.js');
  const pages = [
    { results: [{ projectId: 'my-project', displayName: 'Sample', extra: 'private' }], nextPageToken: 'next+' },
    { results: [{ projectId: 'another-project' }, { projectId: '../invalid' }] },
  ];
  const result = await listProjects('test', async (url, options) => {
    assert.equal(new URL(url).searchParams.get('pageToken'), pages.length === 2 ? null : 'next+');
    assert.equal(options.redirect, 'error');
    return { ok: true, json: async () => pages.shift() };
  });
  assert.deepEqual(result, [{ id: 'another-project', name: 'another-project' }, { id: 'my-project', name: 'Sample' }]);
  await assert.rejects(listProjects('test', async () => ({ ok: false })));
});

test('Firebase restores the verified project after restart without persisting credentials', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firebase-history-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'history.json');
  let worker;
  const create = () => createFirebaseLogin(() => {
    worker = Object.assign(new EventEmitter(), { kill() {} });
    return worker;
  }, undefined, file);
  const check = create()('chat', 'my-project', 1000, true, 'test');
  worker.emit('message', { state: 'ready', email: 'user@example.com', token: 'private' });
  assert.equal(await check, 'ready');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['checkedAt', 'email', 'project']);
  const restored = create();
  for (const email of ['user@example.com', 'other@example.com']) {
    const account = restored.account(true);
    worker.emit('message', { state: 'configured', email, projects: null });
    const data = await account;
    assert.equal(data.last?.project, email.startsWith('user') ? 'my-project' : undefined);
    assert.equal(data.email, email);
    assert.equal(data.projects, null);
  }
});

test('Firebase project listing is opt-in and owner-only', async () => {
  const { registerFirebaseRoutes } = await import('../lib/firebase/routes.js');
  const handlers = {};
  const calls = [];
  registerFirebaseRoutes({ get: (path, handler) => { handlers[path] = handler; }, put() {}, post() {} }, {
    login: { account: async include => { calls.push(include); return {}; } },
    isOwner: req => req.owner,
  });
  const call = (owner, projects) => handlers['/api/firebase/account']({ owner, query: { projects } }, {
    setHeader(name, value) { assert.equal(name, 'Cache-Control'); assert.equal(value, 'no-store'); },
    status(code) { return { json: () => code }; }, json: value => value,
  });
  assert.equal(await call(false, '1'), 403);
  await call(true);
  await call(true, '1');
  assert.deepEqual(calls, [false, true]);
});

test('Firebase defaults follow the calling project across chats and require explicit owner changes', async () => {
  const { registerFirebaseRoutes } = await import('../lib/firebase/routes.js');
  const { WIDGET_MCP_TOOLS } = await import('../lib/mcp/builtin/widget-tools.js');
  const folder = path.resolve('sample-folder');
  const sessions = Object.fromEntries(['first', 'second', 'third'].map(chatId =>
    [chatId, { chatId, workspaceFolder: folder, workspaceId: chatId === 'third' ? 'sample-b' : 'sample-a' }]));
  let project = 'my-project';
  const routes = {};
  const register = () => registerFirebaseRoutes({
    get: (url, fn) => { routes[url] = fn; }, put: (url, fn) => { routes[url] = fn; }, post() {},
  }, {
    getChat: id => sessions[id], isOwner: req => req.owner,
    login: { status: () => ({ state: 'idle' }), account: async () => ({ last: { project } }) },
  });
  register();
  const save = (chatId, value, previous = '', owner = true, expectedScope = `id:${sessions[chatId].workspaceId}`) =>
    routes['/api/firebase/binding/:chatId']({
      owner, method: 'PUT', params: { chatId }, body: { project: value, previous, expectedScope },
    }, { setHeader() {}, status(code) { return { json: () => code }; }, json: data => data.binding });
  const call = (name, id) => WIDGET_MCP_TOOLS.find(tool => tool.name === name).handler({}, { session: sessions[id] });
  const read = async id => (await call('firebase_project', id)).structuredContent.project_id;
  assert.equal(await save('first', project, '', false), 403);
  assert.equal(await save('first', project, '', true, '/unrelated'), 400);
  assert.equal(await save('first', 'other-project'), 409);
  assert.equal(await read('first'), null);
  assert.equal(await save('first', project), project);
  register();
  assert.equal(await read('second'), project);
  assert.equal(await read('third'), null);
  assert.equal((await call('firebase_login', 'third')).structuredContent.state, 'invalid_request');
  project = 'another-project';
  assert.equal(await save('third', project), project);
  assert.equal(await save('second', project), 409);
  assert.equal(await save('second', '', 'my-project'), '');
  assert.equal(await read('first'), null);
  assert.equal(await read('third'), project);
});
