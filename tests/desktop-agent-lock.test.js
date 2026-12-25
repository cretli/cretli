/**
 * Self-approval lock of an agent that controls the desktop (A6, A7, A13): HTTP, WebSocket and MCP,
 * on the real auth chain, the real WebSocket router and the real MCP routes. The lock state is driven
 * through the provider, the manager side is covered by tests/desktop-agent.test.js.
 */
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { isSeparateOwnerDevice } from '../lib/desktop/remote-owner.js';
import * as auth from '../lib/auth.js';
import { SPA_PANELS } from '../lib/spa-routes.js';
import {
  normalizeHttpPath, HTTP_LOCK_EXCEPTIONS, WS_FRAME_EXCEPTIONS, WS_CHAT_CONTROLLING_FRAMES, HTTP_READ_EXACT_ALLOWED, HTTP_READ_STATIC_PREFIXES, HTTP_API_READ_DENIED_EXACT, HTTP_API_READ_DENIED_PREFIX, classifyWsPath, WS_OPEN_EXCEPTIONS, MCP_ACTIVE_TOOL_EXCEPTIONS, MCP_RELEASING_TOOL_EXCEPTIONS,
  setDesktopLockProvider, desktopLockMiddleware, evaluateHttpRequest, evaluateWsFrame, evaluateWsOpen, evaluateMcpToolCall,
} from '../lib/desktop/agent-lock.js';
import { attachWebSocketHandlers, guardDesktopLockSocket } from '../lib/ws/ws-router.ts';
import { callContextTool, createMcpServer } from '../lib/mcp/mcp-service.js';
import { BUILTIN_CRETILI_SERVER_ID } from '../lib/mcp/mcp-config.js';
import { registerMcpRoutes } from '../lib/routes/mcp-routes.js';
import { registerExternalMcpRoutes } from '../lib/routes/mcp-external-routes.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { loadSettings } from '../lib/persist/settings.js';
import { encodeMcpToolName } from '../lib/mcp/mcp-tool-names.js';
import { mintMcpIntegrationToken } from '../lib/mcp/mcp-integration-token.js';
import { buildMcpRuntimeContext } from '../lib/mcp/mcp-session.js';
import { lookupMcpExecutionContext, rememberMcpExecutionContext } from '../lib/mcp/mcp-execution-registry.js';
import { noteChatRowsForOperatorIndex } from '../lib/operator/operator-run-chat-registry.js';
import { createExternalMcpClient } from '../lib/mcp/mcp-external-clients.js';
import { callExternalOperatorTool } from '../lib/mcp/mcp-external-operator-tools.js';
import { saveSettings } from '../lib/persist/settings.js';
import { createFixture } from './helpers/chrome-ext-fixture.js';

void ISOLATED_DATA_DIR;
const lockOf = (state, chatId = 'chat-1') => () => ({ state, chatId, consentId: 'consent-1', retryAfterMs: 1000 });
const setLock = (state, chatId) => setDesktopLockProvider(lockOf(state, chatId));
after(() => setDesktopLockProvider(null));

