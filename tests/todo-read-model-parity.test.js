import './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { registerAppRoutes } from '../lib/register-app-routes.js';
import { createSession, AUTH_COOKIE_NAME } from '../lib/auth.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createInProcessMcpClient } from '../lib/mcp/mcp-inprocess-client.js';
import {
  TODO_MCP_TOOLS,
  readTodoListLegacy,
  todoToolsTestHooks,
  readTodoShowLegacy,
} from '../lib/mcp/builtin/todo-tools.js';
import { listReadyTodoLeaves } from '../lib/todo-tree.js';
import { assessParallelRunModeForSiblings } from '../lib/todo-parallel-scope.js';
import { fingerprintTodoMaterial } from '../lib/todo-integration-proof.js';
import { FEEDBACK_ROOT_MARKER } from '../lib/feedback-marker.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { getTodoRepository } from '../lib/persist/todo-repository.js';
import { createStorageWorkerHost } from '../lib/storage/worker-host.js';
import { createTodosStore } from '../lib/storage/todos-store.js';
import { createSqliteTodosBackend } from '../lib/persist/todos-backend-sqlite.js';
import { deleteTodo, listTodos, setTodosBackend, updateTodo } from '../lib/persist/todos-store.js';
import { attachTodoReviewReadModels } from '../lib/todo-review-read.js';
import { collectTodoWidgetRows } from '../lib/chat-widgets/cross-workspace.js';
import { TODO_WIDGET_PLAN_PREVIEW_CHARS } from '../lib/todo-widget-source-row.js';
import { WRITE_GATE_TEST_EXEMPTION } from '../lib/storage/maintenance-coordinator.js';
import { fileURLToPath } from 'node:url';
import { buildItems, writeFixtureDocument } from './helpers/todo-repository-fixture.js';
import { workspaceKeyFromCwd } from '../lib/persist/todos-persist.js';
import { budgetMs } from './helpers/time-budget.js';

/**
 * Contract parity of the bounded MCP todo reads (todo_list, todo_show,
 * todo_next_ready) against the legacy whole-list implementation kept in
 * todo-tools.js: both paths run over the same persisted document and the
 * serialized tool results must be byte-identical, page by page.
 */
const dataDir = process.env.CRETLI_DATA_DIR;
setBuiltinMcpRuntimeDeps({ dataDir, workspaceDirForAgent: () => '', taskRuns: new Map() });

const tool = (name) => TODO_MCP_TOOLS.find((t) => t.name === name);
const stamp = (k) => new Date(Date.UTC(2026, 2, 1) + k * 60000).toISOString();
const uid = (n) => `fx${String(n).padStart(6, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** 20 roots x (1 + 3 mids x (1 + 4 leaves)) = 320 rows plus special structures, ~350 in total. */
function buildMixedFixture() {
  /** @type {Record<string, any>[]} */
  const items = [];
  let n = 0;
  const statuses = ['idea', 'ready', 'doing', 'done', 'deferred', 'ready', 'ready'];
  const make = (parentId, siblingIndex, extra = {}) => {
    const i = n++;
    const item = {
      id: uid(i),
      title: `Todo ${i} ${i % 9 === 0 ? 'needle' : 'hay'} ${'t'.repeat(i % 5 === 0 ? 120 : 4)}`,
      body: `Body ${i} ${i % 11 === 0 ? 'zebra' : 'plain'} ${'x'.repeat(i % 13 === 0 ? 5000 : 60)}`,
      status: statuses[i % statuses.length],
      createdAt: stamp(i),
      updatedAt: stamp(i * 3),
      siblingIndex,
      ...extra,
    };
    if (parentId) item.parentId = parentId;
    if (i % 4 === 0) item.review = { code: { state: ['passed', 'failed', 'pending'][i % 3], reviewers: [] }, plan: { state: 'pending', reviewers: [] } };
    items.push(item);
    return item;
  };
  for (let r = 0; r < 20; r++) {
    const root = make('', r, {
      runMode: r % 4 === 1 ? 'parallel' : 'sequential',
      ...(r % 3 === 0 ? { plan: { markdown: `# Plan ${r}`, ...(r % 6 === 0 ? { approvedAt: stamp(r) } : {}) } } : {}),
    });
    for (let m = 0; m < 3; m++) {
      const mid = make(root.id, m, {
        runMode: m === 1 ? 'parallel' : 'sequential',
        ...(m === 2 && r % 2 ? { plan: { markdown: '# Mid plan' } } : {}),
      });
      for (let l = 0; l < 4; l++) {
        const scope = `## Leaf scope\n- src/area-${m}-${l % 2}/\n`;
        const leaf = make(mid.id, 3 - l, {
          body: `Leaf ${n} ${scope}${n % 11 === 0 ? 'zebra' : ''}`,
          ...(l === 0 && r % 5 === 0 ? { blockedReason: 'waiting on infra' } : {}),
          ...(l === 1 && r % 7 === 0 ? { nonBlocking: true, status: 'idea' } : {}),
        });
        const k = leaf.id;
        if (n % 17 === 0) leaf.integration = { state: 'ready' };
        else if (n % 19 === 0) leaf.integration = { state: 'rejected', reason: 'rejected by human' };
        else if (n % 23 === 0) leaf.integration = { state: 'ready', reason: 'integration_conflict: file' };
        else if (n % 29 === 0) leaf.integration = { state: 'integrated' };
        else if (n % 31 === 0) {
          const fields = Object.fromEntries(['targetBranch', 'targetCommit', 'sourceCommit', 'materialRevision', 'source', 'confirmedAt', 'changeRef'].map((f) => [f, `${f}-v`]));
          leaf.integration = { state: 'integrated', evidence: { ...fields, branchVerified: true, changeAttested: true, todoMaterialFingerprint: '' } };
          leaf.integration.evidence.todoMaterialFingerprint = fingerprintTodoMaterial(leaf);
        }
        void k;
      }
    }
  }
  // Follow-ups, a feedback tree, two ids sharing an 8-char prefix, one parent with 45 children.
  make('', 20, { sourceTodoId: items[1].id, title: 'Follow-up of 1' });
  make('', 21, { sourceTodoId: items[1].id, title: 'Second follow-up of 1' });
  const feedbackRoot = make('', 22, { body: `${FEEDBACK_ROOT_MARKER}\nfeedback`, status: 'ready' });
  make(feedbackRoot.id, 0, { status: 'ready', title: 'Feedback report' });
  items.push({ id: 'abcdef12-aaaa-4000-8000-000000000001', title: 'Prefix twin A', status: 'idea', updatedAt: stamp(900), siblingIndex: 30 });
  items.push({ id: 'abcdef12-bbbb-4000-8000-000000000002', title: 'Prefix twin B', status: 'idea', updatedAt: stamp(901), siblingIndex: 31 });
  // A settled no-code result: its state stays `unconfirmed` but it must only match `no_code_changes`.
  const noCode = make('', 41, { title: 'No-code result', status: 'done' });
  noCode.integration = { state: 'integrated', changeScope: 'none', noCodeReason: 'Docs only', noCodeMaterialFingerprint: fingerprintTodoMaterial(noCode) };
  const wide = make('', 40, { title: 'Wide parent', runMode: 'parallel' });
  for (let c = 0; c < 45; c++) make(wide.id, c, { status: c % 3 ? 'ready' : 'idea' });
  return items;
}

