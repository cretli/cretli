#!/usr/bin/env node
// Realistic performance benchmark (docs/perf-bench.md). Generates a deterministic synthetic SQLite
// dataset into a temp directory the benchmark creates itself, boots the server against it and drives
// the UI route profile, WebSocket chat streams, observe-mode Watchers and batched decision resolves.
// Prints a per-route table, legacy budgets and SLO violations; `--compare` gates p95 and error-rate regressions.
// It never reads or writes the repository data/ directory.
//
//   node scripts/perf-bench.mjs [--mode quick|full] [--seed 1] [--out report.json] [--enforce-slo]
//        [--chats N] [--delegations N] [--decisions N] [--open-decisions N] [--todos N] [--workspaces N]
//        [--history-mb N] [--idle-seconds N] [--load-seconds N] [--concurrency N] [--streams N]
//        [--boot-timeout-seconds N] [--budget k=v,...] [--server-log file] [--keep]
//   node scripts/perf-bench.mjs --compare before.json after.json [--enforce-slo]
//   node scripts/perf-bench.mjs --generate-only /tmp/<new-name> [--history-mb N]
//   node scripts/perf-bench.mjs --table report.json      # markdown summary (docs/perf/baseline.md)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBenchDirectory, bindBenchDataDir, generateSQLiteDataset, releaseBenchDirectory, removeBenchDirectory, SQLITE_SIZES } from './perf/bench/dataset.mjs';
import { gateResult, routeTable, percentile, REGRESSION_LIMITS } from './perf/bench/report.mjs';

export { percentile, generateSQLiteDataset as generateDataset };

export const DEFAULT_SIZES = Object.freeze({
  chats: SQLITE_SIZES.quick.chats, delegations: SQLITE_SIZES.quick.delegations, decisions: SQLITE_SIZES.quick.decisions,
  openDecisions: SQLITE_SIZES.quick.openDecisions, todos: SQLITE_SIZES.quick.todos, workspaces: SQLITE_SIZES.quick.workspaces,
});
export const DEFAULT_BUDGETS = Object.freeze({
  boot_ms: 60000,
  idle_loop_p99_ms: 200,
  idle_elu: 0.25,
  load_latency_p99_ms: 1000,
  load_loop_p99_ms: 500,
  load_error_rate: 0.01,
});

/**
 * Compare measurements with budgets (every budget is an upper bound).
 *
 * @param {Record<string, number>} measured
 * @param {Record<string, number>} budgets
 * @returns {{ name: string, value: number | null, budget: number, pass: boolean }[]}
 */
export function evaluateBudgets(measured, budgets = DEFAULT_BUDGETS) {
  return Object.entries(budgets).map(([name, budget]) => {
    const value = Number.isFinite(measured[name]) ? measured[name] : null;
    // A missing measurement is a failure: an unmeasured budget must not read as PASS.
    return { name, value, budget, pass: value !== null && value <= budget };
  });
}

/** @param {string} spec e.g. "boot_ms=30000,idle_elu=0.1" */
export function parseBudgetOverrides(spec) {
  const out = { ...DEFAULT_BUDGETS };
  for (const part of String(spec || '').split(',').filter(Boolean)) {
    const [key, raw] = part.split('=');
    if (!(key in DEFAULT_BUDGETS)) throw new Error(`Unknown budget: ${key}`);
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid budget value for ${key}: ${raw}`);
    out[key] = value;
  }
  return out;
}

const NUMERIC = Object.freeze({
  '--seed': 'seed', '--chats': 'chats', '--delegations': 'delegations', '--decisions': 'decisions', '--open-decisions': 'openDecisions',
  '--todos': 'todos', '--workspaces': 'workspaces', '--history-mb': 'historyMb', '--idle-seconds': 'idleSeconds',
  '--load-seconds': 'loadSeconds', '--concurrency': 'concurrency', '--streams': 'streams', '--boot-timeout-seconds': 'bootTimeoutSeconds',
});

const OPTION_KEYS = Object.freeze({ '--out': 'out', '--generate-only': 'generateOnly', '--budget': 'budget', '--server-log': 'serverLog', '--table': 'table' });

/** Parse CLI arguments; mode presets fill every value the caller did not set. */
export async function parseArgs(argv) {
  const { MODES } = await import('./perf/bench/run.mjs');
  const set = {};
  const opts = { mode: 'quick', keep: false, out: '', serverLog: '', generateOnly: '', budget: '', table: '', enforceSlo: false, compare: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (NUMERIC[arg]) {
      const raw = argv[++i];
      const value = Number(raw);
      if (raw === undefined || !Number.isSafeInteger(value) || value < 0) throw new Error(`${arg} needs a non-negative integer`);
      set[NUMERIC[arg]] = value;
    } else if (arg === '--mode') {
      opts.mode = String(argv[++i] || '');
      if (!MODES[opts.mode]) throw new Error('--mode must be quick or full');
    } else if (arg === '--keep') opts.keep = true;
    else if (arg === '--enforce-slo') opts.enforceSlo = true;
    else if (arg === '--compare') {
      opts.compare = [argv[++i], argv[++i]];
      if (opts.compare.some((file) => !file)) throw new Error('--compare needs two report files');
    } else if (OPTION_KEYS[arg]) {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} needs a value`);
      opts[OPTION_KEYS[arg]] = value;
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  Object.assign(opts, { seed: 1, bootTimeoutSeconds: 180, ...DEFAULT_SIZES, ...MODES[opts.mode] }, set);
  for (const key of ['chats', 'workspaces', 'concurrency', 'loadSeconds', 'bootTimeoutSeconds']) {
    if (!opts[key]) throw new Error(`--${key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} must be positive`);
  }
  if (opts.chats < opts.workspaces) throw new Error('--chats must be >= --workspaces');
  return opts;
}