auth.setPassword('desktop-lock-test-password');
const sessionToken = auth.createSession();
const headers = { cookie: `cr_session=${sessionToken}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(sessionToken), 'content-type': 'application/json' };

// ---------------------------------------------------------------------------------------------
// Exception lists are pinned: widening one means changing this test.
// ---------------------------------------------------------------------------------------------
test('A7: the exact exception lists are pinned', () => {
  assert.deepEqual([...HTTP_LOCK_EXCEPTIONS], [
    'POST /api/desktop/agent/stop', 'POST /api/desktop/agent/pause', 'POST /api/desktop/agent/resume', 'POST /api/desktop/agent/takeover',
    'POST /api/desktop/frame', 'POST /api/desktop/displays', 'POST /api/login', 'POST /api/logout',
    'POST /api/mcp/bridge/call', 'POST /api/set-chat-title-from-agent', 'POST /api/set-chat-summary-from-agent', 'POST /mcp',
  ]);
  assert.deepEqual({ ...WS_OPEN_EXCEPTIONS }, { chat: '/ws-agent-sdk', desktop: '/ws-desktop', serverLogs: '/ws-server-logs', chromeExt: '/ws-chrome-ext' });
  assert.deepEqual(Object.fromEntries(Object.entries(WS_FRAME_EXCEPTIONS).map(([k, v]) => [k, [...v]])), {
    chat: ['ping'],
    desktop: ['ping', 'ack', 'hello'],
    serverLogs: ['ping'],
    chromeExt: ['auth', 'ping', 'extension.status', 'result', 'agent.state', 'download.begin', 'download.end'],
  });
  assert.deepEqual([...WS_CHAT_CONTROLLING_FRAMES], ['send', 'steer', 'cancel', 'queueRemove', 'queueMove', 'queueHold', 'queueSteer', 'queueForceSend']);
  assert.deepEqual([...HTTP_READ_EXACT_ALLOWED], ['/', '/login', '/favicon.ico', '/icon.svg', '/sandbox-proxy']);
  assert.deepEqual([...HTTP_READ_STATIC_PREFIXES], ['/dist/', '/harness-icons/', '/icons/']);
  assert.deepEqual([...HTTP_API_READ_DENIED_EXACT], ['/api/logout']);
  assert.deepEqual([...HTTP_API_READ_DENIED_PREFIX], ['/api/widget-authorize/']);
  assert.deepEqual([...MCP_ACTIVE_TOOL_EXCEPTIONS], ['desktop_status', 'desktop_release', 'desktop_screenshot', 'desktop_click', 'desktop_move', 'desktop_drag', 'desktop_scroll', 'desktop_type', 'desktop_key', 'desktop_pause']);
  assert.deepEqual([...MCP_RELEASING_TOOL_EXCEPTIONS], ['desktop_status', 'desktop_release']);
  // Nothing the agent could use to approve itself is listed.
  for (const name of ['opencodePermissionReply', 'opencodeQuestionReply', 'setSdkMode', 'agent.resumed', 'pair']) {
    for (const list of Object.values(WS_FRAME_EXCEPTIONS)) assert.ok(!list.includes(name), name);
  }
  for (const entry of HTTP_LOCK_EXCEPTIONS) assert.ok(!/oauth|decision|plan|policy|todo|consent|integrate|smart-merge/.test(entry), entry);
});

// ---------------------------------------------------------------------------------------------
// HTTP on the real auth chain (requireAuth -> lock middleware -> routes), A6 + A7
// ---------------------------------------------------------------------------------------------
async function startApp() {
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use(desktopLockMiddleware());
  const hits = [];
  const handler = (req, res) => { hits.push(`${req.method} ${req.path}`); res.json({ ok: true }); };
  // A route added by this test that is not on any list, inside and outside /api.
  app.post('/api/not-on-the-list', handler);
  app.post('/outside/api/not-on-the-list', handler);
  app.put('/api/not-on-the-list', handler);
  app.delete('/api/not-on-the-list', handler);
  app.get('/api/not-on-the-list', handler);
  const named = [
    ['POST', '/api/chat-widgets/w1/consent'], ['POST', '/api/decisions/d1/resolve'], ['POST', '/api/decisions/resolve-by-token'],
    ['POST', '/api/todos/t1/plan/approve'], ['POST', '/api/set-todo-from-agent'], ['POST', '/api/smart-merge-report-from-agent'],
    ['POST', '/api/integrate-batch/next'], ['POST', '/oauth/consent'], ['POST', '/oauth/token'], ['POST', '/oauth/register'],
    ['PUT', '/api/browser/policy'], ['POST', '/api/set-chat-pinned-url-from-agent'], ['POST', '/mcp/remote-control/heal'],
    ['POST', '/api/companion/pair'], ['POST', '/api/setup'],
  ];
  for (const [method, path] of named) app[method.toLowerCase()](path, handler);
  // Exceptions exist as routes too, so "not blocked" is observable as a 200.
  for (const entry of HTTP_LOCK_EXCEPTIONS) { const [method, path] = entry.split(' '); app[method.toLowerCase()](path, handler); }
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, hits, base, named, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('A6/A7: HTTP is refused with 423 in active and releasing, on any path and any auth kind; exceptions and reads pass', async () => {
  const app = await startApp();
  try {
    for (const state of ['active', 'releasing']) {
      setLock(state);
      app.hits.length = 0;
      const attempts = [
        ['POST', '/api/not-on-the-list'], ['PUT', '/api/not-on-the-list'], ['DELETE', '/api/not-on-the-list'],
        ['POST', '/outside/api/not-on-the-list'], ...app.named,
      ];
      for (const [method, path] of attempts) {
        // Human session (cookie + CSRF) and an unauthenticated caller of a public path both hit the same wall.
        for (const requestHeaders of [headers, { 'content-type': 'application/json' }]) {
          const res = await fetch(app.base + path, { method, headers: requestHeaders, body: '{}' });
          if (requestHeaders !== headers && res.status === 401) continue; // refused earlier for lack of a login: still not executed
          assert.equal(res.status, 423, `${state} ${method} ${path}`);
          const body = await res.json();
          assert.equal(body.error, 'desktop-agent-active');
          assert.ok(body.retryAfterMs > 0);
        }
      }
      assert.deepEqual(app.hits, [], `${state}: no handler ran`);
      // Reads and the listed exceptions go through.
      assert.equal((await fetch(app.base + '/api/not-on-the-list', { headers })).status, 200);
      for (const entry of HTTP_LOCK_EXCEPTIONS) {
        const [method, path] = entry.split(' ');
        assert.notEqual((await fetch(app.base + path, { method, headers, body: '{}' })).status, 423, entry);
      }
    }
    // Lifted: everything works again.
    setLock('inactive');
    app.hits.length = 0;
    assert.equal((await fetch(app.base + '/api/not-on-the-list', { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(app.base + '/outside/api/not-on-the-list', { method: 'POST', headers, body: '{}' })).status, 200);
    assert.equal((await fetch(app.base + '/oauth/consent', { method: 'POST', headers, body: '{}' })).status, 200);
  } finally { await app.close(); setLock('inactive'); }
});

test('HTTP evaluation is exact: no prefix or case tricks, trailing slash counts as the same path', () => {
  setLock('active');
  try {
    assert.equal(evaluateHttpRequest({ method: 'POST', path: '/api/desktop/agent/stop' }).blocked, false);
    assert.equal(evaluateHttpRequest({ method: 'POST', path: '/api/desktop/agent/stop/' }).blocked, false);
    // Express routes case-insensitively, so a case variant of an exception IS that exception.
    assert.equal(evaluateHttpRequest({ method: 'POST', path: '/API/DESKTOP/AGENT/STOP' }).blocked, false);
    for (const path of ['/api/desktop/agent/stopx', '/api/desktop/agent/stop/extra', '/api/desktop/agent', '/mcp/remote-control/heal', '/mcpx', '/api/logout/all']) {
      assert.equal(evaluateHttpRequest({ method: 'POST', path }).blocked, true, path);
    }
    // L1: reads are an explicit policy, not a blanket exemption.
    for (const path of ['/anything', '/oauth/authorize', '/.well-known/oauth-authorization-server', '/mcp', '/mcp/remote-control/heal', '/api/logout', '/api/widget-authorize/inst-1', '/widget-authorize/inst-1', '/apk/t/releases.json', '/distx/app.js', '/dist/../etc', '/harness-icons/../mcp', '/harness-iconsx/a.svg', '/chat/extra', '/settings/not-a-tab', '/chatx', '/embed/inst-1']) {
      for (const method of ['GET', 'HEAD', 'OPTIONS']) assert.equal(evaluateHttpRequest({ method, path }).blocked, true, `${method} ${path}`);
    }
    // A reload or deep link of a SPA view gets the same static shell as `/`; writes to those paths stay refused.
    for (const path of ['/index.html', ...SPA_PANELS.map((panel) => `/${panel}`), '/settings/watcher', '/chat/']) {
      assert.equal(evaluateHttpRequest({ method: 'GET', path }).blocked, false, path);
      assert.equal(evaluateHttpRequest({ method: 'POST', path }).blocked, true, `POST ${path}`);
    }
    for (const path of ['/', '/login', '/favicon.ico', '/icon.svg', '/harness-icons/claude.svg', '/icons/icon-192.png', '/dist/app/main.js', '/api/chats', '/api/desktop/agent/state']) assert.equal(evaluateHttpRequest({ method: 'GET', path }).blocked, false, path);
    assert.equal(evaluateHttpRequest({ method: 'PATCH', path: '/api/desktop/agent/stop' }).blocked, true);
  } finally { setLock('inactive'); }
});

// ---------------------------------------------------------------------------------------------
// WebSocket: open and frames on the real router, A6 + A7
// ---------------------------------------------------------------------------------------------
test('A6: a new task, terminal or agent PTY socket is closed without running its handler', async () => {
  const calls = [];
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  const ctx = {
    getCurrentCwd: () => process.cwd(), getCurrentWorkspaceFile: () => null,
    isSessionSyncEnabled: () => { calls.push('isSessionSyncEnabled'); return false; },
    terminalSessions: new Map(), agentSessions: new Map(), taskRuns: new Map(),
    loadCurrentTasks: () => { calls.push('loadCurrentTasks'); return { tasks: [] }; },
    loadTasksForWorkspace: () => { calls.push('loadTasksForWorkspace'); return { tasks: [] }; },
    buildTaskRunScopeSnapshot: () => ({ workspaceFile: '', cwd: '' }), isTaskRunInScope: () => true,
    randomSessionId: () => 'x', buildInteractivePtyEnv: () => ({}), setLastTerminalSessionId: () => {}, getLastTerminalSessionId: () => null,
    workspaceDirForAgent: () => process.cwd(), agentCmd: 'true', agentModel: '', dataDir: ISOLATED_DATA_DIR, frontHotFallbackEnabled: false,
    devBuildRunId: 'x', widgetChatAccessScope: () => true,
  };
  attachWebSocketHandlers(wss, ctx);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const open = (path) => new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { cookie: headers.cookie, origin: `http://127.0.0.1:${port}` } });
    const result = { frames: [], code: null };
    ws.on('message', (data) => result.frames.push(JSON.parse(String(data))));
    ws.on('close', (code) => { result.code = code; resolve(result); });
    ws.on('error', () => {});
  });
  try {
    for (const state of ['active', 'releasing']) {
      setLock(state);
      for (const path of ['/ws-task?task=build', '/ws', '/ws-agent', '/ws-agent?resume=abc', '/ws-page-bridge', '/ws-browser', '/ws-front-build', '/not-a-real-socket']) {
        const result = await open(path);
        assert.equal(result.code, 4423, `${state} ${path}`);
        assert.equal(result.frames[0]?.code, 'desktop-agent-active');
      }
      assert.deepEqual(calls, [], `${state}: no handler ran`);
      assert.equal(ctx.terminalSessions.size + ctx.agentSessions.size + ctx.taskRuns.size, 0);
    }
    assert.equal(evaluateWsOpen('/ws-agent-sdk').blocked, false);
    assert.equal(evaluateWsOpen('/ws-chrome-ext').blocked, false);
    // Lifted: the same socket gets past the lock gate (and is then handled by the normal auth boundary).
    setLock('inactive');
    const unlocked = await open('/ws-task?task=build');
    assert.notEqual(unlocked.code, 4423);
  } finally {
    setLock('inactive');
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** A socket stand-in that records what reached the handler and what was answered. */
function fakeSocket(chatId = 'chat-1', remoteOwner) {
  const sent = []; const reached = [];
  const ws = new (class extends (require('node:events').EventEmitter) {})();
  ws.readyState = 1;
  ws.send = (data) => sent.push(JSON.parse(data));
  ws._desktopLockChatId = chatId;
  guardDesktopLockSocket(ws, '/ws-agent-sdk', remoteOwner);
  ws.on('message', (data) => reached.push(JSON.parse(String(data))));
  return { ws, sent, reached };
}
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

test('A6/A7: chat socket frames follow the lock state at the moment they arrive, also on a socket opened before the consent', () => {
  const { ws, sent, reached } = fakeSocket();
  setLock('inactive');
  ws.emit('message', JSON.stringify({ type: 'setSdkMode', mode: 'agent' }), false);
  assert.equal(reached.length, 1, 'inactive: everything passes');
  for (const state of ['active', 'releasing']) {
    setLock(state);
    reached.length = 0; sent.length = 0;
    const refused = [
      { type: 'opencodePermissionReply', id: 'p1', decision: 'allow' }, { type: 'opencodeQuestionReply', id: 'q1', answer: 'yes' },
      { type: 'setSdkMode', mode: 'agent' }, { type: 'unknownFrame' }, { type: 'warmup' }, { notype: true },
    ];
    for (const frame of refused) ws.emit('message', JSON.stringify(frame), false);
    ws.emit('message', 'not json', false);
    ws.emit('message', Buffer.from([1, 2, 3]), true);
    assert.deepEqual(reached, [], state);
    assert.equal(sent.length, refused.length + 2);
    assert.ok(sent.every((frame) => frame.code === 'desktop-agent-active' && frame.type === 'error'));
    for (const type of [...WS_FRAME_EXCEPTIONS.chat, ...WS_CHAT_CONTROLLING_FRAMES]) ws.emit('message', JSON.stringify({ type, text: 'hi' }), false);
    assert.deepEqual(reached.map((f) => f.type), [...WS_FRAME_EXCEPTIONS.chat, ...WS_CHAT_CONTROLLING_FRAMES]);
  }
  setLock('inactive');
  assert.equal(evaluateWsFrame('/ws', { type: 'input' }).blocked, false);
  setLock('active');
  assert.equal(evaluateWsFrame('/ws', { type: 'input' }).blocked, true, 'a terminal socket opened earlier is silenced');
  assert.equal(evaluateWsFrame('/ws-task', null, { binary: true }).blocked, true);
  setLock('inactive');
});

test('A7: Chrome extension socket: agent.resumed and pair are refused during the lock; listed frames pass; lifted works', async () => {
  const fx = await createFixture();
  try {
    const client = await fx.pairedClient();
    setLock('active');
    client.json({ type: 'agent.state', stopped: true });
    client.json({ type: 'agent.resumed' });
    const refused = await client.next('error');
    assert.equal(refused.code, 'desktop-agent-active');
    assert.equal(refused.frame, 'agent.resumed');
    // A new pairing attempt on a fresh socket is refused too (the first frame is checked like any other).
    const pairing = fx.client();
    await pairing.open();
    const { OWNER } = await import('./helpers/chrome-ext-fixture.js');
    pairing.json({ type: 'pair', code: fx.store.createPairingCode(OWNER).code, extensionId: pairing.extensionId || undefined, label: 'x' });
    const pairError = await pairing.next('error');
    assert.equal(pairError.frame, 'pair');
    // `ping` is on the list.
    client.json({ type: 'ping' });
    assert.equal((await client.next('pong')).type, 'pong');
    // Lifted: a resume goes through again (no error frame, the socket still answers).
    setLock('inactive');
    client.json({ type: 'agent.resumed' });
    client.json({ type: 'ping' });
    assert.equal((await client.next('pong')).type, 'pong');
    await client.close();
  } finally { setLock('inactive'); await fx.close(); }
});

// ---------------------------------------------------------------------------------------------
// MCP (A13): direct callContextTool, the real bridge route and /mcp for external clients
// ---------------------------------------------------------------------------------------------
const interactive = (chatId = 'chat-1') => ({ chatId, harness: 'claude', workspaceFolder: process.cwd(), mode: 'agent' });
const BLOCKED_TOOLS = ['terminal_run', 'settings_set', 'decision_request', 'desktop_request', 'desktop_test', 'widget_show', 'todo_update', 'desktop_status_extra'];

test('A13: evaluateMcpToolCall allows only the exact desktop tools of the consenting chat on the built-in server', () => {
  setLock('active');
  const ok = { builtin: true, interactive: true, chatId: 'chat-1' };
  for (const tool of MCP_ACTIVE_TOOL_EXCEPTIONS) assert.equal(evaluateMcpToolCall({ ...ok, toolName: tool }).blocked, false, tool);
  for (const tool of BLOCKED_TOOLS) assert.equal(evaluateMcpToolCall({ ...ok, toolName: tool }).blocked, true, tool);
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'desktop_status', chatId: 'chat-2' }).blocked, true, 'foreign chat');
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'desktop_status', chatId: '' }).blocked, true, 'no chat');
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'desktop_status', builtin: false }).blocked, true, 'foreign server');
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'desktop_status', interactive: false }).blocked, true, 'not interactive');
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'desktop_status_' }).blocked, true, 'no prefix match');
  setLock('releasing');
  for (const tool of MCP_ACTIVE_TOOL_EXCEPTIONS) assert.equal(evaluateMcpToolCall({ ...ok, toolName: tool }).blocked, !MCP_RELEASING_TOOL_EXCEPTIONS.includes(tool), tool);
  setLock('inactive');
  assert.equal(evaluateMcpToolCall({ ...ok, toolName: 'terminal_run', chatId: 'whoever' }).blocked, false);
});

