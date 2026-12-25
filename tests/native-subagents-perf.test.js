/**
 * Native subagent read path: discovery and per-chat lists are served from an in-memory projection
 * cache that every committed write invalidates, and the HTTP handler path never does sync fs I/O.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { createCachedClaudeNativeSubagentAdapter, createClaudeEnvMemo } from '../lib/native-subagents/claude-env-cache.js';
import { createNativeSubagentService } from '../lib/native-subagents/service.js';
import { normalizeNativeSubagentEvent } from '../lib/native-subagents/contract.js';
import { applyNativeEvent, emptyNativeDocument, readNativeDocument } from '../lib/native-subagents/projection.js';
import { registerNativeSubagentsRoutes } from '../lib/routes/native-subagents-routes.js';
import { bumpChatHistoryRevision, clearChatHistoryRevision } from '../lib/persist/chat-history-revisions.js';
import { isTransientNativeImportError, resetNativeImportLogForTests, runNativeHistoryImport } from '../lib/native-subagents/import-retry.js';
import { budgetMs } from './helpers/time-budget.js';

const WS = 'ws-perf';
const STAMP = '2026-12-01T00:00:00.000Z';
const PARENTS = 20;
const AGENTS_PER_PARENT = 250; // 20 x 250 = 5000 subagents; the store caps a parent at 256.

/** In-memory persistence with the same projection code as the SQLite store, plus read counters. */
function memoryPersistence() {
  const docs = new Map();
  const stats = { reads: 0, writes: 0 };
  return {
    docs, stats,
    async readNativeSubagents(chatId, options) {
      stats.reads += 1;
      // Storage returns a JSON copy across the worker boundary.
      return JSON.parse(JSON.stringify(readNativeDocument(docs.get(chatId) || emptyNativeDocument(chatId), options)));
    },
    async mutateNativeSubagents(chatId, mutation) {
      stats.writes += 1;
      if (mutation.purge) { const removed = docs.delete(chatId); return { ok: true, removed }; }
      const doc = docs.get(chatId) || emptyNativeDocument(chatId);
      const result = applyNativeEvent(doc, mutation.event, mutation.workspaceKey, mutation.stamp, mutation.bootId);
      docs.set(chatId, doc);
      return result;
    },
  };
}

const parentId = (i) => `perf-parent-${i}`;
function fixture() {
  const persistence = memoryPersistence();
  const parents = new Map();
  for (let p = 0; p < PARENTS; p++) {
    const id = parentId(p);
    parents.set(id, { id, workspaceId: WS, workspaceFolder: '/w/perf' });
    const doc = emptyNativeDocument(id);
    for (let a = 0; a < AGENTS_PER_PARENT; a++) {
      const base = { harness: 'claude', nativeSessionId: `s-${p}`, nativeAgentId: `a-${a}`, invocationId: 'r1' };
      applyNativeEvent(doc, normalizeNativeSubagentEvent({ ...base, type: 'discovered', task: `Task ${a}`, ...(a ? { parentNativeAgentId: `a-${a - 1}` } : {}) }), WS, STAMP, 'boot-perf');
      applyNativeEvent(doc, normalizeNativeSubagentEvent({ ...base, type: 'message', role: 'assistant', nativeMessageId: `m-${a}`, text: 'x'.repeat(200) }), WS, STAMP, 'boot-perf');
    }
    persistence.docs.set(id, doc);
  }
  const service = createNativeSubagentService({ persistence, getParent: async (id) => parents.get(id) || null, bootId: 'boot-perf' });
  return { persistence, parents, service };
}

function routeHarness(service) {
  const routes = new Map();
  registerNativeSubagentsRoutes({ get: (u, fn) => routes.set(u, fn) }, { dataDir: '/unused', service });
  return async (url, req) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() {} };
    await routes.get(url)({ query: {}, params: {}, ...req }, res);
    return res;
  };
}

const DISCOVERY = '/api/native-subagents/discovery';
const LIST = '/api/chats/:parentId/native-subagents';
const batch = () => Array.from({ length: 16 }, (_, i) => parentId(i)).join(',');

