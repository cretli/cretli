// Pure helpers of the heap / GC diagnosis run (docs/perf/2026-12-heap-diagnosis.md): CLI parsing,
// the data-directory copy plan (secret denylist, skip list, SQLite-from-backup rule), aggregation of
// V8 sampling heap profiles and CPU profiles, and the summary formatter. No I/O and no application
// imports, so every rule here is unit-tested (tests/perf-heap-script.test.js).
import path from 'node:path';

export const SUMMARY_SCHEMA = 'cretli-heap-diag-v1';

/** Defaults of the manual run; every value can be overridden on the command line. */
export const DEFAULTS = Object.freeze({
  durationMin: 10,
  warmupSec: 120,
  concurrency: 8,
  cpuProfileSec: 60,
  bootTimeoutSec: 1200,
  pollSec: 30,
  minFreeMb: 1500,
  maxOldSpaceMb: 0,
  samplingIntervalBytes: 65536,
  heapSnapshot: false,
  keepCopy: false,
  dryRun: false,
  dataDir: '',
  outDir: '',
});

const NUMERIC = new Map([
  ['--duration-min', 'durationMin'], ['--warmup-sec', 'warmupSec'], ['--concurrency', 'concurrency'],
  ['--cpu-profile-sec', 'cpuProfileSec'], ['--boot-timeout-sec', 'bootTimeoutSec'], ['--poll-sec', 'pollSec'],
  ['--min-free-mb', 'minFreeMb'], ['--max-old-space-mb', 'maxOldSpaceMb'], ['--sampling-interval-bytes', 'samplingIntervalBytes'],
]);
const FLAGS = new Map([['--heap-snapshot', 'heapSnapshot'], ['--keep-copy', 'keepCopy'], ['--dry-run', 'dryRun']]);
const STRINGS = new Map([['--data-dir', 'dataDir'], ['--out-dir', 'outDir']]);

export const USAGE = `Usage: node scripts/perf/heap/run.mjs --data-dir <data-dir> [options]

Copies <data-dir> into a private temp directory (secrets never read, SQLite from the newest
<data-dir>/backups/auto/* copy), boots a second, sandboxed Cretli server on that copy, drives the
read-only UI profile of the perf bench and records heap, GC busy share, event-loop p99, a sampling
heap profile (warm-up and end) and a CPU profile.

  --data-dir <dir>              source data directory (required; only read)
  --out-dir <dir>               where summary.json/summary.md and raw profiles go (default: a new temp dir)
  --duration-min <n>            measured window after warm-up (default ${DEFAULTS.durationMin})
  --warmup-sec <n>              load before the first measurement point (default ${DEFAULTS.warmupSec})
  --concurrency <n>             parallel UI poll lanes (default ${DEFAULTS.concurrency})
  --cpu-profile-sec <n>         CPU profile length after warm-up (default ${DEFAULTS.cpuProfileSec}; 0 = off)
  --boot-timeout-sec <n>        (default ${DEFAULTS.bootTimeoutSec})
  --poll-sec <n>                metrics poll period (default ${DEFAULTS.pollSec})
  --min-free-mb <n>             abort when host MemAvailable drops below this (default ${DEFAULTS.minFreeMb})
  --max-old-space-mb <n>        cap the copy's old space (default: V8 default)
  --sampling-interval-bytes <n> heap sampling interval (default ${DEFAULTS.samplingIntervalBytes})
  --heap-snapshot               also write a full .heapsnapshot at the end (needs ~2x heap of free RAM)
  --keep-copy                   keep the temp data copy for inspection
  --dry-run                     only print the copy plan, start nothing`;

/** @param {string[]} argv */
export function parseArgs(argv) {
  const opts = { ...DEFAULTS, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [key, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (key === '--help' || key === '-h') { opts.help = true; continue; }
    if (FLAGS.has(key)) { opts[FLAGS.get(key)] = true; continue; }
    const take = () => {
      if (inline !== undefined) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) throw new Error(`${key} needs a value`);
      i += 1;
      return next;
    };
    if (NUMERIC.has(key)) {
      const raw = take();
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new Error(`${key} must be a non-negative number, got ${raw}`);
      opts[NUMERIC.get(key)] = value;
      continue;
    }
    if (STRINGS.has(key)) { opts[STRINGS.get(key)] = take(); continue; }
    throw new Error(`unknown option ${arg}`);
  }
  if (!opts.help && !opts.dataDir) throw new Error('--data-dir is required');
  if (opts.concurrency < 1) throw new Error('--concurrency must be at least 1');
  if (opts.durationMin <= 0) throw new Error('--duration-min must be positive');
  return opts;
}