test('A13: direct callContextTool is refused in both states before any handler; ordinary permissions return when lifted', async () => {
  const before = JSON.stringify(loadSettings());
  const foreign = await createMcpServer({
    name: 'Cretli', enabled: true, harnesses: ['claude'], scope: 'all', transport: 'stdio', connection: { command: process.execPath, args: ['-e', ''] },
  }, loadMcpDocument().revision);
  for (const state of ['active', 'releasing']) {
    setLock(state);
    for (const tool of BLOCKED_TOOLS) {
      await assert.rejects(callContextTool(interactive(), BUILTIN_CRETILI_SERVER_ID, tool, { key: 'x', value: 'y' }), { code: 'desktop-agent-active' }, `${state} ${tool}`);
    }
    // Foreign chat, and a foreign server that has the very same tool name.
    await assert.rejects(callContextTool(interactive('chat-2'), BUILTIN_CRETILI_SERVER_ID, 'desktop_status', {}), { code: 'desktop-agent-active' });
    await assert.rejects(callContextTool(interactive(), foreign.server.id, 'desktop_status', {}), { code: 'desktop-agent-active' });
    await assert.rejects(callContextTool({ ...interactive(), watcher: true }, BUILTIN_CRETILI_SERVER_ID, 'desktop_status', {}), { code: 'desktop-agent-active' });
    await assert.rejects(callContextTool({ ...interactive(), delegation: true }, BUILTIN_CRETILI_SERVER_ID, 'desktop_status', {}), { code: 'desktop-agent-active' });
    if (state === 'releasing') await assert.rejects(callContextTool(interactive(), BUILTIN_CRETILI_SERVER_ID, 'desktop_screenshot', {}), { code: 'desktop-agent-active' });
  }
  assert.equal(JSON.stringify(loadSettings()), before, 'no setting changed');
  // An exact exception of the consenting chat gets past the lock (the tool itself arrives in stage 2).
  setLock('active');
  const passed = await callContextTool(interactive(), BUILTIN_CRETILI_SERVER_ID, 'desktop_status', {}).then((r) => r, (e) => e);
  assert.notEqual(passed?.code, 'desktop-agent-active');
  // Lifted: a harmless ordinary tool works again, for any chat.
  setLock('inactive');
  const after = await callContextTool(interactive('chat-9'), BUILTIN_CRETILI_SERVER_ID, 'settings_get', {}).then((r) => r, (e) => e);
  assert.notEqual(after?.code, 'desktop-agent-active');
  assert.notEqual(after?.denied, true);
});

