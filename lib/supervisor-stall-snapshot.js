/**
 * Outside view of a stalled server process, taken by the supervisor.
 *
 * The supervisor is a separate process, so it can still look at the server while
 * the server's event loop is blocked and its own in-process watchdog can only
 * profile after the stall ends. A snapshot reads Linux `/proc` only: thread
 * states and kernel wait channels, CPU and disk I/O rates over a short window,
 * the largest open regular files and the direct child processes. It records
 * names, paths, sizes and counters only: no command lines, environment or
 * file contents. Other platforms get `null`.
 */
import fs from 'node:fs';
import path from 'node:path';

const CLOCK_TICKS_PER_SECOND = 100;
const MAX_LISTED_THREADS = 10;
const MAX_OPEN_FILES = 8;
const MAX_CHILDREN = 16;
const MAX_LOG_LINES = 12;

/** @param {string} file */
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** @param {string} file */
function readLink(file) {
  try { return fs.readlinkSync(file); } catch { return null; }
}

/**
 * Parse `/proc/<pid>/stat`; the command name may contain spaces and parentheses.
 * @param {string | null} text
 */
export function parseProcStat(text) {
  if (!text) return null;
  const open = text.indexOf('(');
  const close = text.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const rest = text.slice(close + 2).split(' ');
  return {
    comm: text.slice(open + 1, close),
    state: rest[0] || '?',
    ppid: Number(rest[1]) || 0,
    cpuTicks: (Number(rest[11]) || 0) + (Number(rest[12]) || 0),
  };
}

/** @param {string | null} text */
function parseKeyValues(text) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const line of String(text || '').split('\n')) {
    const at = line.indexOf(':');
    if (at > 0) out[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return out;
}

/** @param {string} procRoot @param {number} pid */
function readThreads(procRoot, pid) {
  let ids = [];
  try { ids = fs.readdirSync(path.join(procRoot, String(pid), 'task')); } catch { return []; }
  return ids.map((tid) => {
    const base = path.join(procRoot, String(pid), 'task', tid);
    const stat = parseProcStat(readText(path.join(base, 'stat')));
    if (!stat) return null;
    const wchan = (readText(path.join(base, 'wchan')) || '').trim();
    return { tid: Number(tid), comm: stat.comm, state: stat.state, wchan: wchan && wchan !== '0' ? wchan : '-', cpuTicks: stat.cpuTicks };
  }).filter((t) => t !== null);
}

/** @param {string} procRoot @param {number} pid */
function readIo(procRoot, pid) {
  const io = parseKeyValues(readText(path.join(procRoot, String(pid), 'io')));
  return { readBytes: Number(io.read_bytes) || 0, writeBytes: Number(io.write_bytes) || 0 };
}

/** @param {string} procRoot @param {number} pid */
function readOpenFiles(procRoot, pid) {
  let fds = [];
  try { fds = fs.readdirSync(path.join(procRoot, String(pid), 'fd')); } catch { return { total: 0, files: [] }; }
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const fd of fds) {
    const target = readLink(path.join(procRoot, String(pid), 'fd', fd));
    if (!target || !target.startsWith('/') || target.startsWith('/dev/') || target.startsWith('/proc/')) continue;
    counts.set(target, (counts.get(target) || 0) + 1);
  }
  const files = [...counts].map(([file, fdCount]) => {
    let bytes = null;
    try { const st = fs.statSync(file); if (st.isFile()) bytes = st.size; } catch { /* deleted or unreadable */ }
    return { path: file, bytes, fds: fdCount };
  }).filter((f) => f.bytes !== null)
    .sort((a, b) => /** @type {number} */ (b.bytes) - /** @type {number} */ (a.bytes));
  return { total: fds.length, files: files.slice(0, MAX_OPEN_FILES) };
}

/** @param {string} procRoot @param {number} pid */
function readChildren(procRoot, pid) {
  let entries = [];
  try { entries = fs.readdirSync(procRoot); } catch { return []; }
  const children = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = parseProcStat(readText(path.join(procRoot, entry, 'stat')));
    if (stat?.ppid === pid) children.push({ pid: Number(entry), comm: stat.comm, state: stat.state });
  }
  return children.slice(0, MAX_CHILDREN);
}

/**
 * @param {{ pid: number, reason: string, sampleMs?: number, procRoot?: string, platform?: string,
 *   sleep?: (ms: number) => Promise<void>, now?: () => number, logTail?: () => string }} options
 */