function readReport(file) {
  const report = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!report || typeof report.routes !== 'object') throw new Error(`${file} is not a perf-bench report (no routes)`);
  return report;
}

const mib = (bytes) => (Number.isFinite(bytes) ? `${(bytes / 1024 / 1024).toFixed(0)} MiB` : 'n/a');

/** Markdown summary of one report: per-route table plus the server-side measurements. */
export function markdownSummary(report) {
  const server = report.server || {};
  const blocks = Object.entries(server.loopBlocks?.byContext || {}).sort((a, b) => b[1].totalMs - a[1].totalMs);
  const depth = Object.entries(server.storageQueue?.depthMax || {}).map(([p, n]) => `${p} ${n}`).join(', ') || 'n/a';
  const p = report.parameters || {};
  return [
    `Mode \`${report.mode}\`, seed ${report.seed}, revision \`${String(report.materialRevision || '').slice(0, 12)}\`, ${report.generatedAt}.`,
    `Dataset: ${report.dataset?.counts?.chats} chats, ${report.dataset?.counts?.historyEvents} history events (${mib(report.dataset?.counts?.historyTextBytes)} text), ${report.dataset?.counts?.delegations} delegations, ${report.dataset?.counts?.decisions} decision cards (${report.dataset?.counts?.openDecisions} open), ${report.dataset?.counts?.todos} todos in ${p.workspaces} workspaces.`,
    `Load: ${p.loadSeconds} s, ${p.concurrency} UI lanes, ${p.streams} WebSocket streams, ${report.workload?.watchers?.count} observe Watchers; ${report.workload?.requests} requests, ${report.workload?.decisionCards?.resolved}/${report.workload?.decisionCards?.open} cards resolved, ${report.workload?.watchers?.agentStarts} agent starts.`,
    '',
    routeTable(report),
    '',
    '| Server measurement | Value |',
    '| --- | --- |',
    `| Boot | ${report.measured?.boot_ms} ms |`,
    `| Event-loop delay p99 (1 min window, max) | ${server.eventLoopDelayP99Ms?.max ?? 'n/a'} ms |`,
    `| ELU (1 min window, max) | ${server.elu?.max ?? 'n/a'} |`,
    `| Heap used (max) | ${mib(server.heapUsedBytes?.max)} |`,
    `| RSS (last) | ${mib(server.rssBytes)} |`,
    `| Storage queue depth (max per priority) | ${depth} |`,
    `| Stream messages persisted / failed | ${report.workload?.websocket?.driver?.persisted ?? 'n/a'} / ${report.workload?.websocket?.driver?.persistErrors ?? 'n/a'}${report.workload?.websocket?.driver?.lastError ? ` (\`${report.workload.websocket.driver.lastError}\`)` : ''} |`,
    `| Watcher tick decisions | ${Object.entries(report.workload?.watchers?.decisions || {}).map(([k, n]) => `${k} ${n}`).join(', ') || 'n/a'} |`,
    `| Loop blocks (distinct, as recorded by the server) | ${server.loopBlocks?.distinct ?? 'n/a'} |`,
    ...blocks.slice(0, 8).map(([ctx, row]) => `| Loop blocks: \`${ctx}\` | ${row.count} blocks, total ${row.totalMs} ms, max ${row.maxMs} ms |`),
    ...(report.workload?.background || []).map((job) => `| Background ${job.name} | ${job.ok ? 'ok' : 'failed'}, ${job.ms} ms |`),
  ].join('\n');
}