test('A13: the real bridge route answers 423 for every tool outside the list and runs the lock check for allowed names', async () => {
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use(desktopLockMiddleware());
  registerMcpRoutes(app);
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const session = (chatId) => {
    noteChatRowsForOperatorIndex({ id: chatId });
    const room = { sessionKey: `sess-${chatId}`, chatId, cwd: process.cwd(), transport: 'claude' };
    const chat = { id: chatId, cursorSessionId: room.sessionKey, workspaceFolder: process.cwd(), agentTransport: 'claude' };
    const runtime = buildMcpRuntimeContext({ chat, room, harness: 'claude', mode: 'agent' });
    rememberMcpExecutionContext(runtime);
    return mintMcpIntegrationToken({ ...runtime, incarnation: lookupMcpExecutionContext(runtime).incarnation });
  };
  const call = async (token, tool) => {
    const res = await fetch(`${base}/api/mcp/bridge/call`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, tool), arguments: { key: 'x', value: 'y' } }),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  };
  const before = JSON.stringify(loadSettings());
  try {
    const own = session('chat-1'); const foreign = session('chat-2');
    for (const state of ['active', 'releasing']) {
      setLock(state);
      for (const tool of BLOCKED_TOOLS) {
        const result = await call(own, tool);
        assert.equal(result.status, 423, `${state} ${tool}`);
        assert.equal(result.body.code, 'desktop-agent-active');
      }
      assert.equal((await call(foreign, 'desktop_status')).status, 423, 'foreign chat with a valid token');
    }
    assert.equal(JSON.stringify(loadSettings()), before);
    setLock('active');
    assert.notEqual((await call(own, 'desktop_status')).status, 423, 'the consenting chat reaches the exact list');
    setLock('inactive');
    assert.notEqual((await call(foreign, 'settings_get')).status, 423);
  } finally { setLock('inactive'); await new Promise((resolve) => server.close(resolve)); }
});