async function median(fn, runs = 7) {
  const times = [];
  for (let i = 0; i < runs; i++) { const t0 = performance.now(); await fn(); times.push(performance.now() - t0); }
  return times.sort((a, b) => a - b)[Math.floor(runs / 2)];
}

test('5k subagents: warm discovery < 100 ms and warm per-chat list < 50 ms, without storage reads', async () => {
  const { persistence, service } = fixture();
  const call = routeHarness(service);
  const cold = await call(DISCOVERY, { query: { parents: batch() } });
  assert.equal(cold.statusCode, 200);
  assert.equal(Object.values(cold.body.parents).reduce((n, list) => n + list.length, 0), 16 * AGENTS_PER_PARENT);
  assert.equal(cold.body.parents[parentId(0)][1].parentSubagentId, cold.body.parents[parentId(0)][0].id);
  await call(LIST, { params: { parentId: parentId(0) } });
  const readsWarm = persistence.stats.reads;
  const discovery = await median(() => call(DISCOVERY, { query: { parents: batch() } }));
  const perChat = await median(() => call(LIST, { params: { parentId: parentId(0) } }));
  assert.equal(persistence.stats.reads, readsWarm, 'a warm cache does not touch storage');
  assert.ok(discovery < budgetMs(100), `discovery took ${discovery.toFixed(1)} ms`);
  assert.ok(perChat < budgetMs(50), `per-chat list took ${perChat.toFixed(1)} ms`);
  const listed = await call(LIST, { params: { parentId: parentId(0) } });
  assert.equal(listed.body.subagents.length, AGENTS_PER_PARENT);
});

test('concurrent cold requests for one parent share a single storage read', async () => {
  const { persistence, service } = fixture();
  await Promise.all(Array.from({ length: 10 }, () => service.list(parentId(3))));
  assert.equal(persistence.stats.reads, 1);
});

test('invalidation: an imported subagent and a status change are visible in the first request after the write', async () => {
  const { service } = fixture();
  const call = routeHarness(service);
  const id = parentId(1);
  await call(DISCOVERY, { query: { parents: id } });
  await call(LIST, { params: { parentId: id } });
  service.registerAdapter({ harness: 'claude', capabilities: { discovery: true, live: true, history: true, status: true },
    readHistory: async () => [{ harness: 'claude', nativeSessionId: 's-1', nativeAgentId: 'imported', invocationId: 'r9', type: 'discovered', task: 'Imported task' }] });
  await call(DISCOVERY, { query: { parents: id } });
  assert.equal((await service.importHistory(id, 'claude')).applied, 1);
  const found = (await call(DISCOVERY, { query: { parents: id } })).body.parents[id].find((agent) => agent.task === 'Imported task');
  assert.ok(found, 'discovery sees the import immediately');
  assert.ok((await call(LIST, { params: { parentId: id } })).body.subagents.some((agent) => agent.id === found.id));
  await service.ingest(id, [{ harness: 'claude', nativeSessionId: 's-1', nativeAgentId: 'imported', invocationId: 'r9', type: 'status', status: 'completed', evidence: 'task_notification' }]);
  assert.equal((await call(DISCOVERY, { query: { parents: id } })).body.parents[id].find((agent) => agent.id === found.id).status, 'completed');
  assert.equal((await service.get(id, found.id)).status, 'completed');
});

test('a history commit published outside the service (append, copy, delete) invalidates the cached projection', async () => {
  const { persistence, service } = fixture();
  const id = parentId(6);
  assert.equal((await service.list(id)).subagents.length, AGENTS_PER_PARENT);
  const reads = persistence.stats.reads;
  // Storage changes behind the service's back (e.g. parent history deleted by the chat route).
  persistence.docs.delete(id);
  assert.equal((await service.list(id)).subagents.length, AGENTS_PER_PARENT, 'unpublished change: cache still serves');
  assert.equal(persistence.stats.reads, reads);
  clearChatHistoryRevision(id);
  bumpChatHistoryRevision(id, 1);
  assert.deepEqual((await service.list(id)).subagents, [], 'published commit: first request re-reads');
  assert.deepEqual((await service.discover([id])).parents[id], []);
  assert.equal(persistence.stats.reads, reads + 1);
  clearChatHistoryRevision(id);
});

