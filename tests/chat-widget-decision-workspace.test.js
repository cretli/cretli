/**
 * The `decision` widget accepts any card of the calling chat's workspace (e.g. one raised by an
 * ephemeral Watcher orchestrator chat), refuses cards of another workspace, and never widens the
 * chat scope of `decision_request`.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { readDecisionInWorkspace, requestDecision } from '../lib/decisions/decision-request.js';
import { changeDecision, closeDecisionStores, getDecision } from '../lib/decisions/decision-store.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { createDecisionWidgetStateSync, describeDecisionWidgetLine } from '../lib/chat-widgets/types/decision.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import { CretliApiClient } from '../lib/remote-api-client.js';

after(closeDecisionStores);

const workspace = fs.mkdtempSync(path.join(dataDir, 'ws-'));
const otherWorkspace = fs.mkdtempSync(path.join(dataDir, 'ws-other-'));
const chatA = randomUUID();
const chatB = randomUUID();
const base = { title: 'Pick a port', idempotencyKey: 'port',
  options: [{ label: 'Use 3000', effect: 'Restart on 3000' }, { label: 'Keep 5173', effect: 'No change' }],
  recommended: 'option_1', why: 'Matches the proxy.' };
const store = createChatWidgetStore({ dataDir });
setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });
const handler = WIDGET_MCP_TOOLS[0].handler;

test('readDecisionInWorkspace: same workspace regardless of producer chat, other workspace OUT_OF_SCOPE', async () => {
  const { decision } = await requestDecision(dataDir, { ...base, workspaceFolder: workspace, chatId: chatA, idempotencyKey: 'read' });
  const read = await readDecisionInWorkspace(dataDir, { decisionId: decision.id, workspaceFolder: `${workspace}/` });
  assert.equal(read.decision.id, decision.id, 'a trailing slash still matches the workspace');
  assert.equal(read.pending, true);
  await assert.rejects(readDecisionInWorkspace(dataDir, { decisionId: decision.id, workspaceFolder: otherWorkspace }),
    (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
  await assert.rejects(readDecisionInWorkspace(dataDir, { decisionId: 'missing', workspaceFolder: workspace }),
    (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
  await assert.rejects(readDecisionInWorkspace(dataDir, { decisionId: decision.id, workspaceFolder: '' }),
    (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
});

test('widget_show from chat B shows a chat-A card of the same workspace; sync settles it once decided', async () => {
  const { decision } = await requestDecision(dataDir, { ...base, workspaceFolder: workspace, chatId: chatA });
  const client = createInProcessMcpClient({ harness: 'sdk', chatId: chatB, workspaceFolder: workspace });
  const session = { chatId: chatB, workspaceFolder: workspace };

  const result = await handler({ type: 'decision', props: { decision_id: decision.id } }, { session, client });
  const lines = result.content.map((/** @type {any} */ part) => part.text || '').join('\n').split('\n');
  assert.equal(lines[0], 'Chat widget decision (live)');
  assert.equal(lines[1], describeDecisionWidgetLine(decision, decision.id));
  const widgetId = lines[2].replace(/^cretli-widget id=/, '');
  const item = store.get(widgetId, chatB);
  assert.equal(item?.type, 'decision', 'the instance is stored for chat B');
  assert.equal((await getDecision(dataDir, decision.id)).status, 'pending', 'showing the widget never resolves the card');

  // decision_request keeps its chat scope: chat B cannot read/wait on chat A's card.
  await assert.rejects(client.decisionRequest({ decisionId: decision.id, workspaceFolder: workspace, chatId: chatB, waitMs: 0 }),
    (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');

  // GET /api/chat-widgets/:id settles the chat-B instance after the chat-A card is decided.
  /** @type {Record<string, Function>} */
  const routes = {};
  registerChatWidgetRoutes({ get(/** @type {string} */ route, /** @type {Function} */ fn) { routes[route] = fn; } }, {
    store, getSessionId: () => 'session',
    syncItem: createDecisionWidgetStateSync({ store, getDecision: (id) => getDecision(dataDir, id) }),
  });
  const read = async () => {
    /** @type {any} */
    const res = { statusCode: 200, body: null, status(/** @type {number} */ c) { this.statusCode = c; return this; }, json(/** @type {any} */ b) { this.body = b; return this; } };
    await routes['/api/chat-widgets/:id']({ params: { id: widgetId }, query: { chatId: chatB } }, res);
    return res.body.item.state;
  };
  assert.equal(await read(), 'live');
  const current = await getDecision(dataDir, decision.id);
  assert.ok(await changeDecision(dataDir, decision.id, current.revision, 'decided', { optionId: 'option_1', response: { text: '' }, decidedAt: new Date().toISOString() }));
  assert.equal(await read(), 'done');
  assert.equal(store.get(widgetId, chatB).state, 'done');
});

