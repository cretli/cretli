// Per-tool attribution of POST /api/mcp/bridge/call (loop blocks and latency histogram)
// and the latency budget of the heaviest builtin read tools on a synthetic dataset.
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import {
  labelRequestPerformance,
  loopBlocks,
  performanceMiddleware,
  startLoopBlockAttribution,
  summarizeLoopBlocksByDetail,
} from '../lib/server-health/loop-blocks.js';
import { createRouteHistogram, routeHistogram, toolHistogram } from '../lib/server-health/route-histogram.js';
import { createServerMetrics } from '../lib/server-health/server-metrics.js';
import { saveChatsAsync, addChatAsync, getChatsReadStats } from '../lib/persist/chats-persist.js';
import { bridgeToolPerfLabel, registerMcpRoutes } from '../lib/routes/mcp-routes.js';
import { mintMcpIntegrationToken } from '../lib/mcp/mcp-integration-token.js';
import { lookupMcpExecutionContext, rememberMcpExecutionContext, resetMcpExecutionRegistryForTests } from '../lib/mcp/mcp-execution-registry.js';
import { buildMcpRuntimeContext } from '../lib/mcp/mcp-session.js';
import { encodeMcpToolName } from '../lib/mcp/mcp-tool-names.js';
import { resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { BUILTIN_CRETILI_SERVER_ID } from '../lib/mcp/mcp-config.js';
import { callContextTool } from '../lib/mcp/mcp-service.js';
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import { memoForChatRows, peekMcpChatRows } from '../lib/mcp/mcp-chat-rows.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { requireAuth, setPassword } from '../lib/auth.js';
import { BRIDGE_LABEL_EXTERNAL_OVERFLOW, BRIDGE_LABEL_UNKNOWN, DEFAULT_EXTERNAL_LABEL_CAP, createBridgeToolLabeler } from '../lib/mcp/bridge-perf-label.js';
import { PERF_DETAIL_CAP, PERF_DETAIL_OVERFLOW, createDetailAdmission } from '../lib/server-health/loop-blocks.js';
import { budgetMs } from './helpers/time-budget.js';

const spin = (ms) => { const end = performance.now() + ms; while (performance.now() < end) { /* synthetic load */ } };
const pct = (values, p) => [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)];

setPassword('test-password-123');
resetMcpExecutionRegistryForTests();
await resetMcpRuntimeForTests();
setBuiltinMcpRuntimeDeps({ dataDir: ISOLATED_DATA_DIR, taskRuns: new Map(), loadTasksForWorkspace: () => ({ tasks: [] }), workspaceDirForAgent: () => '' });

// Synthetic dataset: CHATS chats over 4 workspaces and TODOS todos in the calling workspace.
const CHATS = 20_000;
const TODOS = 2_000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-bridge-perf-'));
const folders = [0, 1, 2, 3].map((w) => { const dir = path.join(root, `ws-${w}`); fs.mkdirSync(dir); return dir; });
const workspace = folders[0];
const iso = (i) => new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString();
const chatId = (i) => `c0c0c0c0-0000-4000-8000-${String(i).padStart(12, '0')}`;
const todoId = (i) => `d0d0d0d0-0000-4000-8000-${String(i).padStart(12, '0')}`;
const chats = Array.from({ length: CHATS }, (_, i) => ({
  id: chatId(i), title: `Synthetic chat ${i}`, cursorSessionId: `sess-${i}`, agentTransport: 'sdk',
  workspaceFolder: folders[i % folders.length], createdAt: iso(i), updatedAt: iso(i + 3),
  ...(i % 4 === 0 && i < TODOS * 4 ? { todoId: todoId(i / 4) } : {}),
  ...(i % 7 === 0 ? { archivedAt: iso(i + 5) } : {}),
}));
await saveChatsAsync(chats);
{
  const items = Array.from({ length: TODOS }, (_, i) => ({
    id: todoId(i), title: `Synthetic todo ${i}`, body: 'x'.repeat(200), status: ['done', 'ready', 'idea', 'done'][i % 4],
    parentId: i >= 40 && i % 5 !== 0 ? todoId(i - (i % 5)) : '', siblingIndex: i, createdAt: iso(i), updatedAt: iso(i + 1),
  }));
  const todosDir = path.join(ISOLATED_DATA_DIR, 'todos');
  fs.mkdirSync(todosDir, { recursive: true });
  fs.writeFileSync(path.join(todosDir, `${createHash('sha256').update(workspace, 'utf8').digest('hex')}.json`),
    JSON.stringify({ version: 1, updatedAt: iso(0), items, idempotency: {} }));
}

