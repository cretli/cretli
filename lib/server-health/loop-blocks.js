import { noteDecisionArrival } from './decision-timings.js';
import { normalizeRoute } from './route-histogram.js';
import { AsyncLocalStorage, createHook } from 'node:async_hooks';
import { performance } from 'node:perf_hooks';
import { PERF_SLO } from './slo.js';
const context = new AsyncLocalStorage();
export function createLoopBlocks() {
  const recent = [];
  let incidents = 0;
  function record(durationMs, attribution = 'unknown', stack = null, at = Date.now()) {
    if (!Number.isFinite(durationMs) || durationMs <= PERF_SLO.loopBlockMs) return;
    if (durationMs > PERF_SLO.loopIncidentMs) incidents++;
    recent.push({ at, durationMs, attribution: String(attribution), stack });
    if (recent.length > 200) recent.shift();
  }
  function attachStack(at, stack) {
    const row = recent.findLast(r => Math.abs(r.at - at) <= r.durationMs + 1000);
    if (row) row.stack = stack;
  }
  function recordGap(durationMs, attribution, at, since) {
    if (!Number.isFinite(durationMs) || durationMs <= PERF_SLO.loopBlockMs) return;
    const row = recent.findLast(r => r.at >= since);
    if (!row) { record(durationMs, attribution, null, at); return; }
    if (row.durationMs <= PERF_SLO.loopIncidentMs && durationMs > PERF_SLO.loopIncidentMs) incidents++;
    row.durationMs = Math.max(row.durationMs, durationMs);
  }
  return { record, recordGap, attachStack, snapshot: () => ({ incidents, recent: recent.map(r => ({ ...r })) }) };
}
export const loopBlocks = createLoopBlocks();
let enabled = false;
let coveredUntil = 0;
export function withPerformanceContext(name, fn) {
  const started = performance.now();
  try { return context.run(name, fn); }
  finally {
    const end = performance.now();
    if (end - started > PERF_SLO.loopBlockMs && started >= coveredUntil) {
      loopBlocks.record(end - started, name);
      coveredUntil = end;
    }
  }
}
export function startLoopBlockAttribution() {
  if (enabled) return;
  enabled = true;
  // Measure synchronous execution, not async wall time (which includes idle waits).
  const active = [];
  let lastContext = 'unknown';
  let lastBeat = performance.now();
  let lastBeatWall = Date.now();
  // Also catch GC and starvation by chains of individually short microtasks.
  setInterval(() => {
    const at = performance.now();
    const wall = Date.now();
    loopBlocks.recordGap(at - lastBeat - 50, lastContext, wall, lastBeatWall);
    lastBeat = at;
    lastBeatWall = wall;
    lastContext = 'unknown';
  }, 50).unref();
  createHook({
    before() { active.push({ at: performance.now(), name: context.getStore() || 'unknown' }); },
    after() {
      const s = active.pop();
      if (!s || active.length) return;
      const end = performance.now();
      if (end - s.at > 10) lastContext = String(s.name);
      if (s.at >= coveredUntil) loopBlocks.record(end - s.at, s.name);
    },
  }).enable();
}
export function performanceMiddleware(req, res, next) {
  noteDecisionArrival(req);
  const name = () => normalizeRoute(req.method, req.route?.path || req.path);
  // Resolve the matched pattern after dispatch; propagated context does not
  // retain the request/response objects in long-lived background callbacks.
  // `detail` (set by labelRequestPerformance) narrows a shared route such as the
  // MCP bridge to the operation it ran: `POST /api/mcp/bridge/call:todo_list`.
  const store = { name: name(), detail: '', toString() { return this.detail ? `${this.name}:${this.detail}` : this.name; } };
  const started = performance.now();
  try { context.run(store, () => next()); }
  finally { store.name = name(); }
  const end = performance.now();
  loopBlocks.record(end - started, String(store));
  if (end - started > PERF_SLO.loopBlockMs) coveredUntil = end;
}