function sessionFor(workspaceFolder) {
  return { workspaceFolder, chatId: '', harness: 'testfake', mode: 'agent' };
}

/** Result (or error) of a tool call as one comparable string. */
async function run(t, client, workspaceFolder, args) {
  try {
    // `computedAt` is the review read model's wall clock; everything else must match exactly.
    return JSON.stringify(await t.handler(args, { client, session: sessionFor(workspaceFolder) })).replace(/"computedAt":"[^"]*"/g, '"computedAt":"-"');
  } catch (err) {
    return `ERROR ${err?.code || ''} ${err?.message}`;
  }
}

describe('MCP todo reads: bounded path equals legacy path', () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), 'cr-todo-parity-'));
  const fixture = buildMixedFixture();
  const bounded = createInProcessMcpClient({ harness: 'testfake', chatId: '', workspaceFolder: ws });
  // Same client minus the bounded reads: tools fall back to the whole-list implementation.
  const legacy = { ...bounded, readTodoList: undefined, readTodoShow: undefined, readTodoNextReady: undefined, resolveTodo: undefined };

  before(() => {
    writeFixtureDocument(dataDir, ws, fixture);
  });

  /** @param {string} name @param {Record<string, any>} args */
  async function same(name, args) {
    const [a, b] = await Promise.all([run(tool(name), legacy, ws, args), run(tool(name), bounded, ws, args)]);
    assert.equal(b, a, `${name} ${JSON.stringify(args)}`);
    return JSON.parse(b.startsWith('ERROR') ? '{}' : b);
  }

  async function walkList(args) {
    let cursor = '';
    let pages = 0;
    let rows = 0;
    do {
      const out = await same('todo_list', { ...args, cursor });
      rows += out.structuredContent?.items?.length ?? 0;
      cursor = out.structuredContent?.next_cursor || '';
      pages += 1;
    } while (cursor && pages < 100);
    return { pages, rows };
  }

  it('fixture is mixed and large enough', () => {
    assert.ok(fixture.length >= 300);
    assert.ok(new Set(fixture.map((i) => i.status)).size >= 5);
  });

  it('todo_list: full pagination, every status, review, integration and query filter', async () => {
    const all = await walkList({ limit: 20 });
    assert.ok(all.pages > 10 && all.rows === fixture.length);
    await walkList({ limit: 100 });
    for (const status of ['idea', 'ready', 'doing', 'done', 'deferred']) await walkList({ status, limit: 17 });
    for (const review of ['passed', 'failed', 'pending', 'none', 'plan:pending', 'plan:none', 'other:none', 'unknown']) await walkList({ review, limit: 25 });
    let matched = 0;
    for (const integration of ['unconfirmed', 'awaiting', 'integrated', 'partial', 'rejected', 'conflict', 'no_code_changes']) {
      matched += (await walkList({ integration, limit: 30 })).rows;
    }
    assert.ok(matched > 0);
    assert.ok((await walkList({ query: 'needle', limit: 10 })).rows > 0);
    assert.ok((await walkList({ query: 'ZEBRA', limit: 10 })).rows > 0);
    await walkList({ query: 'leaf scope', status: 'ready', review: 'failed', limit: 7 });
    await walkList({ status: 'ready', integration: 'awaiting', limit: 5 });
  });

  it('todo_list: a no-code result only matches integration=no_code_changes on both paths', async () => {
    const noCodeId = fixture.find((i) => i.title === 'No-code result').id;
    const ids = async (integration) => {
      const out = [];
      let cursor = '';
      let pages = 0;
      do {
        const page = await same('todo_list', { integration, limit: 100, cursor });
        out.push(...(page.structuredContent?.items || []).map((row) => row.id));
        cursor = page.structuredContent?.next_cursor || '';
        pages += 1;
      } while (cursor && pages < 100);
      return out;
    };
    assert.ok((await ids('no_code_changes')).includes(noCodeId));
    for (const integration of ['unconfirmed', 'awaiting', 'integrated']) {
      assert.ok(!(await ids(integration)).includes(noCodeId), integration);
    }
  });

  it('todo_list: compact, fields and max_chars projections', async () => {
    await walkList({ compact: true, limit: 50 });
    await walkList({ fields: ['id', 'title', 'parent_id', 'execution_state'], limit: 33 });
    await walkList({ fields: 'status,review_state,integration_state', limit: 100 });
    const capped = await same('todo_list', { limit: 100, max_chars: 2000 });
    assert.equal(capped.structuredContent.truncated_by_size, true);
    await walkList({ limit: 100, max_chars: 2000 });
    await same('todo_list', { limit: 100, max_chars: 1 });
  });

  it('todo_list: validation errors and an empty result are identical', async () => {
    for (const args of [{ status: 'bogus' }, { review: 'nope:passed' }, { review: 'weird' }, { integration: 'x' }, { query: 'no-such-text-anywhere' }, { cursor: '99999' }]) {
      await same('todo_list', args);
    }
  });

  it('todo_show: roots, containers, leaves, prefix, ambiguity, follow-ups, fields and pages', async () => {
    const ids = [fixture[0].id, fixture[1].id, fixture[2].id, fixture[3].id, fixture[9].id, fixture[20].id, fixture[21].id, fixture.find((i) => i.title === 'Wide parent').id, fixture.find((i) => i.title === 'Feedback report').id];
    for (const id of ids) {
      await same('todo_show', { todo_id: id });
      await same('todo_show', { todo_id: id, field: 'plan' });
    }
    for (const row of fixture.filter((i) => i.status === 'ready').slice(0, 40)) await same('todo_show', { todo_id: row.id.slice(0, 12).toUpperCase() });
    const wide = fixture.find((i) => i.title === 'Wide parent').id;
    let cursor = '';
    let pages = 0;
    do {
      const out = await same('todo_show', { todo_id: wide, children_cursor: cursor });
      cursor = out.structuredContent?.next_children_cursor || '';
      pages += 1;
    } while (cursor && pages < 10);
    assert.equal(pages, 3);
    const longBody = fixture.find((i) => i.body.length > 4000).id;
    const first = await same('todo_show', { todo_id: longBody });
    assert.ok(first.structuredContent.next_cursor);
    await same('todo_show', { todo_id: longBody, cursor: first.structuredContent.next_cursor });
    await same('todo_show', { todo_id: 'abcdef12' });
    await same('todo_show', { todo_id: 'abcdef12-aaaa' });
    await same('todo_show', { todo_id: 'missing-id-zzzz' });
    await same('todo_show', { todo_id: 'fx' });
    await same('todo_show', { todo_id: ids[0], field: 'bogus' });
  });

  it('todo_next_ready: whole workspace, pages, subtree roots and unknown root', async () => {
    const first = await same('todo_next_ready', {});
    assert.ok(first.structuredContent.items.length > 0);
    assert.ok(Object.keys(first.structuredContent.parallel_scope || {}).length > 0);
    let cursor = '';
    let pages = 0;
    do {
      const out = await same('todo_next_ready', { limit: 7, cursor });
      cursor = out.structuredContent?.next_cursor || '';
      pages += 1;
    } while (cursor && pages < 100);
    assert.ok(pages > 2);
    for (const id of [fixture[0].id, fixture[1].id, fixture[2].id, fixture[5].id, fixture.find((i) => i.title === 'Wide parent').id, fixture.find((i) => i.body.startsWith(FEEDBACK_ROOT_MARKER)).id]) {
      await same('todo_next_ready', { root_id: id, limit: 100 });
    }
    await same('todo_next_ready', { root_id: 'does-not-exist' });
  });

  it('parity also holds with a watcher policy (waiting_plan) and after a document edit', async () => {
    upsertWorkspaceWatcher(ws, { mode: 'observe' }, { dataDir });
    await walkList({ limit: 50 });
    await walkList({ status: 'ready', limit: 40 });
    const ready = await same('todo_next_ready', { limit: 100 });
    const states = new Set(ready.structuredContent.items.map((row) => row.execution_state));
    assert.ok(states.has('waiting_plan') || states.has('ready'), [...states].join());
    const listed = await same('todo_list', { status: 'ready', limit: 100 });
    assert.ok(listed.structuredContent.items.some((row) => row.execution_state === 'waiting_plan'), 'fixture must exercise waiting_plan');
    for (const row of fixture.filter((i) => i.status === 'ready').slice(0, 25)) await same('todo_show', { todo_id: row.id });
    const edited = fixture.map((i, k) => (k % 10 === 0 ? { ...i, status: 'done', updatedAt: stamp(5000 + k) } : i));
    writeFixtureDocument(dataDir, ws, edited);
    await walkList({ limit: 60 });
    await same('todo_next_ready', { limit: 100 });
  });

  it('todo_next_ready is document-based: it never calls a bounded method and equals the legacy reader', async () => {
    const trap = () => { throw new Error('bounded next-ready method must not be used'); };
    const spy = { ...bounded, readTodoNextReady: trap, readyCandidates: trap };
    const [viaTool, viaBounded] = await Promise.all([run(tool('todo_next_ready'), legacy, ws, { limit: 100 }), run(tool('todo_next_ready'), spy, ws, { limit: 100 })]);
    assert.equal(viaBounded, viaTool);
    assert.equal(viaTool.includes('capped'), false);
    // Independent expectation: the original handler's logic over the persisted fixture.
    const items = await legacy.listTodos({ workspaceFolder: ws });
    const ready = listReadyTodoLeaves(items);
    const out = JSON.parse(await run(tool('todo_next_ready'), spy, ws, { limit: 100 }));
    assert.deepEqual(out.structuredContent.items.map((r) => r.id), ready.slice(0, 100).map((r) => r.id));
    const parents = [...new Set(ready.map((r) => String(r.parentId || '').trim()).filter(Boolean))];
    assert.deepEqual(Object.keys(out.structuredContent.parallel_scope || {}), parents);
    for (const parent of parents) {
      const a = assessParallelRunModeForSiblings(items, parent);
      assert.equal(out.structuredContent.parallel_scope[parent].parallel_safe, a.ok);
    }
  });

  it('the exported legacy readers keep the documented shapes', async () => {
    const ctx = { workspaceFolder: ws };
    const list = await readTodoListLegacy(legacy, ctx, { status: '', reviewFilter: { ok: true, subject: 'code', state: '' }, needle: '', integrationFilter: '', offset: 0, limit: 5, policy: null });
    assert.equal(list.entries.length, 5);
    assert.ok(list.total >= 300);
    assert.equal((await readTodoShowLegacy(legacy, ctx, 'nope-nope-nope', { offset: 0, limit: 20, policy: null })).ok, false);
    assert.match(await run(tool('todo_next_ready'), legacy, ws, { root_id: 'nope' }), /^ERROR .*Todo not found: nope/);
  });
});

