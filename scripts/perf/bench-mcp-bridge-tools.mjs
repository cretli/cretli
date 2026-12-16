#!/usr/bin/env node
// Micro-benchmark of builtin Cretli MCP tools as served by POST /api/mcp/bridge/call.
//
// Generates the deterministic synthetic SQLite dataset of the realistic perf bench (scripts/perf/bench/dataset.mjs)
// into an owned temp directory, then calls each builtin tool in-process through callContextTool (the same path the
// bridge route uses) and measures, per tool, wall latency and the longest synchronous event-loop block observed while
// the call ran. Prints a top-10 table by total block time. It never reads or writes the repository data/ directory.
//
//   node scripts/perf/bench-mcp-bridge-tools.mjs [--iterations 20] [--todos 2000] [--chats 20000]
//        [--delegations 10000] [--history-mb 20] [--tools todo_list,todo_show] [--out report.json]
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createBenchDirectory, bindBenchDataDir, generateSQLiteDataset, removeBenchDirectory, chatId, todoId } from './bench/dataset.mjs';

function parseArgs(argv) {
  const opts = { iterations: 20, todos: 2000, chats: 20000, delegations: 10000, historyMb: 20, tools: '', out: '', seed: 1 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '').replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (!(key in opts)) throw new Error(`Unknown option ${argv[i]}`);
    const raw = argv[++i];
    opts[key] = typeof opts[key] === 'number' ? Number(raw) : String(raw || '');
  }
  return opts;
}

/** p-th percentile of a numeric array (nearest rank). */
export function pct(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))];
}

/**
 * Run `fn` and return its wall time and the longest gap between two consecutive 1 ms timer
 * ticks while it ran (an upper bound of the longest synchronous block it caused).
 */
export async function measureCall(fn) {
  let maxGap = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last - 1);
    last = now;
  }, 1);
  const started = performance.now();
  let error = '';
  try { await fn(); } catch (err) { error = String(err?.message || err); }
  const end = performance.now();
  // Account for a block that ended the call before the timer could fire again.
  maxGap = Math.max(maxGap, end - last - 1);
  clearInterval(timer);
  return { wallMs: end - started, blockMs: Math.max(0, maxGap), error };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const owner = createBenchDirectory();
  process.env.HOME = owner.home;
  bindBenchDataDir(owner);
  try {
    const seed = opts.seed;
    const genStarted = Date.now();
    const generated = await generateSQLiteDataset({
      dir: owner.dir, seed, chats: opts.chats, delegations: opts.delegations, todos: opts.todos,
      workspaces: 4, decisions: 2000, openDecisions: 50, historyMb: opts.historyMb,
    });
    console.error(`dataset generated in ${Date.now() - genStarted} ms`);
    const { getChatByIdAsync } = await import('../../lib/persist/chats-persist.js');
    const { buildMcpRuntimeContext } = await import('../../lib/mcp/mcp-session.js');
    const { rememberMcpExecutionContext } = await import('../../lib/mcp/mcp-execution-registry.js');
    const { callContextTool } = await import('../../lib/mcp/mcp-service.js');
    const { BUILTIN_CRETILI_SERVER_ID } = await import('../../lib/mcp/mcp-config.js');
    const { setBuiltinMcpRuntimeDeps } = await import('../../lib/mcp/builtin/runtime-deps.js');
    const { resolveDataPath } = await import('../../lib/runtime-paths.js');
    setBuiltinMcpRuntimeDeps({ dataDir: resolveDataPath(), taskRuns: new Map(), loadTasksForWorkspace: () => ({ tasks: [] }), workspaceDirForAgent: () => '' });
    const chat = await getChatByIdAsync(chatId(seed, 0));
    if (!chat) throw new Error('synthetic chat 0 not found');
    const room = { sessionKey: chat.cursorSessionId || 'bench', chatId: chat.id, cwd: chat.workspaceFolder, sdkMode: 'agent', transport: 'sdk' };
    const context = buildMcpRuntimeContext({ chat, room, harness: 'sdk', mode: 'agent' });
    rememberMcpExecutionContext(context);
    const todo = todoId(seed, 0, 45);
    /** @type {Array<[string, Record<string, any>]>} */
    const scenarios = [
      ['todo_list', {}],
      ['todo_list', { status: 'ready', limit: 50 }],
      ['todo_list', { query: 'todo 0/1' }],
      ['todo_next_ready', {}],
      ['todo_show', { todo_id: todo }],
      ['todo_show', { todo_id: todo, compact: true }],
      ['delegation_list', {}],
      ['delegation_list', { scope: 'tree' }],
      ['watcher_show', {}],
      ['watcher_status', {}],
      ['chat_history', { chat: chat.id }],
      ['chat_list', {}],
      ['chat_show', { chat: chat.id }],
      ['workflow_show', {}],
      ['wmem_list', {}],
      ['model_pick', { role: 'review' }],
      ['harness_list', {}],
    ];
    const wanted = new Set(String(opts.tools || '').split(',').filter(Boolean));
    const rows = new Map();
    for (const [tool, args] of scenarios) {
      if (wanted.size && !wanted.has(tool)) continue;
      const label = `${tool} ${JSON.stringify(args)}`;
      const samples = [];
      let error = '';
      let bytes = 0;
      for (let i = 0; i < opts.iterations; i += 1) {
        let result;
        const m = await measureCall(async () => { result = await callContextTool(context, BUILTIN_CRETILI_SERVER_ID, tool, args); });
        // Include the bridge's own JSON serialization of the result in the measurement.
        const s = await measureCall(async () => { bytes = JSON.stringify(result || {}).length; });
        samples.push({ wallMs: m.wallMs + s.wallMs, blockMs: Math.max(m.blockMs, s.blockMs) });
        if (m.error || result?.ok === false) error = m.error || String(result?.error || '').slice(0, 120);
      }
      const walls = samples.map((x) => x.wallMs);
      const blocks = samples.map((x) => x.blockMs);
      rows.set(label, {
        tool, args, bytes, error,
        wall: { p50: pct(walls, 0.5), p95: pct(walls, 0.95), max: Math.max(...walls) },
        block: { p50: pct(blocks, 0.5), p95: pct(blocks, 0.95), max: Math.max(...blocks), totalMs: blocks.reduce((a, b) => a + b, 0) },
      });
    }
    const top = [...rows.entries()].sort((a, b) => b[1].block.totalMs - a[1].block.totalMs);
    const f = (n) => n.toFixed(1);
    console.log(`| Tool call | wall p95 ms | block p95 ms | block max ms | total block ms | result KiB | error |`);
    console.log(`| --- | ---: | ---: | ---: | ---: | ---: | --- |`);
    for (const [label, r] of top.slice(0, Math.max(10, top.length))) {
      console.log(`| \`${label}\` | ${f(r.wall.p95)} | ${f(r.block.p95)} | ${f(r.block.max)} | ${f(r.block.totalMs)} | ${(r.bytes / 1024).toFixed(0)} | ${r.error} |`);
    }
    if (opts.out) fs.writeFileSync(opts.out, JSON.stringify({ generatedAt: new Date().toISOString(), options: opts, counts: generated?.counts, rows: Object.fromEntries(rows) }, null, 2));
  } finally {
    removeBenchDirectory(owner);
  }
  process.exit(0);
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