const chat = chats[0];
const room = { sessionKey: chat.cursorSessionId, chatId: chat.id, cwd: workspace, sdkMode: 'agent', transport: 'sdk' };
const runtime = buildMcpRuntimeContext({ chat, room, harness: 'sdk', mode: 'agent' });
rememberMcpExecutionContext(runtime);
const token = mintMcpIntegrationToken({ ...runtime, incarnation: lookupMcpExecutionContext(runtime).incarnation });

startLoopBlockAttribution();
const app = express();
// Same order as server.js: attribution and histogram first, then body parsing and auth.
app.use(performanceMiddleware);
app.use(routeHistogram.middleware());
app.use(express.json());
app.use((req, res, next) => requireAuth(req, res, next));
registerMcpRoutes(app);
app.post('/synthetic/blocking', async (req, res) => {
  labelRequestPerformance(req, req.body?.tool);
  await new Promise((resolve) => setImmediate(resolve));
  spin(260);
  res.json({ ok: true });
});
const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
const base = `http://127.0.0.1:${server.address().port}`;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
  removeIsolatedDataDir();
});

async function callBridge(tool, args = {}) {
  const res = await fetch(`${base}/api/mcp/bridge/call`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, tool), arguments: args }),
  });
  return { status: res.status, json: await res.json() };
}

test('bridge tool labels: builtin name, external server/tool, bounded', () => {
  assert.equal(bridgeToolPerfLabel(encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, 'todo_list')), 'todo_list');
  assert.equal(bridgeToolPerfLabel('mcp__cretli_abcdef123456__search'), 'cretli_abcdef123456/search');
  assert.equal(bridgeToolPerfLabel(''), '');
});

test('unknown builtin-looking names map to the bounded fallback', () => {
  assert.equal(bridgeToolPerfLabel(encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, 'not_a_real_tool_xyz')), BRIDGE_LABEL_UNKNOWN);
  assert.equal(bridgeToolPerfLabel('cretli_builtincretl__made_up_42'), BRIDGE_LABEL_UNKNOWN);
  assert.equal(bridgeToolPerfLabel('weird name!!'), BRIDGE_LABEL_UNKNOWN);
  assert.equal(bridgeToolPerfLabel('todo_show'), 'todo_show');
});

test('a flood of unique external tool names stays within the label cap', () => {
  const labeler = createBridgeToolLabeler({ builtinRuntimeName: 'cretli_builtincretl', builtinNames: () => ['todo_list', 'todo_show'] });
  const labels = new Set();
  let overflow = 0;
  for (let i = 0; i < 1000; i += 1) {
    const label = labeler.label(`mcp__cretli_ext${i % 7}__tool_${i}`);
    labels.add(label);
    if (label === BRIDGE_LABEL_EXTERNAL_OVERFLOW) overflow += 1;
  }
  assert.equal(labeler.externalLabelCount(), DEFAULT_EXTERNAL_LABEL_CAP);
  assert.equal(labels.size, DEFAULT_EXTERNAL_LABEL_CAP + 1, 'cap distinct labels plus the overflow bucket');
  assert.equal(overflow, 1000 - DEFAULT_EXTERNAL_LABEL_CAP);
  // Admitted external labels stay stable; builtin names are unaffected by the flood.
  assert.equal(labeler.label('mcp__cretli_ext0__tool_0'), 'cretli_ext0/tool_0');
  assert.equal(labeler.label('mcp__cretli_builtincretl__todo_list'), 'todo_list');
  assert.equal(labeler.label('mcp__cretli_builtincretl__bogus'), BRIDGE_LABEL_UNKNOWN);
});