// ---------------------------------------------------------------------------------------------
// Copy plan
// ---------------------------------------------------------------------------------------------

/**
 * Names that may hold credentials, keys, tokens or login sessions. Matched against every path
 * segment (case-insensitive); a match is neither opened nor copied, at any depth.
 *
 * Generic words (secret, token, cookie, ...) only match as a whole word inside the segment
 * (delimited by the segment edge or a non-alphanumeric character), so content-addressed names such
 * as `todo-material/<aa>/<sha256>` are never caught by accident. Short directory names that collide
 * with hex shard names (`ca`, ...) are top-level only, see SECRET_TOP_LEVEL.
 */
const W = (word) => new RegExp(`(^|[^a-z0-9])(${word})([^a-z0-9]|$)`, 'i');
export const SECRET_PATTERNS = Object.freeze([
  /^\.env(\..*)?$/i, W('secrets?'), W('tokens?'), W('[a-z]*credentials?'), W('passw(or)?ds?'), /api[-_]?keys?/i, W('oauth[a-z0-9]*'),
  W('cookies?'),
  /^auth\.json/i, /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i, /^id_(rsa|dsa|ecdsa|ed25519)/i, /^known_hosts$/i, /\.netrc$/i,
  /keychain|keyring/i, /ssh-keys/i, /vapid/i, /^sessions\.json$/i, /approval-human-grants/i, /billing-account/i,
  /^chrome-access/i, /^chrome-ext$/i, /^mcp\.json$/i, /^mcp-external-clients/i, /^mcp-access/i, /^mcp-.*audit/i,
  /^server-agent-access/i, /^remote-control-sessions/i, /^push-subscriptions/i, /^projects\.json$/i, /^config\.json/i,
  /^mcp-before-cursor-import/i,
  // Plaintext fleet tokens (lib/fleet/registry.js), feed tokens (lib/apk/service.js), widget token secrets.
  /^fleet-instances\.json/i, /^apk-releases\.json/i, /^widget-installations\.json/i,
  // Harness home directories (claude-home, codex-home, ...) carry CLI logins.
  /-home$/i,
]);

/**
 * Top-level entries of the data directory that hold credentials. Mirrors PROTECTED_TOP and the
 * top-level parts of CREDENTIAL_PATHS in lib/backup/offline/managed-files.js (a unit test keeps
 * them in sync), plus raw settings copies: settings-recovery/ holds verbatim config.json/mcp.json
 * copies and settings-snapshots/ holds settings snapshots.
 */
export const SECRET_TOP_LEVEL = Object.freeze(new Set([
  'auth.json', 'sessions.json', 'vapid-keys.json', 'key.pem', 'cert.pem', 'ssl', 'tls', 'certs', 'ca',
  'claude-home', 'codex-home', 'codex-profiles', 'opencode-home', 'cursor-home', 'codebuddy-home', 'qwen-home', 'dsh-home',
  'runtime-home', 'native-homes', 'sdk-agent-store', 'agent-transcripts', 'cursor-share', 'claude-api-home',
  'mcp-secrets.json', 'mcp-integration-secret.json', 'push-subscriptions.json', 'widget-installations.json', 'esp32-ota',
  'fleet-instances.json', 'apk-releases.json', 'android-helper-key.json', 'settings-recovery', 'settings-snapshots',
]));

/**
 * Top-level entries left out for a reason other than secrets: bulky blobs that are never held in
 * the heap, live-process state (PIDs, locks, leases) the copy must not act on, and job/wakeup
 * queues that would start work.
 */
