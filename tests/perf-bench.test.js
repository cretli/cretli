import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateBudgets, parseBudgetOverrides, parseArgs, percentile, generateDataset, DEFAULT_BUDGETS, DEFAULT_SIZES } from '../scripts/perf-bench.mjs';
import { generateSQLiteDataset } from '../scripts/perf/bench/dataset.mjs';
import { MODES } from '../scripts/perf/bench/run.mjs';

test('budgets: PASS within, FAIL over, FAIL when unmeasured', () => {
  const ok = Object.fromEntries(Object.entries(DEFAULT_BUDGETS).map(([k, v]) => [k, v / 2]));
  assert.ok(evaluateBudgets(ok).every((r) => r.pass));
  const over = evaluateBudgets({ ...ok, boot_ms: DEFAULT_BUDGETS.boot_ms + 1 });
  assert.equal(over.find((r) => r.name === 'boot_ms').pass, false);
  const missing = { ...ok };
  delete missing.idle_elu;
  assert.equal(evaluateBudgets(missing).find((r) => r.name === 'idle_elu').pass, false);
});

test('budget overrides and percentile', () => {
  assert.equal(parseBudgetOverrides('boot_ms=5').boot_ms, 5);
  assert.throws(() => parseBudgetOverrides('nope=1'), /Unknown budget/);
  assert.throws(() => parseBudgetOverrides('boot_ms=-1'), /Invalid budget value/);
  assert.equal(percentile([1, 2, 3, 4, 100], 99), 100);
  assert.equal(percentile([], 50), 0);
});

test('the dataset generator export is the SQLite generator', () => {
  assert.equal(generateDataset, generateSQLiteDataset);
  assert.deepEqual(
    { chats: DEFAULT_SIZES.chats, delegations: DEFAULT_SIZES.delegations, decisions: DEFAULT_SIZES.decisions, openDecisions: DEFAULT_SIZES.openDecisions, todos: DEFAULT_SIZES.todos, workspaces: DEFAULT_SIZES.workspaces },
    { chats: 20000, delegations: 10000, decisions: 20000, openDecisions: 50, todos: 2000, workspaces: 12 },
  );
});

test('modes fill defaults; legacy options still override them', async () => {
  const quick = await parseArgs([]);
  assert.equal(quick.mode, 'quick');
  assert.equal(quick.historyMb, MODES.quick.historyMb);
  assert.equal(quick.loadSeconds, MODES.quick.loadSeconds);
  assert.equal(quick.bootTimeoutSeconds, 180);
  const full = await parseArgs(['--mode', 'full']);
  assert.ok(full.historyMb >= 1024, 'full mode writes several GB of history');
  assert.ok(full.loadSeconds > quick.loadSeconds);
  // Every option documented before the SQLite rewrite is still accepted.
  const legacy = await parseArgs(['--chats', '500', '--delegations', '300', '--todos', '100', '--idle-seconds', '10', '--load-seconds', '5',
    '--concurrency', '4', '--boot-timeout-seconds', '60', '--keep', '--budget', 'boot_ms=30000']);
  assert.deepEqual(
    [legacy.chats, legacy.delegations, legacy.todos, legacy.idleSeconds, legacy.loadSeconds, legacy.concurrency, legacy.bootTimeoutSeconds, legacy.keep, legacy.budget],
    [500, 300, 100, 10, 5, 4, 60, true, 'boot_ms=30000'],
  );
  const flags = await parseArgs(['--mode', 'full', '--load-seconds', '30', '--enforce-slo', '--out', 'x.json', '--seed', '9']);
  assert.deepEqual([flags.loadSeconds, flags.enforceSlo, flags.out, flags.seed, flags.mode], [30, true, 'x.json', 9, 'full']);
  const compare = await parseArgs(['--compare', 'a.json', 'b.json']);
  assert.deepEqual(compare.compare, ['a.json', 'b.json']);
});

test('invalid arguments are rejected', async () => {
  await assert.rejects(parseArgs(['--mode', 'slow']), /quick or full/);
  await assert.rejects(parseArgs(['--chats', '-1']), /non-negative integer/);
  await assert.rejects(parseArgs(['--chats', '5', '--workspaces', '12']), /--chats must be >= --workspaces/);
  await assert.rejects(parseArgs(['--compare', 'a.json']), /two report files/);
  await assert.rejects(parseArgs(['--load-seconds', '0']), /must be positive/);
  await assert.rejects(parseArgs(['--nope']), /Unknown argument/);
});

test('read metrics are opt-in, count UTF-8 bytes and never serialize twice or retain content', async () => {
  const { startReadMetrics, observeJson, readTimer } = await import('../lib/server-health/read-phases.js');
  const response = {
    json(data) { return this.send(JSON.stringify(data)); },
    send(body) { return body; },
  };
  const original = response.json;
  observeJson(response, 'batch.');
  assert.equal(response.json, original);
  assert.equal(readTimer('batch.'), null);
  const metrics = startReadMetrics();
  let calls = 0;
  observeJson(response, 'batch.');
  const result = response.json({ toJSON() { calls++; return 'synthetic-🎈'; } });
  assert.equal(calls, 1);
  assert.equal(metrics['batch.bytes'].sum, Buffer.byteLength(result));
  assert.equal(metrics['batch.json'].count, 1);
  assert.ok(!JSON.stringify(metrics).includes('synthetic'));
  assert.equal(Object.keys(startReadMetrics()).length, 0);
});