test('A13/A6: every external /mcp tool call is refused during the lock (operator and plain); transport and listing work; lifted works', async () => {
  saveSettings({ externalMcpEnabled: true });
  const app = express();
  app.use(express.json());
  app.use(desktopLockMiddleware());
  registerExternalMcpRoutes(app, { managedRenewal: false });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (token, method, params = {}) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  try {
    const plain = createExternalMcpClient({ name: 'plain', workspaceFolder: process.cwd(), mode: 'agent' });
    const operator = createExternalMcpClient({ name: 'operator', workspaceFolder: process.cwd(), mode: 'operator' });
    for (const state of ['active', 'releasing']) {
      setLock(state);
      for (const [token, tools] of [[plain.token, ['settings_get', 'todo_list', 'terminal_run']], [operator.token, ['operator_plan_approve', 'operator_handoff', 'todo_list']]]) {
        const listed = await post(token, 'tools/list');
        assert.equal(listed.status, 200, `${state}: listing is transport, not an operation`);
        for (const tool of tools) {
          const result = await post(token, 'tools/call', { name: tool, arguments: {} });
          const text = JSON.stringify(result.body);
          assert.match(text, /desktop-agent-active/, `${state} ${tool}: ${text}`);
          assert.ok(result.body?.error || result.body?.result?.isError, `${state} ${tool}`);
        }
      }
      // The operator tool layer refuses on its own as well (no read exception).
      const direct = await callExternalOperatorTool({ mode: 'operator', id: 'c', name: 'n', workspaceFolder: process.cwd(), sessionId: 's' }, 'operator_handoff', {});
      assert.equal(direct.isError, true);
      assert.match(direct.content[0].text, /desktop-agent-active/);
    }
    setLock('inactive');
    const ok = await post(plain.token, 'tools/call', { name: 'fleet_summary', arguments: {} });
    assert.doesNotMatch(JSON.stringify(ok.body), /desktop-agent-active/);
  } finally { setLock('inactive'); await new Promise((resolve) => server.close(resolve)); }
});