export const SKIP_TOP_LEVEL = Object.freeze(new Map([
  ['backups', 'backup archive (SQLite source only)'], ['deploy-backups', 'archive'], ['npm-cache', 'cache'],
  ['zai-sdk-venv', 'python venv'], ['tmp', 'scratch'], ['sdk-agent-store', 'per-agent SDK stores (13+ GB, not loaded at boot)'],
  ['chat-media', 'binary media'], ['uploads', 'binary uploads'], ['browser-traces', 'binary traces'], ['worktree-archive', 'archive'],
  ['child-processes.json', 'live PID registry'], ['child-exit-events.json', 'live PID registry'], ['browser-chromium-pids.json', 'live PID registry'],
  ['opencode-ports.json', 'live port registry'], ['supervisor.lock', 'live lock'], ['supervisor-state.json', 'live supervisor state'],
  ['server-heartbeat.json', 'live heartbeat'], ['server-runtime.json', 'live runtime'], ['server-shutdown.json', 'live shutdown marker'],
  ['delegation-owner.lock', 'live lock'], ['job-queue', 'pending jobs would run'],
  ['wakeups.json', 'scheduled agent wakeups'], ['keep-alive-plans.json', 'keep-alive pings'], ['apps-state.json', 'app autostart'],
  ['port-exposures.json', 'port exposure restore'],
]));

/** Exact relative paths left out: live leases of the running server inside otherwise needed directories. */
export const SKIP_PATHS = Object.freeze(new Map([
  ['storage-control/owner-lease.json', 'live storage owner lease'],
]));

/** @type {ReadonlyArray<[RegExp, string]>} */
const SKIP_NAME_PATTERNS = Object.freeze([
  [/^_incident-/, 'archive'], [/^chat-recovery-/, 'archive'], [/-backup-/, 'archive'], [/^todo-move-backup-/, 'archive'],
  [/\.log(\.\d+)?$/, 'log'], [/\.bak(\b|[-.])/, 'backup copy'], [/\.daily-\d{4}-\d{2}-\d{2}/, 'daily copy'],
  [/\.pre-(prune|shrink)/, 'backup copy'], [/\.lock\.sqlite$/, 'lock file'],
]);

const SQLITE_RE = /\.sqlite(-wal|-shm|-journal)?$|\.sqlite\.full-check$/i;

/**
 * True when the top-level entry is a credential entry or any segment of a relative path matches
 * the secret denylist.
 */
export function isSecretPath(relPath) {
  const segs = String(relPath).split(/[\\/]+/).filter((s) => s && s !== '.');
  if (segs.length && SECRET_TOP_LEVEL.has(segs[0].toLowerCase())) return true;
  return segs.some((seg) => SECRET_PATTERNS.some((re) => re.test(seg)));
}

/**
 * Decide what happens to one entry of the source data directory.
 * Secrets win over everything (not even the SQLite rule may copy them).
 *
 * @param {string} relPath path relative to the data directory
 * @returns {{ action: 'copy' | 'secret' | 'skip' | 'sqlite-live', reason: string }}
 */
export function classifyEntry(relPath) {
  const rel = String(relPath).replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return { action: 'skip', reason: 'outside the data directory' };
  if (isSecretPath(rel)) return { action: 'secret', reason: 'secret denylist' };
  const top = rel.split('/')[0];
  if (SKIP_TOP_LEVEL.has(top)) return { action: 'skip', reason: SKIP_TOP_LEVEL.get(top) };
  if (SKIP_PATHS.has(rel)) return { action: 'skip', reason: SKIP_PATHS.get(rel) };
  const base = path.posix.basename(rel);
  for (const [re, reason] of SKIP_NAME_PATTERNS) if (re.test(base)) return { action: 'skip', reason };
  if (SQLITE_RE.test(base)) return { action: 'sqlite-live', reason: 'live SQLite is never copied; taken from the newest backup' };
  return { action: 'copy', reason: '' };
}

/**
 * For every SQLite database present in at least one auto-backup, pick the newest backup holding it.
 * Backup names are ISO-like timestamps, so lexical order is chronological. `-shm` files are dropped
 * (a fresh one is created on open) and secret paths are never selected.
 *
 * @param {Array<{ backup: string, files: string[] }>} listing files relative to each backup root
 * @returns {Map<string, { backup: string, files: string[] }>} main db rel path -> backup + files to copy
 */
export function selectBackupSqlite(listing) {
  const out = new Map();
  const sorted = [...listing].sort((a, b) => (a.backup < b.backup ? 1 : a.backup > b.backup ? -1 : 0));
  for (const { backup, files } of sorted) {
    const set = new Set(files.map((f) => f.replace(/\\/g, '/')));
    for (const file of set) {
      if (!/\.sqlite$/i.test(file) || /\.lock\.sqlite$/i.test(file) || isSecretPath(file) || out.has(file)) continue;
      const parts = [file];
      if (set.has(`${file}-wal`)) parts.push(`${file}-wal`);
      out.set(file, { backup, files: parts });
    }
  }
  return out;
}