/** Print the gate result in a readable form. */
function printGate(result, log) {
  for (const row of result.rows || []) {
    log(`${row.regressed ? 'REGRESSION' : 'ok        '} ${row.route}: p95 ${row.before} -> ${row.after} ms (${row.deltaMs >= 0 ? '+' : ''}${row.deltaMs} ms, ${row.deltaPct ?? 'n/a'}%); errors ${row.beforeErrorRate * 100}% -> ${row.afterErrorRate * 100}%${row.errorsRegressed ? ' ERROR-RATE REGRESSION' : ''}${row.latencyRegressed ? ' P95 REGRESSION' : ''}`);
  }
  for (const route of result.missing) log(`MISSING    ${route}: measured before, no samples after`);
  for (const v of result.slo) log(`SLO ${result.enforceSlo ? 'FAIL' : 'over'}   ${v.route}: ${v.metric} ${v.value ?? 'n/a'} ms >= ${v.limit} ms`);
}

/**
 * `--generate-only <dir>`: build the dataset in an owned temp root, then move it to `<dir>`, which must be
 * a new name directly in the OS temp directory (never an existing directory and never data/).
 */
async function generateOnly(opts, log) {
  const requested = path.resolve(opts.generateOnly);
  const tmp = fs.realpathSync(os.tmpdir());
  if (path.dirname(requested) !== tmp || fs.existsSync(requested)) {
    throw new Error(`Refusing --generate-only ${requested}: it must be a new name directly in ${tmp}`);
  }
  const owner = createBenchDirectory();
  bindBenchDataDir(owner);
  try {
    const result = await generateSQLiteDataset({
      dir: owner.dir, seed: opts.seed, chats: opts.chats, delegations: opts.delegations, decisions: opts.decisions,
      openDecisions: opts.openDecisions, todos: opts.todos, workspaces: opts.workspaces, historyMb: opts.historyMb,
    });
    fs.renameSync(releaseBenchDirectory(owner), requested);
    log(JSON.stringify({ root: requested, counts: result.counts, files: result.files.length }));
  } catch (error) {
    try { removeBenchDirectory(owner); } catch { /* already released or moved */ }
    throw error;
  }
}

/** @returns {Promise<number>} process exit code: 0 pass, 1 gate/budget/workload failure, 2 run error */
export async function main(argv = process.argv.slice(2), log = console.log) {
  const opts = await parseArgs(argv);
  if (opts.compare) {
    const [before, after] = opts.compare.map(readReport);
    const result = gateResult(before, after, { enforceSlo: opts.enforceSlo });
    printGate(result, log);
    log(`RESULT: ${result.code === 0 ? 'PASS' : 'FAIL'} (regression = p95 +${REGRESSION_LIMITS.ratio * 100}% and +${REGRESSION_LIMITS.ms} ms, or any increase in errors/count)`);
    return result.code;
  }
  if (opts.table) { log(markdownSummary(readReport(opts.table))); return 0; }
  if (opts.generateOnly) { await generateOnly(opts, log); return 0; }

  const { runBenchmark } = await import('./perf/bench/run.mjs');
  const report = await runBenchmark(opts, { log });
  report.budgets = evaluateBudgets(report.measured, parseBudgetOverrides(opts.budget));
  const gate = gateResult(null, report, { enforceSlo: opts.enforceSlo });
  report.sloViolations = gate.slo;
  const budgetsPass = report.budgets.every((row) => row.pass);
  report.pass = gate.code === 0 && budgetsPass && report.workload.failures.length === 0;
  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true });
    fs.writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    log(`report: ${opts.out}`);
  }
  log(routeTable(report));
  for (const r of report.budgets) log(`${r.pass ? 'PASS' : 'FAIL'} ${r.name}: ${r.value ?? 'n/a'} (budget <= ${r.budget})`);
  printGate(gate, log);
  for (const failure of report.workload.failures) log(`WORKLOAD FAIL ${failure}`);
  log(report.pass ? 'RESULT: PASS' : 'RESULT: FAIL');
  return report.pass ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => { console.error(error?.message || error); process.exitCode = 2; });
}