export async function captureStallSnapshot({ pid, reason, sampleMs = 1000, procRoot = '/proc', platform = process.platform,
  sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }), now = Date.now, logTail = () => '' }) {
  if (platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const startedAt = now();
  const before = { threads: readThreads(procRoot, pid), io: readIo(procRoot, pid) };
  if (before.threads.length === 0) return null;
  await sleep(sampleMs);
  const after = { threads: readThreads(procRoot, pid), io: readIo(procRoot, pid) };
  const seconds = Math.max(0.001, (now() - startedAt) / 1000);
  const status = parseKeyValues(readText(path.join(procRoot, String(pid), 'status')));
  const beforeTicks = new Map(before.threads.map((t) => [t.tid, t.cpuTicks]));
  const threads = after.threads.map((t) => ({ ...t, cpuDelta: Math.max(0, t.cpuTicks - (beforeTicks.get(t.tid) ?? t.cpuTicks)) }));
  /** @type {Record<string, number>} */
  const groups = {};
  for (const t of threads) {
    const key = `${t.comm} ${t.state} ${t.wchan}`;
    groups[key] = (groups[key] || 0) + 1;
  }
  const brief = (t) => ({ tid: t.tid, comm: t.comm, state: t.state, wchan: t.wchan });
  const main = threads.find((t) => t.tid === pid);
  const cpuTicks = threads.reduce((sum, t) => sum + t.cpuDelta, 0);
  let recentLog = [];
  try { recentLog = String(logTail() || '').split('\n').filter((line) => line.trim()).slice(-MAX_LOG_LINES); } catch { /* optional */ }
  return {
    at: new Date(startedAt).toISOString(),
    reason,
    pid,
    sampleMs: Math.round(seconds * 1000),
    rssBytes: (Number.parseInt(status.VmRSS, 10) || 0) * 1024,
    threadCount: threads.length,
    mainThread: main ? brief(main) : null,
    // Uninterruptible threads usually wait on disk; they are what a blocked loop waits behind.
    uninterruptible: threads.filter((t) => t.state === 'D').slice(0, MAX_LISTED_THREADS).map(brief),
    busiestThreads: threads.filter((t) => t.cpuDelta > 0).sort((a, b) => b.cpuDelta - a.cpuDelta).slice(0, 5)
      .map((t) => ({ ...brief(t), cpuPercent: Math.round((t.cpuDelta / CLOCK_TICKS_PER_SECOND / seconds) * 100) })),
    threadGroups: Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([key, count]) => ({ key, count })),
    cpuPercent: Math.round((cpuTicks / CLOCK_TICKS_PER_SECOND / seconds) * 100),
    io: {
      readBytesPerSec: Math.round(Math.max(0, after.io.readBytes - before.io.readBytes) / seconds),
      writeBytesPerSec: Math.round(Math.max(0, after.io.writeBytes - before.io.writeBytes) / seconds),
    },
    openFiles: readOpenFiles(procRoot, pid),
    children: readChildren(procRoot, pid),
    recentLog,
  };
}

/** @param {number} bytes */
function formatBytes(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)}GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  return `${Math.round(bytes / 1024)}KB`;
}

/**
 * One line for the supervisor event log.
 * @param {NonNullable<Awaited<ReturnType<typeof captureStallSnapshot>>>} snap
 */
export function formatStallSnapshotSummary(snap) {
  const main = snap.mainThread ? `${snap.mainThread.state}/${snap.mainThread.wchan}` : '-';
  const waits = [...new Set(snap.uninterruptible.map((t) => t.wchan))].join(',');
  const largest = snap.openFiles.files[0];
  return [
    `stall-snapshot reason=${snap.reason} pid=${snap.pid}`,
    `main=${main}`,
    `dThreads=${snap.uninterruptible.length}${waits ? `(${waits})` : ''}`,
    `cpu=${snap.cpuPercent}%`,
    `ioRead=${formatBytes(snap.io.readBytesPerSec)}/s ioWrite=${formatBytes(snap.io.writeBytesPerSec)}/s`,
    `rss=${formatBytes(snap.rssBytes)}`,
    `largestOpen=${largest ? `${path.basename(largest.path)}(${formatBytes(/** @type {number} */ (largest.bytes))})` : '-'}`,
    `children=${snap.children.length}`,
  ].join(' ');
}