/**
 * Watcher rows of the copy are forced off and paused so the sandboxed server never runs a cycle.
 * Accepts the parsed workspace-watchers.json document and returns a new one.
 */
export function disableWatchers(doc) {
  if (!doc || typeof doc !== 'object' || !doc.items || typeof doc.items !== 'object') return doc;
  const items = {};
  for (const [key, row] of Object.entries(doc.items)) {
    items[key] = row && typeof row === 'object'
      ? { ...row, mode: 'off', enabled: false, paused: true, activeCycles: [], activeCycle: null, lease: null }
      : row;
  }
  return { ...doc, items };
}

// ---------------------------------------------------------------------------------------------
// Profiles
// ---------------------------------------------------------------------------------------------

/** Repo-relative path of a profile frame url, or '' when the frame is not application code. */
export function appFile(url, repoRoot) {
  let p = String(url || '');
  if (!p) return '';
  if (p.startsWith('file://')) {
    try { p = decodeURIComponent(new URL(p).pathname); } catch { p = p.slice(7); }
  }
  const root = `${String(repoRoot || '').replace(/\/+$/, '')}/`;
  if (!repoRoot || !p.startsWith(root)) return '';
  const rel = p.slice(root.length);
  if (rel.startsWith('node_modules/') || rel.includes('/node_modules/')) return '';
  return rel;
}

/**
 * Aggregate a V8 sampling heap profile (HeapProfiler.getSamplingProfile) into live bytes per
 * allocation site. Each sample's self size is attributed to the deepest application frame on its
 * stack (the repo code that allocated, possibly via JSON.parse or a dependency), so the result reads
 * as "memory still alive that this code path created".
 *
 * @returns {{ totalBytes: number, sites: Array<{ site: string, file: string, bytes: number, percent: number, leaf: string }>, files: Array<{ file: string, bytes: number, percent: number }> }}
 */
export function aggregateHeapProfile(profile, { repoRoot = '', topN = 15 } = {}) {
  const sites = new Map();
  const files = new Map();
  let total = 0;
  const root = profile?.head;
  if (!root) return { totalBytes: 0, sites: [], files: [] };
  /** @type {Array<[any, any]>} node + deepest app frame above it */
  const stack = [[root, null]];
  while (stack.length) {
    const [node, inherited] = stack.pop();
    const cf = node.callFrame || {};
    const file = appFile(cf.url, repoRoot);
    const frame = file ? { file, line: (cf.lineNumber ?? -1) + 1, fn: cf.functionName || '(anonymous)' } : inherited;
    const self = Number(node.selfSize) || 0;
    if (self > 0) {
      total += self;
      const key = frame ? `${frame.file}:${frame.line} ${frame.fn}` : '(no application frame)';
      const leafName = cf.functionName || cf.url ? `${cf.functionName || '(anonymous)'}${file ? '' : ' [native/dep]'}` : '(root)';
      const row = sites.get(key) || { site: key, file: frame ? frame.file : '', bytes: 0, leaves: new Map() };
      row.bytes += self;
      row.leaves.set(leafName, (row.leaves.get(leafName) || 0) + self);
      sites.set(key, row);
      const fileKey = frame ? frame.file : '(no application frame)';
      files.set(fileKey, (files.get(fileKey) || 0) + self);
    }
    for (const child of node.children || []) stack.push([child, frame]);
  }
  const pct = (b) => (total ? Math.round((b / total) * 1000) / 10 : 0);
  const siteRows = [...sites.values()].sort((a, b) => b.bytes - a.bytes).slice(0, topN).map((row) => {
    const [leaf] = [...row.leaves.entries()].sort((a, b) => b[1] - a[1]);
    return { site: row.site, file: row.file, bytes: row.bytes, percent: pct(row.bytes), leaf: leaf ? leaf[0] : '' };
  });
  const fileRows = [...files.entries()].sort((a, b) => b[1] - a[1]).slice(0, topN).map(([file, bytes]) => ({ file, bytes, percent: pct(bytes) }));
  return { totalBytes: total, sites: siteRows, files: fileRows };
}

/**
 * Self and inclusive time per application function of a CPU profile (Profiler.stop result).
 * Inclusive time is what a route handler "costs" including the dependencies it calls.
 */
