// Fixed log2 histograms. Each window has 60 time slices; boundary uncertainty
// is at most one slice. No individual request samples are retained.
export const PERF_WINDOWS = Object.freeze({ '1m': 60_000, '5m': 300_000, '15m': 900_000, '24h': 86_400_000 });
export const LONG_POLL_ROUTES = new Set(['POST /api/mcp/bridge/call', 'POST /mcp']);
/** Labelled bridge rows that wait on purpose (bounded long polls), so no interactive SLO applies. */
export const LONG_POLL_DETAILS = new Set(['delegation_wait']);
/** Same key as PERF_DETAIL_KEY in loop-blocks.js (kept here to avoid an import cycle). */
const PERF_DETAIL_KEY = Symbol.for('cretli.perf.detail');

/**
 * @param {string} route
 * @returns {boolean}
 */
function isLongPollRoute(route) {
  if (LONG_POLL_ROUTES.has(route)) return true;
  const sep = route.lastIndexOf(':');
  if (sep <= 0 || !LONG_POLL_ROUTES.has(route.slice(0, sep))) return false;
  const detail = route.slice(sep + 1);
  return LONG_POLL_DETAILS.has(detail.slice(detail.lastIndexOf('/') + 1));
}
// Aggregate completed calls by fixed categories. Never persist caller-supplied tool names.
let intervalStats = {};
function observeLatency(route, detail, ms) {
  let key;
  if (route === 'GET /api/local-backups') key = 'backupList';
  else if (route === 'POST /api/mcp/bridge/call') {
    key = detail && isLongPollRoute(`${route}:${detail}`) ? 'bridgeWait' : 'bridgeOther';
  } else return;
  const stats = intervalStats[key] ??= { count: 0, over1s: 0, maxMs: 0 };
  stats.count++;
  if (ms >= 1000) stats.over1s++;
  stats.maxMs = Math.max(stats.maxMs, Math.round(ms));
}
export function takeIntervalLatency() {
  const snapshot = intervalStats;
  intervalStats = {};
  return snapshot;
}

const BINS = 32;
const SLOTS = 60;
export function normalizeRoute(method, path) {
  const clean = String(path || '').split('?')[0].split('/').map(part =>
    /^(?:\d+|[\da-f]{8}-[\da-f-]{27,}|[\da-f]{16,})$/i.test(part) ? ':id' : part).join('/');
  return `${String(method || 'GET').toUpperCase()} ${clean}`.slice(0, 240);
}
/** @param {{ maxRoutes?: number, now?: () => number, windows?: Record<string, number>, onFinish?: typeof observeLatency, detailHistogram?: { record: (route: string, durationMs: number, status?: number) => void } | null }} [options] */
export function createRouteHistogram({ maxRoutes = 300, now = Date.now, windows = PERF_WINDOWS, detailHistogram = null, onFinish = undefined } = {}) {
  const routes = new Map();
  function record(route, durationMs, status = 200, event = '') {
    if (!Number.isFinite(durationMs) || durationMs < 0) return;
    if (!routes.has(route) && routes.size >= maxRoutes) route = 'other';
    let entry = routes.get(route);
    if (!entry) {
      entry = Object.entries(windows).map(([name, ms]) => ({ name, sliceMs: ms / SLOTS, slots: new Array(SLOTS) }));
      routes.set(route, entry);
    }
    const t = now();
    const bin = Math.min(BINS - 1, Math.max(0, Math.ceil(Math.log2(Math.max(1, durationMs)))));
    for (const w of entry) {
      const epoch = Math.floor(t / w.sliceMs);
      const index = epoch % SLOTS;
      let s = w.slots[index];
      if (!s || s.epoch !== epoch) s = w.slots[index] = { epoch, bins: new Float64Array(BINS), count: 0, totalMs: 0, max: 0, errors5xx: 0, expired: 0, expiryRetried: 0 };
      if (event) s[event] += 1;
      else {
        s.bins[bin] += 1;
        s.count += 1;
        s.totalMs += durationMs;
        s.max = Math.max(s.max, durationMs);
        s.errors5xx += status >= 500 && status < 600 ? 1 : 0;
      }
    }
  }
  function snapshot({ top = 20 } = {}) {
    const t = now();
    const rows = [];
    for (const [route, entry] of routes) {
      const result = {};
      for (const w of entry) {
        const epoch = Math.floor(t / w.sliceMs);
        const bins = new Float64Array(BINS);
        const r = { count: 0, totalMs: 0, max: 0, errors5xx: 0, expired: 0, expiryRetried: 0 };
        for (const s of w.slots) {
          if (!s || s.epoch <= epoch - SLOTS || s.epoch > epoch) continue;
          for (let b = 0; b < BINS; b++) bins[b] += s.bins[b];
          for (const key of ['count', 'totalMs', 'errors5xx', 'expired', 'expiryRetried']) r[key] += s[key];
          r.max = Math.max(r.max, s.max);
        }
        const percentile = p => {
          let n = 0;
          for (let b = 0; b < BINS; b++) {
            n += bins[b];
            if (r.count && n >= Math.ceil(r.count * p)) return Math.min(r.max, 2 ** b);
          }
          return 0;
        };
        result[w.name] = { ...r, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) };
      }
      rows.push({ route, interactive: !isLongPollRoute(route), windows: result });
    }
    const longest = Object.keys(windows).at(-1);
    return rows.sort((a, b) => b.windows[longest].totalMs - a.windows[longest].totalMs).slice(0, top);
  }
  function middleware() {
    return (req, res, next) => {
      const started = process.hrtime.bigint();
      res.once('finish', () => {
        const pattern = typeof req.route?.path === 'string' ? `${req.baseUrl || ''}${req.route.path}` : '/unmatched';
        const route = normalizeRoute(req.method, pattern);
        const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
        record(route, durationMs, res.statusCode);
        // Per-operation row (e.g. one MCP tool on the shared bridge route), kept apart so it never crowds the routes.
        const detail = /** @type {any} */ (req)[PERF_DETAIL_KEY];
        onFinish?.(route, detail, durationMs);
        if (detailHistogram && typeof detail === 'string' && detail) detailHistogram.record(`${route}:${detail}`, durationMs, res.statusCode);
      });
      next();
    };
  }
  return {
    record, snapshot, middleware,
    get allocatedBytes() {
      let n = 0;
      for (const entry of routes.values()) {
        for (const w of entry) {
          for (const s of w.slots) if (s) n += s.bins.byteLength;
        }
      }
      return n;
    },
    get routeCount() { return routes.size; },
  };
}
/** Latency per labelled operation (MCP bridge tool calls): `POST /api/mcp/bridge/call:<tool>`. */
// Room for every admitted detail label (PERF_DETAIL_CAP in loop-blocks.js) plus the overflow rows.
export const toolHistogram = createRouteHistogram({ maxRoutes: 260 });
export const routeHistogram = createRouteHistogram({ detailHistogram: toolHistogram, onFinish: observeLatency });