test('builtin tool rows are not evicted by an external label flood', () => {
  const h = createRouteHistogram({ maxRoutes: 260 });
  const route = (label) => `POST /api/mcp/bridge/call:${label}`;
  h.record(route(bridgeToolPerfLabel(encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, 'todo_list'))), 10);
  for (let i = 0; i < 1000; i += 1) {
    h.record(route(bridgeToolPerfLabel(`mcp__cretli_flood${i}__tool_${i}`)), 5);
  }
  h.record(route(bridgeToolPerfLabel(encodeMcpToolName(BUILTIN_CRETILI_SERVER_ID, 'todo_show'))), 10);
  const rows = h.snapshot({ top: 1000 });
  assert.ok(rows.length <= DEFAULT_EXTERNAL_LABEL_CAP + 3, `rows: ${rows.length}`);
  assert.ok(rows.some((row) => row.route === route('todo_list')));
  // A builtin tool first seen after the flood still gets its own row, not 'other'.
  assert.ok(rows.some((row) => row.route === route('todo_show')));
  assert.equal(rows.some((row) => row.route === 'other'), false);
  assert.ok(rows.some((row) => row.route === route(BRIDGE_LABEL_EXTERNAL_OVERFLOW)));
});

test('detail admission is capped with an overflow label', () => {
  const admit = createDetailAdmission();
  assert.equal(admit('todo_list'), 'todo_list');
  let last = '';
  for (let i = 0; i < PERF_DETAIL_CAP + 50; i += 1) last = admit(`synthetic_detail_${i}`);
  assert.equal(last, PERF_DETAIL_OVERFLOW);
  // Labels admitted before the flood keep their own identity.
  assert.equal(admit('todo_list'), 'todo_list');
});

test('bridge call latency is recorded per MCP tool in the tool histogram', async () => {
  const listed = await callBridge('todo_list', { limit: 5 });
  assert.equal(listed.status, 200);
  assert.equal(listed.json.ok, true, JSON.stringify(listed.json).slice(0, 300));
  await callBridge('chat_list', { limit: 5 });
  // `finish` fires after the response is flushed; give it one turn.
  await new Promise((resolve) => setImmediate(resolve));
  const rows = toolHistogram.snapshot({ top: 50 });
  const todoRow = rows.find((row) => row.route === 'POST /api/mcp/bridge/call:todo_list');
  assert.ok(todoRow, `tool row missing: ${rows.map((row) => row.route).join(', ')}`);
  assert.equal(todoRow.windows['1m'].count >= 1, true);
  assert.equal(todoRow.interactive, true);
  assert.ok(rows.some((row) => row.route === 'POST /api/mcp/bridge/call:chat_list'));
  // The shared route row still exists (panel totals are unchanged).
  assert.ok(routeHistogram.snapshot({ top: 50 }).some((row) => row.route === 'POST /api/mcp/bridge/call'));
  // The server metrics payload (operator_server_status / Performance panel) carries the tool rows.
  const metrics = createServerMetrics().snapshot();
  assert.ok(metrics.tools.some((row) => row.route === 'POST /api/mcp/bridge/call:todo_list'));
  assert.ok(Array.isArray(metrics.loop_blocks_by_tool));
});

test('delegation_wait tool rows are long polls, not interactive', () => {
  const h = createRouteHistogram();
  h.record('POST /api/mcp/bridge/call:delegation_wait', 25_000);
  h.record('POST /api/mcp/bridge/call:todo_show', 20);
  const rows = h.snapshot();
  assert.equal(rows.find((row) => row.route.endsWith(':delegation_wait')).interactive, false);
  assert.equal(rows.find((row) => row.route.endsWith(':todo_show')).interactive, true);
});