export function aggregateCpuProfile(profile, { repoRoot = '', topN = 15 } = {}) {
  const nodes = Array.isArray(profile?.nodes) ? profile.nodes : [];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of nodes) for (const c of n.children || []) parent.set(c, n.id);
  const selfUs = new Map();
  const samples = profile?.samples || [];
  const deltas = profile?.timeDeltas || [];
  for (let i = 0; i < samples.length; i += 1) selfUs.set(samples[i], (selfUs.get(samples[i]) || 0) + Math.max(0, deltas[i] || 0));
  let totalUs = 0;
  let idleUs = 0;
  let gcUs = 0;
  const self = new Map();
  const incl = new Map();
  const keyOf = (n) => {
    const cf = n.callFrame || {};
    const file = appFile(cf.url, repoRoot);
    return file ? `${file}:${(cf.lineNumber ?? -1) + 1} ${cf.functionName || '(anonymous)'}` : '';
  };
  for (const [id, us] of selfUs) {
    const node = byId.get(id);
    if (!node) continue;
    totalUs += us;
    const name = node.callFrame?.functionName || '';
    if (name === '(idle)' || name === '(program)') { idleUs += us; continue; }
    if (name === '(garbage collector)') gcUs += us;
    const own = keyOf(node);
    if (own) self.set(own, (self.get(own) || 0) + us);
    const seen = new Set();
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const k = keyOf(byId.get(cur));
      if (k && !seen.has(k)) { seen.add(k); incl.set(k, (incl.get(k) || 0) + us); }
    }
  }
  const busyUs = totalUs - idleUs;
  const rows = (m) => [...m.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, topN)
    .map(([fn, us]) => ({ fn, ms: Math.round(us / 100) / 10, percentOfBusy: busyUs ? Math.round((us / busyUs) * 1000) / 10 : 0 }));
  return {
    totalMs: Math.round(totalUs / 1000), busyMs: Math.round(busyUs / 1000), gcMs: Math.round(gcUs / 1000),
    gcPercentOfBusy: busyUs ? Math.round((gcUs / busyUs) * 1000) / 10 : 0,
    self: rows(self), inclusive: rows(incl),
  };
}

// ---------------------------------------------------------------------------------------------
// Stall-todo triage
// ---------------------------------------------------------------------------------------------

/** Thresholds of the triage rule; percentages are shares of the watchdog's sampled CPU profile. */
export const TRIAGE_THRESHOLDS = Object.freeze({ gcPct: 25, appPct: 40, nativePct: 40 });

const PSEUDO_FRAMES = new Set(['(garbage collector)', '(program)', '(idle)', '(root)']);

/**
 * Classify one "Event-loop stall" todo from the evidence its watchdog body records (CPU profile of
 * the stalled window). Order matters: a profile dominated by the garbage collector is a GC/heap
 * symptom even when an app frame also shows up; otherwise a dominant app frame is a cause of its
 * own; a dominant native frame (JSON, SQLite, fs) is a cause in the code that called it; anything
 * else has no dominant frame and is read as a sample taken during a pause.
 *
 * @param {{ gcPct?: number|null, topLibPct?: number|null, topOverallFn?: string|null, topOverallPct?: number|null, sampledMs?: number|null }} row
 * @returns {{ verdict: 'gc' | 'app' | 'native' | 'diffuse' | 'no-data', reason: string }}
 */
export function classifyStall(row, t = TRIAGE_THRESHOLDS) {
  const num = (v) => (Number.isFinite(Number(v)) && v !== null && v !== '' ? Number(v) : null);
  const gc = num(row?.gcPct);
  const app = num(row?.topLibPct);
  const overall = num(row?.topOverallPct);
  const overallFn = String(row?.topOverallFn || '');
  if (gc === null && app === null && overall === null) return { verdict: 'no-data', reason: 'body has no profile' };
  if (gc !== null && gc >= t.gcPct && gc >= (app ?? 0)) return { verdict: 'gc', reason: `GC ${gc}% of the stalled window` };
  if (app !== null && app >= t.appPct) return { verdict: 'app', reason: `top app frame ${app}%` };
  if (overall !== null && overall >= t.nativePct && !PSEUDO_FRAMES.has(overallFn)) {
    return { verdict: 'native', reason: `native/dependency frame ${overallFn} ${overall}%` };
  }
  return { verdict: 'diffuse', reason: `no frame >= ${t.appPct}% (top app ${app ?? 'n/a'}%, GC ${gc ?? 'n/a'}%)` };
}