/** Request property read by the route histogram middleware for the per-detail histogram. */
export const PERF_DETAIL_KEY = Symbol.for('cretli.perf.detail');

/**
 * Sanitize a label so it is bounded and safe as a histogram key.
 *
 * @param {unknown} detail
 * @returns {string}
 */
export function normalizePerformanceDetail(detail) {
  return String(detail || '').replace(/[^\w./:@-]+/g, '_').slice(0, 96);
}

/** Distinct detail labels admitted process-wide; later ones share PERF_DETAIL_OVERFLOW. */
export const PERF_DETAIL_CAP = 256;
export const PERF_DETAIL_OVERFLOW = 'other';

/**
 * Admission pool of detail labels: the first `cap` distinct labels keep their
 * identity, every later one maps to PERF_DETAIL_OVERFLOW.
 *
 * @param {number} [cap]
 * @returns {(label: string) => string}
 */
export function createDetailAdmission(cap = PERF_DETAIL_CAP) {
  /** @type {Set<string>} */
  const admitted = new Set();
  return (label) => {
    if (!label || admitted.has(label)) return label;
    if (admitted.size >= cap) return PERF_DETAIL_OVERFLOW;
    admitted.add(label);
    return label;
  };
}

/**
 * Safety net for every caller of labelRequestPerformance: callers should already
 * pass bounded labels (the MCP bridge does), but an unbounded source must not
 * grow the per-detail histogram or the loop-block summary without limit.
 */
export const admitPerformanceDetail = createDetailAdmission();

/**
 * Attach an operation label to the current request: loop blocks attributed to
 * it (including its later async continuations) and its latency histogram row
 * carry `<route>:<detail>`. Call it synchronously inside the route handler,
 * before its first await, so the earliest blocks are labelled too.
 *
 * @param {import('express').Request | Record<PropertyKey, any> | null | undefined} req
 * @param {unknown} detail
 * @returns {string} the label stored ('' when nothing was set)
 */
export function labelRequestPerformance(req, detail) {
  const label = admitPerformanceDetail(normalizePerformanceDetail(detail));
  if (!label) return '';
  if (req && typeof req === 'object') /** @type {any} */ (req)[PERF_DETAIL_KEY] = label;
  const store = context.getStore();
  if (store && typeof store === 'object' && 'detail' in store) store.detail = label;
  return label;
}

/**
 * Aggregate recent loop blocks of one labelled route (e.g. the MCP bridge) by
 * their detail: top entries by total blocked time.
 *
 * @param {{ attribution: string, durationMs: number }[]} recent
 * @param {{ prefix?: string, top?: number }} [options]
 * @returns {{ label: string, count: number, totalMs: number, maxMs: number }[]}
 */
export function summarizeLoopBlocksByDetail(recent, { prefix = 'POST /api/mcp/bridge/call:', top = 10 } = {}) {
  /** @type {Map<string, { label: string, count: number, totalMs: number, maxMs: number }>} */
  const rows = new Map();
  for (const block of Array.isArray(recent) ? recent : []) {
    const attribution = String(block?.attribution || '');
    if (!attribution.startsWith(prefix)) continue;
    let label = attribution.slice(prefix.length);
    // Recorded attributions are already admitted; the cap keeps the summary bounded regardless of its input.
    if (!rows.has(label) && rows.size >= PERF_DETAIL_CAP) label = PERF_DETAIL_OVERFLOW;
    const row = rows.get(label) || { label, count: 0, totalMs: 0, maxMs: 0 };
    const ms = Number(block.durationMs) || 0;
    row.count += 1;
    row.totalMs += ms;
    row.maxMs = Math.max(row.maxMs, ms);
    rows.set(label, row);
  }
  return [...rows.values()]
    .map((row) => ({ ...row, totalMs: Math.round(row.totalMs * 10) / 10, maxMs: Math.round(row.maxMs * 10) / 10 }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, top);
}