test('O3/N2: send/steer/queue frames pass only on the controlling chat socket; mode only when it equals the chat mode', async () => {
  const { addChatAsync } = await import('../lib/persist/chats-persist.js');
  const chat = await addChatAsync('lock-mode-test', 'Mode', '', process.cwd(), 'auto');
  const other = await addChatAsync('lock-mode-other', 'Other', '', process.cwd(), 'auto');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  for (const state of ['active', 'releasing']) {
    setLock(state, chat.id);
    const own = fakeSocket(chat.id); const foreign = fakeSocket(other.id); const unrouted = fakeSocket('');
    const remote = fakeSocket(other.id, () => true);
    remote.ws.emit('message', JSON.stringify({ type: 'send', mode: 'agent' }), false);
    remote.ws.emit('message', JSON.stringify({ type: 'send', mode: 'plan' }), false);
    const chatMode = 'agent';
    for (const type of WS_CHAT_CONTROLLING_FRAMES) {
      // The exact shape of the UI: it always attaches the chat's own mode.
      own.ws.emit('message', JSON.stringify({ type, text: 'hi' }), false);
      own.ws.emit('message', JSON.stringify({ type, text: 'hi', mode: chatMode }), false);
      own.ws.emit('message', JSON.stringify({ type, text: 'hi', mode: 'AGENT ' }), false);
      own.ws.emit('message', JSON.stringify({ type, text: 'hi', mode: 'plan' }), false);
      own.ws.emit('message', JSON.stringify({ type, text: 'hi', mode: 'ask' }), false);
      foreign.ws.emit('message', JSON.stringify({ type, text: 'hi', mode: chatMode }), false);
      unrouted.ws.emit('message', JSON.stringify({ type, text: 'hi' }), false);
    }
    await settle();
    assert.deepEqual(remote.reached, [{ type: 'send', mode: 'agent' }]);
    assert.equal(own.reached.length, WS_CHAT_CONTROLLING_FRAMES.length * 3, `${state}: no mode, same mode (also normalised) pass`);
    assert.ok(own.reached.every((frame) => !frame.mode || frame.mode.trim().toLowerCase() === 'agent'), 'a differing mode never reaches the handler');
    assert.equal(own.sent.filter((f) => f.code === 'desktop-agent-active').length, WS_CHAT_CONTROLLING_FRAMES.length * 2, 'differing modes are answered with an error frame');
    assert.deepEqual(foreign.reached, [], 'a foreign chat socket is not exempt, with or without mode');
    assert.deepEqual(unrouted.reached, [], 'a socket not yet routed to a chat is not exempt');
    foreign.ws.emit('message', JSON.stringify({ type: 'ping' }), false);
    assert.equal(foreign.reached.length, 1, 'ping stays a read for any chat');
    // Order is kept: a cancel queued behind a mode check does not overtake the prompt.
    const ordered = fakeSocket(chat.id);
    ordered.ws.emit('message', JSON.stringify({ type: 'send', text: 'a', mode: 'agent' }), false);
    ordered.ws.emit('message', JSON.stringify({ type: 'cancel' }), false);
    await settle();
    assert.deepEqual(ordered.reached.map((f) => f.type), ['send', 'cancel']);
    // The lock lifting while the check runs lets everything through (state read after the await).
  }
  setLock('inactive');
});

