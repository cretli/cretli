#!/usr/bin/env node
/**
 * End-to-end latency of `chat_find` (leaf 4 gate: p95 <= 500 ms on warm repetitions of the golden set).
 *
 * The timed region is one call of the real MCP handler (`createCretliMcpToolHandlers(createInProcessMcpClient(...))
 * .chat_find`), exactly as a harness chat reaches it in the server process:
 *  - argument validation and the session workspace context;
 *  - the chat list from the production chat store (`peekMcpChatRows`, chats backend of a data dir);
 *  - access scope resolution (lib/chat-search/chat-find.js);
 *  - the index status through the service (`getChatSearchServiceStatus` -> the real indexer's `status()` -> an
 *    `indexStats` round trip to the index worker);
 *  - the search round trip to a worker thread that owns the index connection and runs the query engine (the
 *    production shape of lib/chat-search/sqlite-worker.js: structured-clone request and reply);
 *  - the 8 KB response shaping and the MCP result envelope.
 * Not included: the MCP JSON-RPC transport framing between the harness and the server.
 *
 * Data never written: the index is opened with `readOnly: true`; the chat list the production chat store serves is
 * seeded into a fresh temporary data dir (a legacy-format list there, so the store needs no migration of live data).
 * Chats live in SQLite since B5.4, so live mode never guesses a `data/chats.json`: pass an explicit chat list export
 * with `--chats` (a JSON `{ "chats": [...] }` object or a bare array, e.g. the body of `GET /api/chats`).
 *
 *   node scripts/chat-find-e2e-bench.mjs --chats <chat-list.json> [--db <index.sqlite>]   # live index, read-only
 *     (default --db: <data dir>/storage/chat-search.sqlite)
 *   node scripts/chat-find-e2e-bench.mjs --fixture [corpus.json] [--noise 2000]   # in-memory index + synthetic chat list
 *   options: --golden <file> --reps 5 --json --help
 *
 * Two passes over every golden query: scope=all, and scope=workspace from a session in the workspace with the most
 * chats (the largest id allow-list the engine filters on). Exit code 1 when a pass has p95 > 500 ms or an answer
 * exceeds 8 KB.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_P95_MS = 500;

if (!isMainThread) {
  // Worker: own the connection like the production index worker; answer { id, method, args } with { id, result | error }.
  const { createChatSearchQuery } = await import('../lib/chat-search/query.js');
  const { createChatSearchIndexStore } = await import('../lib/chat-search/index-store.js');
  const { createChatSearchReconciler } = await import('../lib/chat-search/reconcile.js');
  let db;
  if (workerData.fixture) {
    const { buildCorpusIndex, readCorpus } = await import('../tests/helpers/chat-search-corpus.js');
    db = buildCorpusIndex(readCorpus(workerData.fixture), { noiseChats: workerData.noise }).db;
  } else {
    db = new DatabaseSync(workerData.file, { readOnly: true });
    db.exec('PRAGMA query_only = 1');
  }
  const indexStore = createChatSearchIndexStore(db);
  // No history source: indexStats reports sourceChats = null, every other figure is read from the index.
  const reconciler = createChatSearchReconciler({ db, store: indexStore, sourceFile: null, legacyDir: null });
  const engine = createChatSearchQuery(db);
  const methods = {
    search: (args) => engine.search({ ...args, now: workerData.now }),
    indexStats: () => reconciler.indexStats(),
  };
  const meta = workerData.fixture ? db.prepare('SELECT chat_id, workspace_key, archived, title FROM chat_meta').all() : null;
  parentPort.postMessage({ type: 'ready', meta });
  parentPort.on('message', ({ id, method, args }) => {
    try { parentPort.postMessage({ id, result: methods[method](...(args ?? [])) }); } catch (error) {
      parentPort.postMessage({ id, error: { message: String(error?.message ?? error), code: error?.code ?? 'CHAT_SEARCH_ERROR' } });
    }
  });
} else {
  main().catch((error) => { console.error(error); process.exit(2); });
}

function parseArgs(argv) {
  const out = { reps: 5, json: false, golden: path.join(ROOT, 'tests/fixtures/chat-search-golden.json'), db: null, chats: null, fixture: null, noise: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--reps') out.reps = Math.max(1, Number(next()) || 5);
    else if (a === '--json') out.json = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--golden') out.golden = path.resolve(next());
    else if (a === '--db') out.db = path.resolve(next());
    else if (a === '--chats') out.chats = path.resolve(next());
    else if (a === '--noise') out.noise = Math.max(0, Number(next()) || 0);
    else if (a === '--fixture') {
      const peek = argv[i + 1];
      out.fixture = peek && !peek.startsWith('--') ? path.resolve(argv[++i]) : path.join(ROOT, 'tests/fixtures/chat-search-corpus.json');
    } else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

/** @param {number[]} values @param {number} q */
function percentile(values, q) {
  if (!values.length) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}