// ---------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------

/** Replace every occurrence of the given private strings (paths, folders) with placeholders. */
export function scrub(value, replacements) {
  let text = JSON.stringify(value ?? null);
  const pairs = [...replacements].filter(([from]) => from && from.length > 3).sort((a, b) => b[0].length - a[0].length);
  for (const [from, to] of pairs) {
    text = text.split(from).join(to);
    // Request URLs in logs carry the same paths percent-encoded (workspaceFolder=%2Fhome%2F...).
    const encoded = encodeURIComponent(from);
    if (encoded !== from) text = text.split(encoded).join(to);
  }
  return JSON.parse(text);
}

export const mb = (bytes) => (Number.isFinite(bytes) ? Math.round(bytes / 1048576) : null);
const pctText = (ratio) => (Number.isFinite(ratio) ? `${Math.round(ratio * 1000) / 10}%` : 'n/a');
const num = (v, unit = '') => (v === null || v === undefined || !Number.isFinite(Number(v)) ? 'n/a' : `${v}${unit}`);

/** One measurement point (warm-up end or run end) as a flat row. */
export function pointRow(label, point) {
  const w = point?.perf?.windows || {};
  const pick = point?.window && w[point.window] ? w[point.window] : (w['5m']?.samples ? w['5m'] : w['1m'] || {});
  return {
    label,
    atSec: point?.atSec ?? null,
    heapUsedMb: mb(point?.stats?.heap?.used_heap_size),
    heapTotalMb: mb(point?.stats?.heap?.total_heap_size),
    rssMb: mb(point?.stats?.memory?.rss),
    externalMb: mb(point?.stats?.memory?.external),
    gcBusy: pick?.gc?.busyRatio ?? null,
    loopP99Ms: pick?.eventLoopDelayMs?.p99 ?? null,
    loopMaxMs: pick?.eventLoopDelayMs?.max ?? null,
    elu: pick?.elu ?? null,
  };
}

/** Markdown fragment of a summary (pasted into the report). */
export function formatSummaryMarkdown(summary) {
  const lines = [];
  lines.push(`Schema \`${summary.schema}\`, boot ${num(summary.bootMs, ' ms')}, measured window ${num(summary.durationMin, ' min')} after ${num(summary.warmupSec, ' s')} warm-up.`, '');
  lines.push('| Point | t [s] | heap used [MB] | heap total [MB] | RSS [MB] | GC busy | loop p99 [ms] | loop max [ms] | ELU |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const r of summary.points || []) {
    lines.push(`| ${r.label} | ${num(r.atSec)} | ${num(r.heapUsedMb)} | ${num(r.heapTotalMb)} | ${num(r.rssMb)} | ${pctText(r.gcBusy)} | ${num(r.loopP99Ms)} | ${num(r.loopMaxMs)} | ${num(r.elu)} |`);
  }
  if (summary.heapSites?.length) {
    lines.push('', '| # | Allocation site (live) | MB | % of sampled | Leaf |', '|---:|---|---:|---:|---|');
    summary.heapSites.forEach((s, i) => lines.push(`| ${i + 1} | \`${s.site}\` | ${(s.bytes / 1048576).toFixed(1)} | ${s.percent}% | ${s.leaf} |`));
  }
  if (summary.routes) {
    lines.push('', '| Route | n | errors | p50 | p95 | p99 | max |', '|---|---:|---:|---:|---:|---:|---:|');
    const rows = Object.entries(summary.routes).sort((a, b) => (b[1].p95 ?? 0) - (a[1].p95 ?? 0));
    for (const [route, r] of rows) lines.push(`| ${route} | ${r.count} | ${r.errors} | ${num(r.p50)} | ${num(r.p95)} | ${num(r.p99)} | ${num(r.max)} |`);
  }
  if (summary.cpu?.inclusive?.length) {
    lines.push('', `CPU profile: ${summary.cpu.totalMs} ms, busy ${summary.cpu.busyMs} ms, GC ${summary.cpu.gcPercentOfBusy}% of busy.`, '');
    lines.push('| Function (inclusive) | ms | % busy |', '|---|---:|---:|');
    for (const r of summary.cpu.inclusive.slice(0, 10)) lines.push(`| \`${r.fn}\` | ${r.ms} | ${r.percentOfBusy}% |`);
  }
  return `${lines.join('\n')}\n`;
}