test('L2: WebSocket paths match exactly, a foreign prefix does not become the chat route', () => {
  setLock('active');
  try {
    assert.equal(classifyWsPath('/ws-agent-sdk'), 'chat');
    for (const path of ['/untrusted/ws-agent-sdk', '/x/ws-chrome-ext', '/ws-agent-sdk/extra', '/ws-desktop2', '/a/ws-server-logs']) {
      assert.equal(classifyWsPath(path), '', path);
      assert.equal(evaluateWsOpen(path).blocked, true, path);
      assert.equal(evaluateWsFrame(path, { type: 'ping' }).blocked, true, path);
    }
  } finally { setLock('inactive'); }
});

test('O4: in-process Cursor SDK tools and widget tools are refused during the lock', async () => {
  const { denyCustomToolsForOperatorRuns } = await import('../lib/sdk/cursor-agent-sdk-ws.ts');
  const { createBuiltinWidgetToolRunner } = await import('../lib/chat-widgets/custom/tool-runner.js');
  const calls = [];
  const tools = denyCustomToolsForOperatorRuns('sess-lock', {
    browser_open: { execute: async () => { calls.push('browser_open'); return 'opened'; } },
    chat_pin_url: { execute: async () => { calls.push('chat_pin_url'); return 'pinned'; } },
  });
  const runner = createBuiltinWidgetToolRunner({ getChat: async () => { calls.push('getChat'); return null; }, isRegisteredFolder: () => true });
  for (const state of ['active', 'releasing']) {
    setLock(state);
    await assert.rejects(tools.browser_open.execute({ url: 'http://127.0.0.1:1/' }), { code: 'desktop-agent-active' });
    await assert.rejects(tools.chat_pin_url.execute({}), { code: 'desktop-agent-active' });
    await assert.rejects(runner.run({ chatId: 'chat-1', name: 'todo_list', args: {}, mode: 'agent' }), { code: 'desktop-agent-active' });
  }
  assert.deepEqual(calls, [], 'no tool body ran');
  setLock('inactive');
  assert.equal(await tools.browser_open.execute({}), 'opened');
  assert.deepEqual(calls, ['browser_open']);
});