const round = (v) => Math.round(v * 100) / 100;

// A hoisted function declaration, not a const: main() starts before module-level consts are initialized.
function usage() {
  return `Usage:
  node scripts/chat-find-e2e-bench.mjs --chats <chat-list.json> [--db <index.sqlite>]   live index, read-only
  node scripts/chat-find-e2e-bench.mjs --fixture [corpus.json] [--noise 2000]          in-memory index
Options: --golden <file> --reps 5 --json --help
--chats is required in live mode (chats live in SQLite; there is no chats.json default). It takes a JSON
{ "chats": [...] } object or a bare array, e.g. the saved body of GET /api/chats. Nothing in the data dir is written.`;
}

/** @param {string} file @returns {any[]} */
function readChatList(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const chats = Array.isArray(parsed) ? parsed : parsed?.chats;
  if (!Array.isArray(chats)) throw new Error(`--chats ${file}: expected a JSON array or { "chats": [...] }`);
  return chats;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(usage());
    process.exit(0);
  }
  const golden = JSON.parse(fs.readFileSync(opts.golden, 'utf8'));
  const liveDataDir = process.env.CRETLI_DATA_DIR ? path.resolve(process.env.CRETLI_DATA_DIR) : path.join(ROOT, 'data');
  /** @type {Record<string, any>} */
  const data = { fixture: opts.fixture, noise: opts.noise, now: undefined };
  let source;
  /** @type {any[] | null} */
  let liveChats = null;
  if (opts.fixture) {
    data.now = JSON.parse(fs.readFileSync(opts.fixture, 'utf8')).now;
    source = `fixture ${path.relative(ROOT, opts.fixture)}${opts.noise ? ` + ${opts.noise} noise chats` : ''}`;
  } else {
    if (!opts.chats) {
      console.error(`chat-find-e2e-bench: live mode needs --chats <chat-list.json> (or use --fixture)\n\n${usage()}`);
      process.exit(2);
    }
    data.file = opts.db ?? path.join(liveDataDir, 'storage', 'chat-search.sqlite');
    for (const file of [data.file, opts.chats]) {
      if (!fs.existsSync(file)) {
        console.error(`chat-find-e2e-bench: not found: ${file} (use --db/--chats or --fixture)`);
        process.exit(2);
      }
    }
    liveChats = readChatList(opts.chats);
    source = `${path.relative(ROOT, data.file) || data.file} + ${path.relative(ROOT, opts.chats) || opts.chats}`;
  }

  // A private data dir BEFORE any persistence module loads (paths resolve at import time).
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-find-bench-'));
  process.env.CRETLI_DATA_DIR = tmpDataDir;
  process.env.CURSOR_REMOTE_DATA_DIR = tmpDataDir;

  const worker = new Worker(new URL(import.meta.url), { workerData: data });
  /** @type {Map<number, { resolve: Function, reject: Function }>} */
  const pending = new Map();
  let seq = 0;
  const ready = new Promise((resolve, reject) => {
    worker.on('error', reject);
    worker.on('message', (msg) => {
      if (msg?.type === 'ready') return resolve(msg.meta);
      const waiter = pending.get(msg.id);
      if (!waiter) return;
      pending.delete(msg.id);
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else waiter.resolve(msg.result);
    });
  });
  const fixtureMeta = /** @type {any[] | null} */ (await ready);
  const call = (method, ...args) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, method, args });
  });

  // Seed the chat list the production chat store will serve in the PRIVATE temp data dir (never the live one): the
  // explicit --chats export, or one synthesized from the fixture.
  const chats = liveChats ?? fixtureMeta.map((m) => ({
    id: m.chat_id, title: m.title || m.chat_id, workspaceFolder: `/ws/${m.workspace_key || 'none'}`, agentTransport: 'sdk',
    createdAt: '2026-01-01T00:00:00.000Z', ...(m.archived === 1 ? { archivedAt: '2026-01-02T00:00:00.000Z' } : {}),
  }));
  fs.writeFileSync(path.join(tmpDataDir, 'chats.json'), JSON.stringify({ chats }));

  const { createChatSearchIndexer } = await import('../lib/chat-search/indexer.js');
  const { setChatSearchIndexerForTests } = await import('../lib/chat-search/chat-search-service.js');
  const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
  const { createCretliMcpToolHandlers } = await import('../lib/mcp/mcp-builtin-tools.js');
  const { peekMcpChatRows } = await import('../lib/mcp/mcp-chat-rows.js');
  const { CHAT_FIND_MAX_RESPONSE_BYTES } = await import('../lib/chat-search/chat-find.js');

  // The real indexer driver over a worker-backed store. It is never started (no hook, sweep or writes), so its
  // status() is the production code path: an indexStats round trip plus the in-memory state (`starting`).
  const store = { search: (params) => call('search', params), indexStats: () => call('indexStats') };
  const indexer = createChatSearchIndexer({ store, backendKind: () => 'sqlite', controlGeneration: () => '', isPaused: () => false, log: () => {} });
  setChatSearchIndexerForTests(indexer, store);

  const rows = /** @type {any[]} */ (await peekMcpChatRows({ includeArchived: true }));
  const counts = new Map();
  for (const c of rows) {
    const folder = String(c.workspaceFolder || '');
    if (folder) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  const [bigWs, bigCount] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['/ws/none', 0];
  const handlersFor = (workspaceFolder) => createCretliMcpToolHandlers(
    createInProcessMcpClient({ harness: 'sdk', chatId: '', workspaceFolder }), { chatId: '', workspaceFolder, mode: 'agent' });

  const passes = [
    { name: 'all', extra: { scope: 'all' }, handlers: handlersFor(bigWs) },
    { name: 'workspace', extra: {}, handlers: handlersFor(bigWs) },
  ];
  const summary = { source, chats: rows.length, queries: golden.queries.length, reps: opts.reps, workspace_chats: bigCount, target_p95_ms: TARGET_P95_MS };
  let pass = true;
  let maxBytes = 0;
  let errors = 0;
  let indexState = null;
  for (const p of passes) {
    const times = [];
    for (const q of golden.queries) {
      const args = { ...(q.groups ? { groups: q.groups } : { query: q.query }), ...p.extra };
      const once = async () => {
        const res = await p.handlers.chat_find(args);
        if (res.isError) errors += 1;
        indexState = res.structuredContent?.index_status?.state ?? indexState;
        return Buffer.byteLength(res.content[0].text) + Buffer.byteLength(JSON.stringify(res.structuredContent ?? {}));
      };
      await once(); // warm-up, not timed
      for (let r = 0; r < opts.reps; r += 1) {
        const t0 = process.hrtime.bigint();
        const bytes = await once();
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        maxBytes = Math.max(maxBytes, bytes);
      }
    }
    const p95 = percentile(times, 0.95);
    summary[`${p.name}_p50_ms`] = round(percentile(times, 0.5));
    summary[`${p.name}_p95_ms`] = round(p95);
    summary[`${p.name}_p99_ms`] = round(percentile(times, 0.99));
    summary[`${p.name}_max_ms`] = round(Math.max(...times));
    if (!(p95 <= TARGET_P95_MS)) pass = false;
  }
  summary.max_response_bytes = maxBytes;
  summary.errors = errors;
  summary.index_state = indexState;
  if (maxBytes > CHAT_FIND_MAX_RESPONSE_BYTES || errors > 0) pass = false;
  setChatSearchIndexerForTests(null);
  await worker.terminate();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
  console.log(opts.json ? JSON.stringify({ summary, pass }, null, 2) : JSON.stringify(summary));
  if (!opts.json) console.log(pass ? 'PASS' : `FAIL (target: p95 <= ${TARGET_P95_MS} ms per pass, response <= ${CHAT_FIND_MAX_RESPONSE_BYTES} bytes, no errors)`);
  process.exit(pass ? 0 : 1);
}