describe('MCP todo reads: perf on 5,000 items', () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), 'cr-todo-parity-big-'));
  const client = createInProcessMcpClient({ harness: 'testfake', chatId: '', workspaceFolder: ws });
  const items = buildItems(5000);

  before(() => writeFixtureDocument(dataDir, ws, items));

  it('todo_list page and todo_show stay under 100 ms after warm-up', async () => {
    await run(tool('todo_list'), client, ws, { limit: 20 });
    const id = items[100].id;
    await run(tool('todo_show'), client, ws, { todo_id: id });
    const t0 = performance.now();
    const list = await run(tool('todo_list'), client, ws, { limit: 20, status: 'ready' });
    const listMs = performance.now() - t0;
    const t1 = performance.now();
    const show = await run(tool('todo_show'), client, ws, { todo_id: id });
    const showMs = performance.now() - t1;
    assert.ok(!list.startsWith('ERROR') && !show.startsWith('ERROR'));
    assert.ok(listMs < budgetMs(100), `todo_list took ${listMs.toFixed(1)} ms`);
    assert.ok(showMs < budgetMs(100), `todo_show took ${showMs.toFixed(1)} ms`);
  });

  it('listWindow does not rebuild the index per call', async () => {
    const repo = getTodoRepository(dataDir);
    await repo.listWindow(ws, {}, { offset: 0, limit: 5 });
    const before = repo.stats.builds;
    for (let i = 0; i < 20; i++) await repo.listWindow(ws, { status: 'ready', text: 'needle' }, { offset: i, limit: 5 });
    assert.equal(repo.stats.builds, before);
  });
});