test('cached rows are not shared with callers', async () => {
  const { service } = fixture();
  const first = await service.list(parentId(2));
  first.subagents[0].task = 'mutated by caller';
  first.subagents[0].capabilities.history = 'mutated';
  const again = await service.list(parentId(2));
  assert.equal(again.subagents[0].task, 'Task 0');
  assert.notEqual(again.subagents[0].capabilities.history, 'mutated');
});

test('a slow transcript import does not block the per-chat list or discovery', async () => {
  const { persistence, parents } = fixture();
  const id = parentId(4);
  parents.get(id).claudeSessionId = 'sess-slow';
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createNativeSubagentService({ persistence, getParent: async (pid) => parents.get(pid) || null, bootId: 'boot-perf', hydrationWaitMs: 20 });
  service.registerAdapter({ harness: 'claude', readOnAccess: true, capabilities: { discovery: true, live: true, history: true, status: true },
    freshnessKey: async () => 'k1',
    readHistory: async () => { await gate; return [{ harness: 'claude', nativeSessionId: 'sess-slow', nativeAgentId: 'late', invocationId: 'r1', type: 'discovered', task: 'Late' }]; } });
  const t0 = performance.now();
  const discovered = await service.discover([id]);
  assert.equal(discovered.parents[id].length, AGENTS_PER_PARENT);
  const listed = await service.list(id);
  assert.ok(performance.now() - t0 < 1000);
  assert.equal(listed.hydrating, true);
  assert.equal(listed.subagents.length, AGENTS_PER_PARENT);
  release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok((await service.list(id)).subagents.some((agent) => agent.task === 'Late'), 'the finished import is visible on the next request');
});

test('discovery answers before any background transcript freshness check runs', async () => {
  const { persistence, parents } = fixture();
  const id = parentId(7);
  parents.get(id).claudeSessionId = 'sess-bg';
  let checks = 0;
  const service = createNativeSubagentService({ persistence, getParent: async (pid) => parents.get(pid) || null, bootId: 'boot-perf' });
  service.registerAdapter({ harness: 'claude', readOnAccess: true, capabilities: { discovery: true, live: true, history: true, status: true },
    freshnessKey: async () => { checks += 1; return 'k1'; }, readHistory: async () => [] });
  assert.equal((await service.discover([id])).parents[id].length, AGENTS_PER_PARENT);
  assert.equal(checks, 0, 'the freshness check is not part of the request');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1);
  await service.discover([id]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(checks, 1, 'throttled per source');
});

