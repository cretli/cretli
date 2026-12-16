import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compareReports, gateResult, sloViolations, routeTable, REQUIRED_ROUTES, PERF_SLO } from '../scripts/perf/bench/report.mjs';
import { PERF_SLO as LIB_SLO } from '../lib/server-health/slo.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'scripts', 'perf-bench.mjs');

/** Minimal report with one interactive route at the given p95 (p99 kept under the SLO). */
const report = (p95, route = 'GET /api/decisions', extra = {}) => ({
  schema: 'cretli-perf-bench-v2',
  routes: { [route]: { count: 100, errors: 0, p50: p95 / 2, p95, p99: Math.min(p95 * 1.5, 900), ...extra } },
});

function cli(before, after, ...flags) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'perf-compare-test-'));
  try {
    const a = path.join(dir, 'before.json');
    const b = path.join(dir, 'after.json');
    fs.writeFileSync(a, JSON.stringify(before));
    fs.writeFileSync(b, JSON.stringify(after));
    const res = spawnSync(process.execPath, [CLI, '--compare', a, b, ...flags], { cwd: REPO, encoding: 'utf8', timeout: 60_000 });
    return { code: res.status, out: `${res.stdout}${res.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('SLO thresholds come from lib/server-health/slo.js', () => {
  assert.equal(PERF_SLO, LIB_SLO);
});

test('regression gate: +25% (and > 20 ms) fails, +10% and +5 ms pass', () => {
  assert.equal(gateResult(report(100), report(125)).code, 1);
  assert.equal(compareReports(report(100), report(125)).regressions[0].route, 'GET /api/decisions');
  assert.equal(gateResult(report(100), report(110)).code, 0, '10% slower stays under the 20% limit');
  assert.equal(gateResult(report(10), report(15)).code, 0, '+5 ms is noise even at +50%');
  assert.equal(gateResult(report(1000), report(1019)).code, 0, '+19 ms on a slow route is not a regression');
  assert.equal(gateResult(report(100), report(80)).code, 0, 'an improvement passes');
});

test('error-rate gate uses errors/count independently of p95 and rounded errorRate', () => {
  const route = 'GET /api/decisions';
  const before = report(100, route, { count: 100000, errors: 1, errorRate: 0 });
  const after = report(100, route, { count: 100000, errors: 2, errorRate: 0 });
  const result = gateResult(before, after);
  assert.equal(result.code, 1);
  assert.equal(result.regressions[0].latencyRegressed, false);
  assert.equal(result.regressions[0].errorsRegressed, true);
  assert.equal(result.rows[0].beforeErrorRate, 1 / 100000);
  assert.equal(result.rows[0].afterErrorRate, 2 / 100000);
  assert.equal(gateResult(before, report(1, route, { count: 100000, errors: 2 })).code, 1, 'fast failures cannot look like an improvement');
  assert.equal(gateResult(before, report(100, route, { count: 200000, errors: 2 })).code, 0, 'equal ratios with different counts pass');
  assert.equal(gateResult(after, before).code, 0, 'decreasing error rate passes');
  assert.equal(gateResult(after, after).code, 0, 'an existing nonzero error rate is legal');
  const mixedBefore = { routes: { ...before.routes, ...report(100, 'GET /api/todos', { errors: 50 }).routes } };
  const mixedAfter = { routes: { ...after.routes, ...report(100, 'GET /api/todos', { errors: 0 }).routes } };
  assert.equal(gateResult(mixedBefore, mixedAfter).code, 1, 'improvement on another route cannot hide a regression');
});

test('CLI identifies error-rate regressions and table displays errors/count', () => {
  const before = report(100, 'GET /api/decisions', { errors: 1 });
  const after = report(100, 'GET /api/decisions', { errors: 2 });
  const result = cli(before, after);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, /errors 1% -> 2% ERROR-RATE REGRESSION/);
  assert.match(result.out, /RESULT: FAIL/);
  assert.equal(cli(after, after).code, 0);
  assert.equal(cli(after, before).code, 0);
  assert.match(routeTable(after), /Error rate/);
  assert.match(routeTable(after), /2\/100 \(2%\)/);
});

test('a route measured before but missing after fails the gate', () => {
  const result = gateResult(report(50), report(50, 'GET /api/todos'));
  assert.equal(result.code, 1);
  assert.deepEqual(result.missing, ['GET /api/decisions']);
  assert.equal(gateResult(report(50), report(50, 'GET /api/decisions', { count: 0 })).code, 1);
});

test('SLO violations are always reported but only fail with enforceSlo', () => {
  const slow = report(PERF_SLO.interactiveP95Ms + 50);
  assert.equal(sloViolations(slow).length, 1);
  assert.equal(gateResult(slow, slow).code, 0);
  assert.equal(gateResult(slow, slow, { enforceSlo: true }).code, 1);
  // /api/health has its own, stricter target.
  assert.equal(sloViolations(report(PERF_SLO.healthMs + 1, 'GET /api/health'))[0].limit, PERF_SLO.healthMs);
  assert.equal(gateResult(null, report(50, 'GET /api/health', { p99: 101 }), { enforceSlo: true }).code, 1);
  // An unmeasured route is a violation, never "within target".
  assert.equal(sloViolations(report(null))[0].value, null);
  assert.match(routeTable(slow), /\*\*over\*\*/);
});

test('CLI --compare exit codes', () => {
  assert.equal(cli(report(100), report(125)).code, 1);
  const ok = cli(report(100), report(110));
  assert.equal(ok.code, 0, ok.out);
  assert.equal(cli(report(10), report(15)).code, 0);
  const slow = report(PERF_SLO.interactiveP95Ms + 50);
  const printed = cli(slow, slow);
  assert.equal(printed.code, 0);
  assert.match(printed.out, /SLO over/);
  assert.equal(cli(slow, slow, '--enforce-slo').code, 1);
});

test('committed baselines cover every benchmark route, including the root plan "Stan" table', () => {
  const stan = ['POST /api/decisions/:id', 'GET /api/decisions', 'GET /api/workspace-watcher', 'GET /api/native-subagents/discovery',
    'GET /api/chats/:parentId/native-subagents', 'POST /api/chats/history-batch'];
  for (const route of stan) assert.ok(REQUIRED_ROUTES.includes(route), route);
  const files = ['baseline-quick.json', 'baseline-full.json'].map((f) => path.join(REPO, 'docs', 'perf', f));
  for (const file of files) assert.ok(fs.existsSync(file), `${path.basename(file)} must exist`);
  for (const file of files) {
    const baseline = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(baseline.schema, 'cretli-perf-bench-v2');
    for (const route of REQUIRED_ROUTES) {
      assert.ok(baseline.routes[route]?.count > 0, `${path.basename(file)} has samples for ${route}`);
      assert.ok(Number.isFinite(baseline.routes[route].p95), `${path.basename(file)} has p95 for ${route}`);
    }
    // A baseline compared with itself never regresses.
    assert.equal(gateResult(baseline, baseline).code, 0);
  }
});
