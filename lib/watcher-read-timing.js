// Fixed labels only. No path, project or todo identifier is retained.
const phases = new Set(['key', 'shared', 'policy', 'limits', 'todos', 'readiness', 'delegations', 'chats', 'owners', 'recovery', 'decisions', 'decide', 'build', 'response']);
const RECENT_MAX = 64;
/** @type {Record<string, any>[]} */
const recent = [];
/** @type {Record<string, any> | null} */
let slowest = null;

const round = (value) => Math.round(value * 10) / 10;

/**
 * Phase timer of one `GET /api/workspace-watcher`. `mark(phase)` books the time since the
 * previous mark. A cached read has only `key` and `response`; `shared` is the wait for a
 * computation started by another request. `cpuMs` is process-wide, so a total far above
 * it means waiting rather than computing.
 *
 * @param {import('node:events').EventEmitter & { statusCode?: number }} res
 * @param {() => number} [now]
 * @returns {(phase: string) => void}
 */
export function startWatcherReadTiming(res, now = () => performance.now()) {
  // Route tests pass a bare response object.
  if (typeof res.once !== 'function') return () => {};
  const start = now();
  const cpu = process.cpuUsage();
  /** @type {Record<string, number>} */
  const ms = {};
  let last = start;
  let done = false;
  const mark = (/** @type {string} */ phase) => {
    if (done || !phases.has(phase)) return;
    const at = now();
    ms[phase] = (ms[phase] || 0) + at - last;
    last = at;
  };
  res.once('finish', () => {
    mark('response');
    done = true;
    const used = process.cpuUsage(cpu);
    const row = {
      at: Date.now(),
      totalMs: round(last - start),
      cpuMs: round((used.user + used.system) / 1000),
      ms: Object.fromEntries(Object.entries(ms).map(([key, value]) => [key, round(value)])),
    };
    if (recent.length === RECENT_MAX) recent.shift();
    recent.push(row);
    if (!slowest || slowest.totalMs < row.totalMs) slowest = row;
  });
  return mark;
}

export function recentWatcherReadTimings() {
  return structuredClone(recent);
}

/** Slowest read since the previous call, for the minute sample. */
export function takeSlowestWatcherReadTiming() {
  const row = slowest;
  slowest = null;
  return row;
}
