// Fixed labels only. No path, query value, card or workspace identifier is retained.
const phases = new Set(['access', 'targets', 'store', 'sync', 'auto', 'upgrade', 'pending', 'summary', 'present', 'response']);
const syncKeys = ['queue', 'run', 'todos', 'history', 'gates', 'pending', 'scope', 'reconcile', 'integration', 'merged', 'writes'];
const recent = [];
const slowest = new Map();
const arrival = Symbol('decisionArrival');

export function noteDecisionArrival(req) {
  if (req.method === 'GET' && req.path === '/api/decisions') req[arrival] = performance.now();
}

export function startDecisionTiming(req, res, now = () => performance.now()) {
  const view = req.query?.view === 'pending' ? 'pending' : req.query?.view === 'badges' ? 'badges'
    : req.query?.review === '1' ? 'review' : 'list';
  const scope = req.query?.scope === 'all' ? 'all' : 'workspace';
  let last = now();
  const start = req[arrival] ?? last;
  const ms = { middleware: last - start };
  const sync = {};
  let projects = 0;
  let done = false;
  function mark(phase, detail = {}) {
    if (done || !phases.has(phase)) return;
    const end = now();
    ms[phase] = (ms[phase] || 0) + end - last;
    last = end;
    if (phase === 'sync') {
      projects++;
      for (const key of syncKeys) {
        if (Number.isFinite(detail[key])) sync[key] = (sync[key] || 0) + detail[key];
      }
    }
  }
  function finish(closed) {
    if (done) return;
    // A disconnect can interrupt an awaited phase before its completion mark.
    if (closed) {
      const end = now();
      ms.unfinished = end - last;
      last = end;
    } else mark('response');
    done = true;
    const round = n => Math.round(n * 10) / 10;
    const row = { at: Date.now(), view, scope, projects, closed, status: res.statusCode,
      totalMs: round(last - start), ms: Object.fromEntries(Object.entries(ms).map(([k, v]) => [k, round(v)])) };
    if (Object.keys(sync).length) row.syncMs = Object.fromEntries(Object.entries(sync).map(([k, v]) => [k, round(v)]));
    if (recent.length === 64) recent.shift();
    recent.push(row);
    const key = view + '.' + scope;
    if (!slowest.has(key) || slowest.get(key).totalMs < row.totalMs) slowest.set(key, row);
  }
  res.once('finish', () => finish(false));
  res.once('close', () => finish(true));
  return mark;
}

export function recentDecisionTimings() {
  return structuredClone(recent);
}

export function takeSlowestDecisionTimings() {
  const rows = [...slowest.values()];
  slowest.clear();
  return rows;
}