test('loop blocks inside a labelled request carry the tool name, also after an await', async () => {
  const res = await fetch(`${base}/synthetic/blocking`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: 'heavy_tool' }),
  });
  assert.equal(res.status, 200);
  const recent = loopBlocks.snapshot().recent;
  assert.ok(recent.some((b) => b.attribution === 'POST /synthetic/blocking:heavy_tool' && b.durationMs >= 250),
    recent.map((b) => b.attribution).join(', '));
  const top = summarizeLoopBlocksByDetail(recent, { prefix: 'POST /synthetic/blocking:' });
  assert.equal(top[0].label, 'heavy_tool');
  assert.ok(top[0].totalMs >= 250);
});

test('summarizeLoopBlocksByDetail ranks tools by total blocked time', () => {
  const p = 'POST /api/mcp/bridge/call:';
  const top = summarizeLoopBlocksByDetail([
    { attribution: `${p}todo_list`, durationMs: 300 },
    { attribution: `${p}todo_list`, durationMs: 400 },
    { attribution: `${p}chat_show`, durationMs: 500 },
    { attribution: 'Watcher tick', durationMs: 9000 },
  ]);
  assert.deepEqual(top.map((row) => [row.label, row.count, row.totalMs, row.maxMs]), [['todo_list', 2, 700, 400], ['chat_show', 1, 500, 500]]);
});

test('chat rows are shared and memoized until the chat store changes', async () => {
  const first = await peekMcpChatRows();
  const again = await peekMcpChatRows();
  assert.equal(first, again, 'same non-archived array while the store is unchanged');
  assert.equal(first.some((row) => row.archivedAt), false);
  let builds = 0;
  memoForChatRows(first, 'k', () => { builds += 1; return 1; });
  memoForChatRows(first, 'k', () => { builds += 1; return 1; });
  assert.equal(builds, 1);
  const added = await addChatAsync('memo-sess', 'Memo chat', null, workspace, 'm', { agentTransport: 'sdk' });
  const fresh = await peekMcpChatRows();
  assert.notEqual(fresh, first, 'a write hands out a new list');
  assert.ok(fresh.some((row) => row.id === added.id));
  const client = createInProcessMcpClient(runtime);
  const listed = await client.listChats({ includeArchived: true });
  assert.ok(listed.length > fresh.length);
});

test('heavy read tools stay under the latency budget on 20k chats / 2k todos', async () => {
  const scenarios = [
    ['todo_list', {}],
    ['todo_list', { status: 'ready', limit: 50 }],
    ['todo_show', { todo_id: todoId(45) }],
    ['todo_next_ready', {}],
    ['chat_list', {}],
    ['chat_show', { chat: chat.id }],
    ['chat_history', { chat: chat.id }],
  ];
  const report = [];
  const copiesBefore = getChatsReadStats().listCopies;
  for (const [tool, args] of scenarios) {
    const samples = [];
    for (let i = 0; i < 12; i += 1) {
      const started = performance.now();
      const result = await callContextTool(runtime, BUILTIN_CRETILI_SERVER_ID, tool, args);
      JSON.stringify(result);
      samples.push(performance.now() - started);
      assert.notEqual(result?.ok, false, `${tool}: ${result?.error}`);
    }
    report.push([tool, JSON.stringify(args), Math.round(pct(samples, 0.95))]);
  }
  // Read tools use the shared rows: no per-call copy of the whole chat store.
  assert.equal(getChatsReadStats().listCopies, copiesBefore);
  for (const [tool, args, p95] of report) {
    assert.ok(p95 < budgetMs(200), `${tool} ${args}: p95 ${p95} ms >= 200 ms`);
  }
});