test('handler path calls no synchronous fs function', async (t) => {
  const { service } = fixture();
  const call = routeHarness(service);
  const syncNames = Object.keys(fs).filter((name) => name.endsWith('Sync') && typeof fs[name] === 'function');
  assert.ok(syncNames.length > 10);
  for (const name of syncNames) t.mock.method(fs, name, () => { throw new Error(`sync fs call: ${name}`); });
  syncBuiltinESMExports();
  try {
    for (let round = 0; round < 2; round++) {
      assert.equal((await call(DISCOVERY, { query: { parents: batch() } })).statusCode, 200);
      const listed = await call(LIST, { params: { parentId: parentId(5) } });
      assert.equal(listed.statusCode, 200);
      const sub = listed.body.subagents[0].id;
      assert.equal((await call(`${LIST}/:subagentId`, { params: { parentId: parentId(5), subagentId: sub } })).statusCode, 200);
      assert.equal((await call(`${LIST}/:subagentId/messages`, { params: { parentId: parentId(5), subagentId: sub } })).statusCode, 200);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

/** Claude project layout under a temp config home: one session with two subagent transcripts. */
function claudeHome(t, cwd, sessionId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'native-claude-home-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(path.join(project, sessionId, 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), '{}\n');
  for (const name of ['agent-a.jsonl', 'agent-b.jsonl']) fs.writeFileSync(path.join(project, sessionId, 'subagents', name), 'x\n');
  return root;
}

test('per-chat list of a Claude parent: freshness check runs without sync fs and stays fast when warm', async (t) => {
  const { persistence, parents } = fixture();
  const id = parentId(8);
  const sessionId = 'sess-claude-1';
  Object.assign(parents.get(id), { claudeSessionId: sessionId, workspaceFolder: '/w/perf-claude', claudeSessionAuthMode: 'api-key' });
  const configDir = claudeHome(t, '/w/perf-claude', sessionId);
  let builds = 0;
  // Stands in for buildClaudeProcessEnv: settings load plus the synchronous config-home probe.
  const build = () => { builds += 1; fs.mkdirSync(configDir, { recursive: true }); fs.statSync(configDir); return { CLAUDE_CONFIG_DIR: configDir }; };
  const memo = createClaudeEnvMemo({ build });
  let historyReads = 0;
  const service = createNativeSubagentService({ persistence, getParent: async (pid) => parents.get(pid) || null, bootId: 'boot-perf' });
  service.registerAdapter(createCachedClaudeNativeSubagentAdapter({ memo, read: async () => { historyReads += 1; return []; } }));
  const call = routeHarness(service);
  // Cold: the first request resolves the environment once and imports the (empty) transcript history.
  assert.equal((await call(LIST, { params: { parentId: id } })).statusCode, 200);
  assert.deepEqual([builds, historyReads], [1, 1]);
  const syncCalls = [];
  for (const name of Object.keys(fs).filter((n) => n.endsWith('Sync') && typeof fs[n] === 'function')) {
    t.mock.method(fs, name, () => { syncCalls.push(name); throw new Error(`sync fs call: ${name}`); });
  }
  syncBuiltinESMExports();
  let perChat;
  try {
    perChat = await median(async () => {
      const res = await call(LIST, { params: { parentId: id } });
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.subagents.length, AGENTS_PER_PARENT);
      assert.equal(res.body.historyImportError, undefined);
    });
    assert.equal((await call(DISCOVERY, { query: { parents: id } })).statusCode, 200);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(syncCalls, [], 'no synchronous fs call while serving the Claude parent');
  assert.equal(builds, 1, 'the environment is not rebuilt per request');
  assert.equal(historyReads, 1, 'unchanged transcripts are not re-imported');
  assert.ok(perChat < budgetMs(50), `per-chat list took ${perChat.toFixed(1)} ms`);
});

test('Claude env memo: cold resolve is deferred and shared, an expired value refreshes in the background', async () => {
  let clock = 0; let builds = 0; const queue = [];
  const memo = createClaudeEnvMemo({ build: () => ({ N: String(++builds) }), ttlMs: 100, now: () => clock, defer: (fn) => queue.push(fn) });
  const a = memo.get(undefined); const b = memo.get(undefined);
  await Promise.resolve();
  assert.equal(builds, 0, 'nothing is built in the caller turn');
  queue.shift()();
  assert.equal(queue.length, 0, 'concurrent cold callers share one build');
  assert.deepEqual([(await a).N, (await b).N], ['1', '1']);
  clock = 150;
  assert.equal((await memo.get(undefined)).N, '1', 'an expired value is still served');
  assert.equal(builds, 1);
  await memo.get(undefined);
  assert.equal(queue.length, 1, 'one background refresh');
  queue.shift()();
  assert.equal((await memo.get(undefined)).N, '2');
  // Each auth mode is memoized separately and also resolves on a deferred macrotask.
  const apiKey = memo.get('api-key');
  assert.equal(queue.length, 1, 'api-key mode schedules its own build');
  queue.shift()();
  assert.equal((await apiKey).N, '3');
  assert.equal((await memo.get(undefined)).N, '2', 'the default entry is untouched');
});

test('Claude env memo: a failing cold build rejects instead of hanging and is retried', async () => {
  let fail = true;
  const memo = createClaudeEnvMemo({ build: () => { if (fail) throw new Error('boom'); return { OK: '1' }; } });
  await assert.rejects(memo.get(undefined), /boom/);
  fail = false;
  assert.equal((await memo.get(undefined)).OK, '1');
});

test('a store-level trim (no write hook) is caught by the next readPage, and a list-only reader within the documented bound', async () => {
  let clock = 1_000;
  const { persistence, parents } = fixture();
  const service = createNativeSubagentService({ persistence, getParent: async (pid) => parents.get(pid) || null, bootId: 'boot-perf', now: () => clock });
  const id = parentId(9);
  const agent = (await service.list(id)).subagents[0];
  /** Mirrors chat-history-store trimNativeDocument: entries cut, agent marked partial, revision bumped. */
  const trim = () => {
    const doc = persistence.docs.get(id);
    for (const [aid, entries] of Object.entries(doc.entries)) {
      if (!entries.length) continue;
      entries.splice(0, entries.length);
      Object.assign(doc.agents[aid], { completeness: 'partial', completenessReason: 'retention', revision: doc.agents[aid].revision + 1 });
    }
  };
  trim();
  await service.readPage(id, agent.id);
  assert.equal((await service.get(id, agent.id)).completeness, 'partial', 'readPage saw a newer revision and dropped the projection');
  // A list-only consumer: stale until the bound, fresh right after it.
  const other = (await service.list(parentId(10))).subagents[1];
  const doc = persistence.docs.get(parentId(10));
  Object.assign(doc.agents[other.id], { completeness: 'partial', revision: doc.agents[other.id].revision + 1 });
  clock += 59_000;
  assert.notEqual((await service.get(parentId(10), other.id)).completeness, 'partial');
  clock += 1_001;
  assert.equal((await service.get(parentId(10), other.id)).completeness, 'partial');
});

test('projection cache evicts the least recently used parent and keeps the version map bounded', async () => {
  const persistence = memoryPersistence();
  const service = createNativeSubagentService({ persistence, getParent: async (pid) => ({ id: pid, workspaceId: WS }), bootId: 'boot-perf' });
  await service.list('lru-hot');
  for (let i = 0; i < 520; i++) {
    await service.list(`lru-${i}`);
    if (i % 100 === 0) await service.list('lru-hot');
  }
  const reads = persistence.stats.reads;
  await service.list('lru-hot');
  assert.equal(persistence.stats.reads, reads, 'a recently used parent survives eviction');
  await service.list('lru-0');
  assert.equal(persistence.stats.reads, reads + 1, 'the least recently used parent was evicted');
  for (let i = 0; i < 2100; i++) await service.purgeParent(`gone-${i}`);
  await service.list('lru-hot');
  assert.equal(persistence.stats.reads, reads + 1, 'pruning idle versions keeps cached parents valid');
});

test('post-turn import retries transient storage errors and logs a permanent one once per chat', async () => {
  resetNativeImportLogForTests();
  const logs = [];
  const log = (...args) => logs.push(args.join(' '));
  const wait = async () => {};
  let calls = 0;
  const flaky = await runNativeHistoryImport({ chatId: 'c1', harness: 'claude', log, wait, run: async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('io'), { code: 'io', retryable: true });
  } });
  assert.deepEqual(flaky, { ok: true, attempts: 3 });
  assert.equal(logs.length, 0);
  const tooLarge = () => { throw Object.assign(new Error('result too large'), { code: 'io', retryable: false, details: { operation: 'result_too_large' } }); };
  for (let i = 0; i < 3; i++) assert.equal((await runNativeHistoryImport({ chatId: 'c1', harness: 'claude', log, wait, run: async () => tooLarge() })).attempts, 1);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /\[claude\] native subagent import failed io result_too_large chat=c1/);
  await runNativeHistoryImport({ chatId: 'c2', harness: 'claude', log, wait, run: async () => tooLarge() });
  assert.equal(logs.length, 2, 'another chat logs its own failure once');
  let busy = 0;
  const exhausted = await runNativeHistoryImport({ chatId: 'c3', harness: 'codex', log, wait, run: async () => { busy += 1; throw Object.assign(new Error('busy'), { code: 'busy' }); } });
  assert.deepEqual([exhausted.ok, busy], [false, 3]);
  assert.equal((await runNativeHistoryImport({ chatId: 'gone', harness: 'codex', log, wait, run: async () => { throw Object.assign(new Error('x'), { code: 'parent_not_found' }); } })).code, 'parent_not_found');
  assert.equal(logs.length, 3);
  assert.equal(isTransientNativeImportError({ code: 'EAGAIN' }), true);
  assert.equal(isTransientNativeImportError({ code: 'native_projection_too_large' }), false);
});