describe('todo_next_ready evaluates execution state for the returned page only', () => {
  const ws = mkdtempSync(path.join(os.tmpdir(), 'cr-todo-ready-roots-'));
  const client = createInProcessMcpClient({ harness: 'testfake', chatId: '', workspaceFolder: ws });
  const roots = Array.from({ length: 200 }, (_, i) => ({
    id: uid(10000 + i), title: `Ready root ${i}`, body: 'b', status: 'ready', createdAt: stamp(i), updatedAt: stamp(i), siblingIndex: i,
  }));

  before(() => {
    writeFixtureDocument(dataDir, ws, roots);
    upsertWorkspaceWatcher(ws, { mode: 'observe' }, { dataDir });
  });

  it('counts one evaluation per returned row and matches the expected page', async () => {
    const seen = [];
    todoToolsTestHooks.onExecutionState = (item) => seen.push(item.id);
    try {
      for (const limit of [1, 20]) {
        seen.length = 0;
        const out = JSON.parse(await run(tool('todo_next_ready'), client, ws, { limit }));
        assert.equal(seen.length, limit, `limit ${limit}`);
        assert.deepEqual(out.structuredContent.items.map((r) => r.id), roots.slice(0, limit).map((r) => r.id));
        assert.equal(out.structuredContent.next_cursor, String(limit));
      }
    } finally {
      todoToolsTestHooks.onExecutionState = null;
    }
  });
});

/**
 * Contract parity of the repository itself: the same fixture is served by the JSON repository and by the
 * SQLite contract adapter (lib/persist/todo-repository-sqlite-contract.js) and every bounded read must
 * return the same rows, cursors that round-trip through a query string, and the same widget payload.
 */