test('R1A1-F1: case, slash and encoding variants cannot slip past the denials (HTTP and WebSocket paths)', () => {
  setLock('active');
  try {
    const denied = [
      '/api/Widget-authorize/x', '/API/widget-authorize/x', '//api/widget-authorize/x', '/api//widget-authorize/x', '/api/widget-authorize/x/',
      '/api/widget%2Dauthorize/x', '/api/widget-authorize%2Fx', '/api/widget-authorize%2fx', '/api/%77idget-authorize/x', '/api/widget-authorize/../logout',
      '/api/./widget-authorize/x', '/api/%2e%2e/widget-authorize/x', '/api/widget-authorize%5cx', '/api/widget-authorize/%00', '/api/widget-authorize/%zz',
      '/api/Logout', '/API/LOGOUT', '/api//logout', '/api/logout/', '/api/%6Cogout', '/api/log%6Fut', '/OAUTH/Authorize', '/.WELL-KNOWN/oauth-authorization-server', '/Mcp',
    ];
    for (const method of ['GET', 'HEAD', 'OPTIONS']) {
      for (const path of denied) assert.equal(evaluateHttpRequest({ method, path }).blocked, true, `${method} ${path}`);
    }
    for (const path of ['/API/Chats', '//api/chats', '/api/%63hats']) assert.equal(evaluateHttpRequest({ method: 'GET', path }).blocked, false, path);
    assert.equal(normalizeHttpPath('/Api//Foo/%7e/'), '/api/foo/%7E'.toLowerCase().replace('%7e', '~'));
    assert.equal(normalizeHttpPath('/a/%2Fb'), null);
    // WebSocket paths: only the canonical spelling is an exception (the router itself is case-sensitive and falls through to the terminal).
    for (const path of ['/WS-AGENT-SDK', '/ws-agent-sdk/', '//ws-agent-sdk', '/ws-agent-sdk%2F', '/ws%2Dagent-sdk', '/Ws-Chrome-Ext', '/ws-Desktop']) {
      assert.equal(classifyWsPath(path), '', path);
      assert.equal(evaluateWsOpen(path).blocked, true, path);
    }
  } finally { setLock('inactive'); }
});

test('Direct owner device can answer decisions, attach files and chat during control', () => {
  const socket = { remoteAddress: '::ffff:100.123.45.67', localAddress: '100.123.45.68' };
  const request = { socket, headers, method: 'POST' };
  const middleware = desktopLockMiddleware(isSeparateOwnerDevice);
  const status = (path, overrides = {}) => {
    const req = { ...request, path, ...overrides };
    const res = { status: code => ({ json: () => code }) };
    return auth.requireAuth(req, res, () => middleware(req, res, () => 200));
  };
  const decision = '/api/decisions/12345678-1234-1234-1234-123456789abc';
  const chat = fakeSocket('another', () => isSeparateOwnerDevice(request));
  try {
    for (const state of ['active', 'releasing']) {
      setLock(state);
      for (const path of [decision, decision + '/dismiss', '/api/upload-file', '/api/upload-screenshot', '/api/upload-video', '/api/chats']) {
        assert.equal(status(path), 200);
        assert.equal(status(path, { socket: { remoteAddress: '::1' } }), 423);
        assert.equal(status(path, { socket: { ...socket, remoteAddress: socket.localAddress } }), 423);
        assert.equal(status(path, { headers: { ...headers, 'x-forwarded-for': '127.0.0.1' } }), 423);
        assert.equal(status(path, { headers: {} }), 401);
        assert.equal(status(path, { headers: { cookie: headers.cookie } }), 403);
        for (const token of [auth.createSession({ agentSession: true }), auth.createSession({ browserPreview: true })]) {
          assert.equal(status(path, { headers: { cookie: 'cr_session=' + token, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token) } }), 423);
        }
      }
      for (const path of ['/api/decisions/resolve-by-token', '/api/decisions/request', '/api/settings', '/api/chat-widgets/w1/consent']) {
        assert.equal(status(path), 423);
      }
      chat.ws.emit('message', JSON.stringify({ type: 'send' }), false);
      chat.ws.emit('message', JSON.stringify({ type: 'opencodePermissionReply' }), false);
    }
    assert.deepEqual(chat.reached.map(frame => frame.type), ['send', 'send']);
    setDesktopLockProvider(() => { throw new Error('unavailable'); });
    assert.equal(status(decision), 423);
  } finally { setLock('inactive'); }
});
