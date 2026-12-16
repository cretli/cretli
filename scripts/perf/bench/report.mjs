// Pure report helpers of the realistic load benchmark: per-route summaries, SLO evaluation,
// before/after comparison and the markdown table. No I/O, so the regression gate is unit-tested.
import { PERF_SLO } from '../../../lib/server-health/slo.js';

export { PERF_SLO };

/** Benchmark report schema written by `--out` and read by `--compare`. */
export const REPORT_SCHEMA = 'cretli-perf-bench-v2';

/** UI routes the load profile drives; the baseline must cover every one of them. */
export const REQUIRED_ROUTES = Object.freeze([
  'GET /api/health',
  'GET /api/workspace-watcher',
  'GET /api/workspace-watcher/blocked',
  'POST /api/workspace-watcher/tick',
  'GET /api/decisions',
  'POST /api/decisions/:id',
  'POST /api/chats/history-batch',
  'GET /api/native-subagents/discovery',
  'GET /api/chats/:parentId/native-subagents',
  'GET /api/chats/agent-states',
  'GET /api/todos',
  'GET /api/chats',
  'GET /api/notifications',
]);

/** Latency gate: p95 must grow by more than both limits at once; error rates have a separate gate. */
export const REGRESSION_LIMITS = Object.freeze({ ratio: 0.2, ms: 20 });

/** Nearest-rank percentile; 0 for an empty sample (kept for the legacy budget code). */
export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

const round1 = (value) => Math.round(value * 10) / 10;

/**
 * Summarize one route's client-side samples.
 *
 * @param {{ times: number[], errors: number, statuses: Record<string, number>, lastError?: string }} row
 */
export function summarizeRoute(row) {
  const has = row.times.length > 0;
  return {
    count: row.times.length,
    errors: row.errors,
    errorRate: row.times.length ? row.errors / row.times.length : 0,
    statuses: { ...row.statuses },
    p50: has ? round1(percentile(row.times, 50)) : null,
    p95: has ? round1(percentile(row.times, 95)) : null,
    p99: has ? round1(percentile(row.times, 99)) : null,
    max: has ? round1(Math.max(...row.times)) : null,
    ...(row.lastError ? { lastError: row.lastError } : {}),
  };
}

/** p95 target of a route: `/api/health` has its own, everything else is interactive. */
export function routeP95Target(route) {
  return route === 'GET /api/health' ? PERF_SLO.healthMs : PERF_SLO.interactiveP95Ms;
}

/**
 * SLO violations of a report (targets from lib/server-health/slo.js). A route without samples is a
 * violation too: an unmeasured route must never read as within target.
 *
 * @returns {{ route: string, metric: string, value: number | null, limit: number }[]}
 */
export function sloViolations(report) {
  const out = [];
  for (const [route, row] of Object.entries(report?.routes || {})) {
    const p95Limit = routeP95Target(route);
    if (!Number.isFinite(row?.p95) || row.p95 >= p95Limit) out.push({ route, metric: 'p95', value: Number.isFinite(row?.p95) ? row.p95 : null, limit: p95Limit });
    const p99Limit = route === 'GET /api/health' ? PERF_SLO.healthMs : PERF_SLO.interactiveP99Ms;
    if (!Number.isFinite(row?.p99) || row.p99 >= p99Limit) out.push({ route, metric: 'p99', value: Number.isFinite(row?.p99) ? row.p99 : null, limit: p99Limit });
  }
  return out;
}

/**
 * Compare two reports route by route. A regression needs p95 to grow by more than `ratio` AND by more
 * than `ms`, so noise on fast routes and small relative drifts on slow ones both pass. A route measured
 * before but missing (or without samples) after is reported as `missing` and fails the gate.
 * Any increase in errors/count also fails, independently of latency or the stored rounded errorRate.
 */
export function compareReports(before, after, limits = REGRESSION_LIMITS) {
  const regressions = [];
  const missing = [];
  const rows = [];
  const beforeRoutes = before?.routes || {};
  const afterRoutes = after?.routes || {};
  if (!Object.keys(beforeRoutes).length) missing.push('<before report has no routes>');
  for (const [route, prev] of Object.entries(beforeRoutes)) {
    const next = afterRoutes[route];
    if (!Number.isFinite(prev?.p95)) continue; // Nothing to compare against.
    if (!next || !next.count || !Number.isFinite(next.p95)) { missing.push(route); continue; }
    const delta = round1(next.p95 - prev.p95);
    const ratio = prev.p95 > 0 ? next.p95 / prev.p95 - 1 : (next.p95 > 0 ? Infinity : 0);
    const latencyRegressed = delta > limits.ms && ratio > limits.ratio;
    const beforeErrorRate = prev.errors / prev.count;
    const afterErrorRate = next.errors / next.count;
    const errorsRegressed = afterErrorRate > beforeErrorRate;
    const regressed = latencyRegressed || errorsRegressed;
    const row = { route, before: prev.p95, after: next.p95, deltaMs: delta, deltaPct: Number.isFinite(ratio) ? round1(ratio * 100) : null,
      beforeErrorRate, afterErrorRate, latencyRegressed, errorsRegressed, regressed };
    rows.push(row);
    if (regressed) regressions.push(row);
  }
  return { regressions, missing, rows };
}