function buildParityFixture() {
  /** @type {Record<string, any>[]} */
  const items = [];
  let n = 0;
  const id = (k) => `pa${String(k).padStart(6, '0')}-0000-4000-8000-${String(k).padStart(12, '0')}`;
  const make = (parentId, siblingIndex, extra = {}) => {
    const i = n++;
    const item = {
      id: id(i), title: `Parity ${i} ${i % 5 === 0 ? 'needle' : 'hay'}`, body: `  Body ${i} ${'b'.repeat(i % 3 ? 30 : 700)}`,
      status: 'idea', createdAt: stamp(i), updatedAt: stamp(i % 50 === 7 ? 7 : i), siblingIndex,
      changelog: [{ kind: 'note', text: `log ${i}`, at: stamp(i) }], ...extra,
    };
    if (parentId) item.parentId = parentId;
    items.push(item);
    return item;
  };
  const review = (state) => ({ code: { state, reviewers: [] } });
  const approvedRoot = make('', 0, { title: 'Approved root', plan: { markdown: `# Plan\n${'p'.repeat(900)}`, approvedAt: stamp(1) } });
  const passedLeaf = make(approvedRoot.id, 0, { status: 'done', review: review('passed'), leafMaterial: { baseCommit: 'abc' } });
  make(approvedRoot.id, 1, { status: 'ready', title: 'Approved ready needle leaf' });
  make(approvedRoot.id, 2, { status: 'ready', review: review('failed'), priority: 'high' });
  approvedRoot.status = 'ready';
  make('', 1, { status: 'ready', sourceTodoId: passedLeaf.id, title: 'Follow-up one' });
  make('', 2, { status: 'idea', sourceTodoId: passedLeaf.id, title: 'Follow-up two' });
  const gated = make('', 3, { title: 'Gated root', plan: { markdown: '# Draft only' } });
  make(gated.id, 0, { status: 'ready', title: 'Gated leaf' });
  gated.status = 'ready';
  const wide = make('', 4, { title: 'Wide parent', runMode: 'parallel' });
  for (let c = 0; c < 230; c++) make(wide.id, c, { status: c % 10 ? 'ready' : 'idea', ...(c % 7 === 0 ? { review: review('passed') } : {}) });
  wide.status = 'ready';
  items.push({ id: 'abcdef12-aaaa-4000-8000-000000000001', title: 'Prefix twin A', status: 'idea', createdAt: stamp(900), updatedAt: stamp(900), siblingIndex: 5 });
  items.push({ id: 'abcdef12-bbbb-4000-8000-000000000002', title: 'Prefix twin B', status: 'idea', createdAt: stamp(901), updatedAt: stamp(901), siblingIndex: 6 });
  return { items, approvedRoot, passedLeaf, gated, wide };
}

const PAGE_FILTERS = [
  {}, { status: 'ready' }, { status: 'ready,done' }, { review: 'passed' }, { review: 'none' }, { review: 'code:failed' },
  { review: 'other:none' }, { parentId: 'root' }, { q: 'NEEDLE' }, { status: 'ready', review: 'none', q: 'hay' },
];