test('widget_show refuses a card of another workspace and stores no instance', async () => {
  const { decision } = await requestDecision(dataDir, { ...base, workspaceFolder: otherWorkspace, chatId: chatA, idempotencyKey: 'foreign' });
  const client = createInProcessMcpClient({ harness: 'sdk', chatId: chatB, workspaceFolder: workspace });
  const session = { chatId: chatB, workspaceFolder: workspace };
  const before = store.list(chatB).length;
  await assert.rejects(handler({ type: 'decision', props: { decision_id: decision.id } }, { session, client }),
    (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE' && /not in this workspace/.test(String(/** @type {any} */ (error).message)));
  await assert.rejects(handler({ type: 'decision', props: { decision_id: 'no-such-card' } }, { session, client }), /not in this workspace/);
  assert.equal(store.list(chatB).length, before, 'a refused card stores no instance');
});

test('remote client: decisionReadInWorkspace reads the workspace-scoped route and maps 404 to OUT_OF_SCOPE', async () => {
  /** @type {string[]} */
  const urls = [];
  const server = http.createServer((req, res) => {
    req.resume();
    urls.push(String(req.url));
    if (req.url === '/api/login') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'cr_session=t; Path=/' });
      return res.end(JSON.stringify({ ok: true, csrfToken: 'c' }));
    }
    if (String(req.url).startsWith('/api/decisions/dec-1?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, decision: { id: 'dec-1', status: 'pending' } }));
    }
    if (String(req.url).startsWith('/api/decisions/dec-malformed?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, items: [], decisions: [] }));
    }
    if (/^\/api\/decisions\/(history|metrics|policy)(\?|$)/.test(String(req.url))) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, items: [] }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, error: 'Decision not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const client = new CretliApiClient({ baseUrl: `http://127.0.0.1:${/** @type {any} */ (server.address()).port}`, password: 'good' });
  try {
    const read = await client.decisionReadInWorkspace({ decisionId: 'dec-1', workspaceFolder: '/ws' });
    assert.equal(read.decision.id, 'dec-1');
    assert.ok(urls.some((url) => url.startsWith('/api/decisions/dec-1?') && url.includes('workspaceFolder=%2Fws')));
    await assert.rejects(client.decisionReadInWorkspace({ decisionId: 'dec-2', workspaceFolder: '/ws' }),
      (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
    const dispatchCount = urls.length;
    const widgetCount = store.list(chatB).length;
    for (const decisionId of ['history', 'metrics', 'policy', '.', '..']) {
      await assert.rejects(client.decisionReadInWorkspace({ decisionId, workspaceFolder: '/ws' }),
        (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
      await assert.rejects(handler({ type: 'decision', props: { decision_id: decisionId } }, { session: { chatId: chatB, workspaceFolder: '/ws' }, client }),
        (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
    }
    assert.equal(urls.length, dispatchCount, 'reserved identifiers and dot segments never reach HTTP dispatch');
    assert.equal(store.list(chatB).length, widgetCount, 'reserved identifiers and dot segments never produce a widget');
    await assert.rejects(client.decisionReadInWorkspace({ decisionId: 'dec-malformed', workspaceFolder: '/ws' }),
      (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
    await assert.rejects(handler({ type: 'decision', props: { decision_id: 'dec-malformed' } }, { session: { chatId: chatB, workspaceFolder: '/ws' }, client }),
      (error) => /** @type {any} */ (error).code === 'OUT_OF_SCOPE');
    await assert.rejects(handler({ type: 'decision', props: { decision_id: 'dec-2' } }, { session: { chatId: chatB, workspaceFolder: '/ws' }, client }),
      /not in this workspace/);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
});