/**
 * Exit code of the gate: 1 on any regression or missing route; SLO violations only count with
 * `enforceSlo` (the pre-fix baseline does not meet them), but they are always returned for printing.
 */
export function gateResult(before, after, { enforceSlo = false, limits = REGRESSION_LIMITS } = {}) {
  const comparison = before ? compareReports(before, after, limits) : { regressions: [], missing: [], rows: [] };
  const slo = sloViolations(after);
  const failed = comparison.regressions.length > 0 || comparison.missing.length > 0 || (enforceSlo && slo.length > 0);
  return { code: failed ? 1 : 0, ...comparison, slo, enforceSlo };
}

/** Condense the periodic /api/diagnostics/performance snapshots into the report's server section. */
export function summarizeServerMetrics(snapshots) {
  const valid = snapshots.filter((s) => s && typeof s === 'object');
  const last = valid[valid.length - 1] || {};
  // The server keeps the last 200 blocks ({ at, durationMs, attribution, stack }); successive snapshots
  // overlap, so blocks are de-duplicated by completion time and duration.
  const blocks = new Map();
  for (const snap of valid) {
    for (const block of snap.loop_blocks?.recent || []) blocks.set(`${block.at}:${block.durationMs}`, block);
  }
  const byContext = {};
  for (const block of blocks.values()) {
    const ctx = String(block.attribution || 'unknown');
    const ms = Number(block.durationMs) || 0;
    const entry = byContext[ctx] || (byContext[ctx] = { count: 0, totalMs: 0, maxMs: 0 });
    entry.count += 1;
    entry.totalMs = round1(entry.totalMs + ms);
    entry.maxMs = round1(Math.max(entry.maxMs, ms));
  }
  const queueDepthMax = {};
  for (const snap of valid) {
    for (const [priority, row] of Object.entries(snap.storage_queue || {})) {
      queueDepthMax[priority] = Math.max(queueDepthMax[priority] || 0, Number(row?.depth) || 0);
    }
  }
  const heap = valid.map((s) => s.heapUsedBytes).filter(Number.isFinite);
  const elu = valid.map((s) => s.windows?.['1m']?.elu).filter(Number.isFinite);
  const loopP99 = valid.map((s) => s.windows?.['1m']?.eventLoopDelayMs?.p99).filter(Number.isFinite);
  return {
    samples: valid.length,
    elu: { max: elu.length ? Math.max(...elu) : null, last: elu.length ? elu[elu.length - 1] : null },
    eventLoopDelayP99Ms: { max: loopP99.length ? Math.max(...loopP99) : null },
    heapUsedBytes: { max: heap.length ? Math.max(...heap) : null, last: heap.length ? heap[heap.length - 1] : null },
    rssBytes: Number.isFinite(last.rssBytes) ? last.rssBytes : null,
    loopBlocks: { distinct: blocks.size, byContext, incidents: last.loop_blocks?.incidents ?? null },
    storageQueue: { depthMax: queueDepthMax, last: last.storage_queue ?? null },
    serverRoutes: last.routes ?? null,
  };
}

const fmt = (value) => (Number.isFinite(value) ? value.toFixed(1) : 'n/a');

/** Markdown table of the per-route results, SLO-marked. */
export function routeTable(report) {
  const lines = ['| Route | Count | p50 ms | p95 ms | p99 ms | Errors | Error rate | SLO p95 |', '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |'];
  const violations = new Set(sloViolations(report).map((v) => v.route));
  for (const [route, row] of Object.entries(report.routes || {})) {
    lines.push(`| \`${route}\` | ${row.count} | ${fmt(row.p50)} | ${fmt(row.p95)} | ${fmt(row.p99)} | ${row.errors} | ${row.count ? `${row.errors}/${row.count} (${100 * row.errors / row.count}%)` : 'n/a'} | < ${routeP95Target(route)} ms ${violations.has(route) ? '**over**' : 'ok'} |`);
  }
  return lines.join('\n');
}