/** Every bounded read of the contract, normalised to comparable values. */
async function collectContract(repo, ws, fx) {
  const out = {};
  for (const filter of PAGE_FILTERS) {
    for (const sort of ['updated', 'tree']) {
      const rows = [];
      let cursor = null;
      let pages = 0;
      do {
        const page = await repo.listPage(ws, { ...filter, sort, cursor, limit: '7' });
        rows.push(...page.rows);
        assert.ok(page.nextCursor === null || typeof page.nextCursor === 'string', 'cursor is an opaque string');
        // HTTP round-trip: the cursor survives a query string unchanged.
        cursor = page.nextCursor ? new URLSearchParams({ cursor: page.nextCursor }).get('cursor') : null;
        pages += 1;
      } while (cursor && pages < 100);
      out[`page ${sort} ${JSON.stringify(filter)}`] = rows;
    }
    const { revision: _r, ...counts } = await repo.counts(ws, { filter });
    out[`counts ${JSON.stringify(filter)}`] = counts;
  }
  const first = await repo.listPage(ws, { status: 'ready', limit: 2 });
  out.foreignCursor = await repo.listPage(ws, { status: 'idea', cursor: first.nextCursor }).then(() => 'ok', (e) => e.code);
  const children = [];
  let cursor = null;
  do {
    const page = await repo.listChildren(ws, fx.wide.id, { cursor, limit: 50 });
    children.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  out.children = children;
  out.missingChildren = await repo.listChildren(ws, 'missing-parent').then(() => 'ok', (e) => e.code);
  const ready = [];
  let readyCursor = null;
  do {
    const page = await repo.readyLeaves(ws, { cursor: readyCursor, limit: 7.9 });
    ready.push(...page.items);
    readyCursor = page.nextCursor;
  } while (readyCursor);
  out.readyLeaves = ready;
  out.readyLeavesRoot = (await repo.readyLeaves(ws, { rootId: fx.approvedRoot.id, limit: 200 })).items.map((r) => r.id);
  // F5: a limit above the page cap is clamped to the same 200-row page on both backends.
  const bigReady = await repo.readyLeaves(ws, { limit: 500 });
  const bigRest = await repo.readyLeaves(ws, { limit: 500, cursor: bigReady.nextCursor });
  out.readyLeavesClamp = { first: bigReady.items.length, cursor: bigReady.nextCursor, rest: bigRest.items.length, restCursor: bigRest.nextCursor };
  // F2: `sort=tree` with a parent filter returns exactly that parent's children in sibling order.
  for (const parentId of ['root', fx.approvedRoot.id, fx.wide.id]) {
    const rows = [];
    let treeCursor = null;
    do {
      const page = await repo.listPage(ws, { parentId, sort: 'tree', cursor: treeCursor, limit: 60 });
      rows.push(...page.rows.map((r) => [r.id, r.parentId || '', r.siblingIndex]));
      treeCursor = page.nextCursor;
    } while (treeCursor);
    out[`tree parent ${parentId}`] = rows;
  }
  // F3: the window text needle is used as given (the haystack is lower-cased) and an empty or
  // case-differing review state behaves the same on both backends.
  for (const filter of [
    { review: { state: 'passed' } }, { review: { state: 'none' } }, { status: 'ready' }, { text: 'needle' }, { integration: 'unconfirmed' },
    { text: 'NEEDLE' }, { review: {} }, { review: { state: '' } }, { review: { state: 'PASSED' } }, { review: { subject: 'plan', state: 'none' } },
    { review: { subject: 'other', state: 'none' } }, { text: 'needle', review: {} },
  ]) {
    const win = await repo.listWindow(ws, filter, { offset: 0, limit: 1000 });
    out[`window ${JSON.stringify(filter)}`] = { total: win.total, ids: win.entries.map((e) => e.raw.id).sort(), containers: win.entries.filter((e) => e.isContainer).length };
  }
  const offsetWindow = await repo.listWindow(ws, {}, { offset: 5, limit: 3 });
  out.windowPaging = { total: offsetWindow.total, size: offsetWindow.entries.length };
  const twins = await repo.resolveItem(ws, 'abcdef12');
  out.ambiguous = { item: twins.item, matches: twins.matches.map((m) => m.id).sort() };
  out.ignoreCase = (await repo.resolveItem(ws, fx.passedLeaf.id.slice(0, 12).toUpperCase(), { ignoreCase: true })).item?.id;
  out.ambiguousDetail = await repo.getDetail(ws, 'abcdef12').then(() => 'ok', (e) => e.code);
  const neighbours = await repo.readNeighbours(ws, fx.wide.id);
  out.neighbourChildren = neighbours.children.map((c) => [c.raw.id, c.isContainer]);
  const leafNeighbours = await repo.readNeighbours(ws, fx.passedLeaf.id);
  out.followUps = leafNeighbours.followUps.map((f) => f.raw.id);
  out.gateClosure = (await repo.gateClosure(ws, [items0(fx.gated.id, ws)])).map((r) => r.id).sort();
  const detail = await repo.getDetail(ws, fx.approvedRoot.id);
  out.detail = { id: detail.id, title: detail.title, plan: detail.plan, changelog: detail.changelog, siblingIndex: detail.siblingIndex };
  let closure = [];
  await repo.getDetail(ws, fx.approvedRoot.id, { enrich: (rows) => { closure = rows.map((r) => r.id).sort(); return rows; } });
  out.closure = closure;
  // F4: the container review aggregate survives the detail read (the detail route enriches the closure).
  for (const target of [fx.approvedRoot, fx.wide]) {
    const enriched = await repo.getDetail(ws, target.id, { enrich: (rows) => attachTodoReviewReadModels(rows) });
    const { computedAt: _clock, ...aggregate } = enriched.review?.aggregate ?? {};
    out[`detail aggregate ${target.id}`] = enriched.review?.aggregate ? aggregate : null;
  }
  // F1: the widget projection is applied where rows are read, before `enrich` sees them.
  let projected = [];
  let full = [];
  await repo.getDetail(ws, fx.approvedRoot.id, { project: 'widget', enrich: (rows) => { projected = rows; return rows; } });
  await repo.getDetail(ws, fx.approvedRoot.id, { enrich: (rows) => { full = rows; return rows; } });
  const byId = (rows) => [...rows].sort((a, b) => (a.id < b.id ? -1 : 1));
  out.widgetProjection = byId(projected);
  const stripClock = (rows) => JSON.parse(JSON.stringify(byId(rows)).replace(/"computedAt":"[^"]*"/g, '"computedAt":"-"'));
  out.widgetProjectionEquivalent = JSON.stringify(stripClock(collectTodoWidgetRows(projected, fx.approvedRoot.id)))
    === JSON.stringify(stripClock(collectTodoWidgetRows(full, fx.approvedRoot.id)));
  out.unknownProjection = await repo.getDetail(ws, fx.approvedRoot.id, { project: 'everything' }).then(() => 'ok', (e) => e.code);
  out.row = await repo.getRow(ws, fx.passedLeaf.id);
  return out;
}

/**
 * F6: tree pagination across writes. A non-structural edit between pages flags `stale` and neither skips
 * nor repeats a row; a deleted, not yet visited row is simply absent. Same on both backends.
 * @param {Record<string, any>} repo @param {string} ws
 */
async function treeCursorAcrossWrites(repo, ws) {
  const all = [];
  let cursor = null;
  do {
    const page = await repo.listPage(ws, { sort: 'tree', cursor, limit: 4 });
    all.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  const first = await repo.listPage(ws, { sort: 'tree', limit: 4 });
  await updateTodo(dataDir, ws, all[all.length - 1], { title: 'Edited between pages' });
  const seen = first.rows.map((r) => r.id);
  const stale = [];
  cursor = first.nextCursor;
  while (cursor) {
    const page = await repo.listPage(ws, { sort: 'tree', cursor, limit: 4 });
    stale.push(Boolean(page.stale));
    seen.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  }
  const again = await repo.listPage(ws, { sort: 'tree', limit: 4 });
  const removed = all[6];
  await deleteTodo(dataDir, ws, removed);
  const afterDelete = again.rows.map((r) => r.id);
  cursor = again.nextCursor;
  while (cursor) {
    const page = await repo.listPage(ws, { sort: 'tree', cursor, limit: 4 });
    afterDelete.push(...page.rows.map((r) => r.id));
    cursor = page.nextCursor;
  }
  return { all, seen, stale, removed, afterDelete };
}

/** Small tree for the cursor-across-writes check: 3 roots with 4 children each, in sibling order. */
function cursorFixtureItems() {
  const items = [];
  const id = (k) => `cw${String(k).padStart(6, '0')}-0000-4000-8000-${String(k).padStart(12, '0')}`;
  let n = 0;
  for (let r = 0; r < 3; r++) {
    const rootId = id(n++);
    items.push({ id: rootId, title: `Root ${r}`, status: 'idea', createdAt: stamp(n), updatedAt: stamp(n), siblingIndex: r });
    for (let c = 0; c < 4; c++) {
      const childId = id(n++);
      items.push({ id: childId, parentId: rootId, title: `Child ${r}.${c}`, status: 'idea', createdAt: stamp(n), updatedAt: stamp(n), siblingIndex: c });
    }
  }
  return items;
}

/** Gate closure input: the gated leaf (first child of the gated root). */
function items0(gatedRootId) {
  return gatedRootId.replace(/^pa(\d{6})/, (_, k) => `pa${String(Number(k) + 1).padStart(6, '0')}`).replace(/-(\d{12})$/, (_, k) => `-${String(Number(k) + 1).padStart(12, '0')}`);
}

/** The widget payload through the real application route and repository wiring. */
async function widgetPayload(ws, refs) {
  const app = express();
  registerAppRoutes(app, /** @type {any} */ ({
    dataDir, projectRoot: path.resolve('.'), uploadsDir: path.join(dataDir, 'uploads'),
    getCurrentCwd: () => ws, getCurrentWorkspaceFile: () => '',
    workspaceDirForAgent: () => ws, taskRuns: new Map(),
  }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  let result;
  try {
    const query = new URLSearchParams({ ids: refs.join(','), workspaceFolder: ws, crossWorkspace: 'block' });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/chat-widgets/todo-resolve?${query}`, {
      headers: { Cookie: `${AUTH_COOKIE_NAME}=${createSession()}` },
    });
    assert.equal(response.status, 200);
    result = await response.json();
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  // Row order follows each backend's closure walk and `computedAt` is the read model's wall clock.
  return JSON.parse(JSON.stringify(result.entries.map((entry) => ({
    ...entry, workspaceFolder: '-', workspaceName: '-',
    ...(entry.items ? { items: [...entry.items].sort((a, b) => (a.id < b.id ? -1 : 1)) } : {}),
  }))).replace(/"computedAt":"[^"]*"/g, '"computedAt":"-"'));
}

/** MCP callers consume the adapter's review, neighbours and gate closure together. */
async function mcpContract(ws, fx) {
  const client = createInProcessMcpClient({ harness: 'testfake', chatId: '', workspaceFolder: ws });
  const results = [];
  for (const args of [{ limit: 15 }, { review: 'passed' }, { review: 'none' }, { review: 'plan:none' }, { query: 'needle' }]) {
    const result = await run(tool('todo_list'), client, ws, args);
    assert.ok(!result.startsWith('ERROR'), result);
    results.push(JSON.parse(result));
  }
  for (const args of [
    { todo_id: fx.wide.id }, { todo_id: fx.wide.id, children_cursor: '200' },
    { todo_id: fx.approvedRoot.id }, { todo_id: fx.passedLeaf.id }, { todo_id: 'abcdef12' },
  ]) {
    const result = await run(tool('todo_show'), client, ws, args);
    if (args.todo_id === 'abcdef12') {
      assert.match(result, /^ERROR VALIDATION_ERROR .*matches more than one item:/);
      results.push(result);
    } else {
      assert.ok(!result.startsWith('ERROR'), result);
      results.push(JSON.parse(result));
    }
  }
  return results;
}

describe('TodoRepository contract: JSON and SQLite backends return the same results', () => {
  const fx = buildParityFixture();
  const root = mkdtempSync(path.join(os.tmpdir(), 'cretli-todo-parity-backends-'));
  const wsJson = path.join(root, 'workspace');
  const wsCursor = path.join(root, 'cursor-json');
  const wsCursorSqlite = path.join(root, 'cursor-sqlite');
  const results = {};

  it('collects the JSON contract', async () => {
    writeFixtureDocument(dataDir, wsJson, fx.items);
    upsertWorkspaceWatcher(wsJson, { mode: 'observe' }, { dataDir });
    const repo = getTodoRepository(dataDir);
    results.json = await collectContract(repo, wsJson, fx);
    // The migration imports the document as the JSON loader serves it (container statuses rolled up).
    results.loaded = (await listTodos(dataDir, wsJson)).items;
    results.jsonWidget = await widgetPayload(wsJson, [fx.approvedRoot.id, fx.passedLeaf.id.slice(0, 10), fx.wide.id, 'missing-ref', 'abcdef12']);
    results.jsonMcp = await mcpContract(wsJson, fx);
    writeFixtureDocument(dataDir, wsCursor, cursorFixtureItems());
    results.cursorLoaded = (await listTodos(dataDir, wsCursor)).items;
    results.jsonCursor = await treeCursorAcrossWrites(repo, wsCursor);
  });

  it('collects the SQLite contract and matches JSON', async (t) => {
    const host = createStorageWorkerHost({
      dbDir: root,
      handlersPath: fileURLToPath(new URL('./fixtures/storage-todos-handlers.js', import.meta.url)),
      writeGate: WRITE_GATE_TEST_EXEMPTION,
      restartBackoffMs: { initial: 5, max: 20 },
    });
    await host.start();
    t.after(() => host.close());
    const store = createTodosStore({ host, datasetGeneration: 'gen-1' });
    const previous = setTodosBackend(createSqliteTodosBackend({ store, dataDir }));
    t.after(() => setTodosBackend(previous));
    await store.rows.import({ ws: workspaceKeyFromCwd(wsJson), items: results.loaded, now: stamp(1000), commandId: 'parity-import' });
    const repo = getTodoRepository(dataDir);
    const sqlite = await collectContract(repo, wsJson, fx);
    for (const key of Object.keys(results.json)) assert.deepEqual(sqlite[key], results.json[key], key);
    const sqliteWidget = await widgetPayload(wsJson, [fx.approvedRoot.id, fx.passedLeaf.id.slice(0, 10), fx.wide.id, 'missing-ref', 'abcdef12']);
    assert.deepEqual(sqliteWidget, results.jsonWidget);
    assert.deepEqual(await mcpContract(wsJson, fx), results.jsonMcp);
    await store.rows.import({ ws: workspaceKeyFromCwd(wsCursorSqlite), items: results.cursorLoaded, now: stamp(1000), commandId: 'parity-cursor-import' });
    assert.deepEqual(await treeCursorAcrossWrites(repo, wsCursorSqlite), results.jsonCursor);
  });

  it('pins the contract shapes the parity relies on', () => {
    const json = results.json;
    assert.equal(json.foreignCursor, 'VALIDATION');
    assert.equal(json.missingChildren, 'NOT_FOUND');
    assert.equal(json.ambiguousDetail, 'AMBIGUOUS');
    assert.deepEqual(json.ambiguous, { item: null, matches: ['abcdef12-aaaa-4000-8000-000000000001', 'abcdef12-bbbb-4000-8000-000000000002'] });
    assert.equal(json.children.length, 230, 'listChildren pages past 200');
    assert.equal(json.neighbourChildren.length, 230, 'readNeighbours returns every child');
    assert.equal(json.followUps.length, 2);
    assert.ok(json['window {"review":{"state":"passed"}}'].total > 1);
    assert.equal(json['window {"review":{"state":"passed"}}'].containers, 0, 'a container never matches a review filter');
    assert.ok(json['window {"review":{"state":"none"}}'].ids.every((id) => id !== fx.wide.id && id !== fx.approvedRoot.id));
    assert.ok(json.readyLeaves.length > 7, 'readyLeaves pages with a float limit');
    assert.ok(!json.readyLeaves.some((r) => r.title === 'Gated leaf'), 'a leaf under an unapproved plan is gated');
    assert.ok(json.readyLeaves.every((r) => Object.values(r).every((v) => v !== undefined)), 'no undefined keys');
    assert.ok(json.gateClosure.includes(fx.gated.id));
    assert.ok(json.closure.includes(fx.passedLeaf.id) && json.closure.length === 4);
    assert.equal(json['counts {}'].total, fx.items.length);
  });

  it('pins the F1-F6 contract cases', () => {
    const json = results.json;
    // F5: limit 500 is clamped to the 200 page cap, the cursor reaches the rest.
    assert.equal(json.readyLeavesClamp.first, 200);
    assert.ok(json.readyLeavesClamp.cursor && json.readyLeavesClamp.rest > 0);
    assert.equal(json.readyLeavesClamp.restCursor, null);
    // F2: parent filter with sort=tree.
    assert.equal(json[`tree parent ${fx.wide.id}`].length, 230);
    assert.ok(json[`tree parent ${fx.wide.id}`].every(([, parentId], i) => parentId === fx.wide.id && json[`tree parent ${fx.wide.id}`][i][2] === i));
    assert.deepEqual(json[`tree parent ${fx.approvedRoot.id}`].map(([, p, si]) => [p, si]), [[fx.approvedRoot.id, 0], [fx.approvedRoot.id, 1], [fx.approvedRoot.id, 2]]);
    assert.ok(json['tree parent root'].length > 0 && json['tree parent root'].every(([, p]) => p === ''));
    // F3: an empty review filter does not filter; the state is case-insensitive; the text needle is used as given.
    assert.equal(json['window {"review":{}}'].total, fx.items.length);
    assert.equal(json['window {"review":{"state":""}}'].total, fx.items.length);
    assert.deepEqual(json['window {"review":{"state":"PASSED"}}'], json['window {"review":{"state":"passed"}}']);
    assert.ok(json['window {"text":"needle"}'].total > 0);
    assert.equal(json['window {"text":"NEEDLE"}'].total, 0);
    // F4: container aggregates are present after the detail enrich.
    assert.ok(json[`detail aggregate ${fx.approvedRoot.id}`], 'approved root keeps review.aggregate');
    assert.ok(json[`detail aggregate ${fx.wide.id}`], 'wide parent keeps review.aggregate');
    // F1: projected rows carry no heavy field and slim to the same widget rows.
    assert.equal(json.widgetProjection.length, 4);
    for (const row of json.widgetProjection) {
      for (const key of ['changelog', 'leafMaterial', 'activity', 'execution', 'body', 'createdAt']) assert.equal(row[key], undefined, key);
      assert.ok(!row.plan?.markdown || row.plan.markdown.length <= TODO_WIDGET_PLAN_PREVIEW_CHARS);
    }
    assert.ok(JSON.stringify(json.widgetProjection).length < 4000);
    assert.equal(json.widgetProjectionEquivalent, true);
    assert.equal(json.unknownProjection, 'VALIDATION');
    // F6: a non-structural edit between pages neither skips nor repeats rows and flags stale.
    const cur = results.jsonCursor;
    assert.equal(cur.all.length, 15);
    assert.deepEqual(cur.seen, cur.all);
    // The first page read after the write is stale; its cursor carries the new revision onwards.
    assert.deepEqual(cur.stale, [true, ...cur.stale.slice(1).map(() => false)]);
    assert.ok(cur.stale.length > 1);
    assert.deepEqual(cur.afterDelete, cur.all.filter((id) => id !== cur.removed));
  });

  it('widget payload is bounded: no body, changelog or leaf material; containers keep the review aggregate', () => {
    const [root0, leaf, wide, missing, ambiguous] = results.jsonWidget;
    assert.equal(missing.state, 'missing');
    assert.equal(ambiguous.state, 'missing', 'an ambiguous prefix is not found, as in findTodoForWidget');
    assert.equal(leaf.state, 'found');
    for (const entry of [root0, leaf, wide]) {
      for (const row of entry.items) {
        assert.equal(row.body, undefined);
        assert.equal(row.changelog, undefined);
        assert.equal(row.leafMaterial, undefined);
        assert.ok(!row.plan?.markdown || row.plan.markdown.length < 900);
      }
    }
    const container = root0.items.find((row) => row.id === fx.approvedRoot.id);
    assert.ok(container.review?.aggregate, 'container row keeps review.aggregate');
    assert.equal(wide.items.length, 231, 'target plus its whole subtree, nothing else');
    assert.ok(JSON.stringify(results.jsonWidget).length < 200000);
  });
});
