#!/usr/bin/env node
// Heap / GC / event-loop diagnosis on an isolated copy of a Cretli data directory (manual run, not
// part of CI). See docs/perf/2026-12-heap-diagnosis.md for the method and results.
//
//   node scripts/perf/heap/run.mjs --data-dir <data-dir> [--duration-min 10] [--out-dir <dir>]
//
// Safety model:
//  - the source directory is only read; files matching the secret denylist are never opened;
//  - live SQLite files are never copied: every database comes from the newest backups/auto/* copy;
//  - the copy lives in a private mkdtemp root (0700) and is deleted at the end (unless --keep-copy);
//  - the second server binds 127.0.0.1 on a free port with a scrubbed environment (no credentials),
//    all Watchers forced off, worktree janitor off, and runs through entry.mjs, which blocks child
//    processes, signals to foreign PIDs and fs writes outside the temp root. The guard patches the
//    JS `fs`/`child_process`/`process.kill` APIs only: it does not cover Worker threads, native
//    SQLite writes (those are confined by the copied database paths) or outbound network traffic
//    (the scrubbed environment carries no credentials, but sockets are not blocked);
//  - its oom_score_adj is raised to 1000 so memory pressure kills the copy, never the live server,
//    and the run aborts when host MemAvailable falls under --min-free-mb.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { freePort, signIn, timedRequest } from '../bench/server.mjs';
import { summarizeRoute } from '../bench/report.mjs';
import {
  USAGE, SUMMARY_SCHEMA, parseArgs, classifyEntry, selectBackupSqlite, disableWatchers, aggregateHeapProfile,
  aggregateCpuProfile, scrub, pointRow, formatSummaryMarkdown, mb,
} from './lib.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ENTRY = fileURLToPath(new URL('./entry.mjs', import.meta.url));
const MARKER = '.cretli-heap-diag';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (line) => console.log(`[heap-diag ${new Date().toISOString().slice(11, 19)}] ${line}`);

function memAvailableMb() {
  try {
    const m = /MemAvailable:\s+(\d+)/.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
    return m ? Math.round(Number(m[1]) / 1024) : Math.round(os.freemem() / 1048576);
  } catch { return Math.round(os.freemem() / 1048576); }
}

/** Private temp root owned by this run. */
function createRoot() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-heap-diag-')));
  fs.chmodSync(root, 0o700);
  const token = randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(root, MARKER), `${token}\n`, { mode: 0o600 });
  for (const d of ['data', 'home', 'tmp', 'workspace', 'artifacts']) fs.mkdirSync(path.join(root, d), { mode: 0o700 });
  return { root, token, dir: path.join(root, 'data') };
}

function removeRoot(root) {
  if (!root || !path.basename(root).startsWith('cretli-heap-diag-') || path.dirname(root) !== fs.realpathSync(os.tmpdir())) return;
  if (!fs.existsSync(path.join(root, MARKER))) return;
  fs.rmSync(root, { recursive: true, force: true });
}

/** Walk the source and build the copy plan without opening any file. */
function planCopy(source) {
  const plan = { copy: [], bytes: 0, secret: [], skipped: new Map(), liveSqlite: [], sqlite: new Map(), sqliteBytes: 0 };
  const walk = (rel) => {
    const abs = path.join(source, rel);
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const verdict = classifyEntry(r);
      if (verdict.action === 'secret') { plan.secret.push(r); continue; }
      if (verdict.action === 'skip') { plan.skipped.set(verdict.reason, (plan.skipped.get(verdict.reason) || 0) + 1); continue; }
      if (verdict.action === 'sqlite-live') { plan.liveSqlite.push(r); continue; }
      if (e.isSymbolicLink()) { plan.skipped.set('symlink', (plan.skipped.get('symlink') || 0) + 1); continue; }
      if (e.isDirectory()) { walk(r); continue; }
      if (!e.isFile()) continue;
      plan.copy.push(r);
      try { plan.bytes += fs.statSync(path.join(source, r)).size; } catch { /* vanished */ }
    }
  };
  walk('');
  // SQLite: newest auto-backup that holds each database.
  const autoDir = path.join(source, 'backups', 'auto');
  const listing = [];
  let backups = [];
  try { backups = fs.readdirSync(autoDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { /* none */ }
  for (const backup of backups) {
    const files = [];
    const walkB = (rel) => {
      let entries;
      try { entries = fs.readdirSync(path.join(autoDir, backup, rel), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (classifyEntry(r).action === 'secret') continue;
        if (e.isDirectory() && !e.isSymbolicLink()) walkB(r);
        else if (e.isFile() && /\.sqlite(-wal)?$/.test(e.name)) files.push(r);
      }
    };
    walkB('');
    if (files.length) listing.push({ backup, files });
  }
  plan.sqlite = selectBackupSqlite(listing);
  for (const [, { backup, files }] of plan.sqlite) {
    for (const f of files) { try { plan.sqliteBytes += fs.statSync(path.join(autoDir, backup, f)).size; } catch { /* vanished */ } }
  }
  return plan;
}

async function executeCopy(source, dest, plan) {
  let done = 0;
  for (const rel of plan.copy) {
    const to = path.join(dest, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try { await fs.promises.copyFile(path.join(source, rel), to); } catch { /* vanished between plan and copy */ }
    done += 1;
    if (done % 5000 === 0) log(`copied ${done}/${plan.copy.length} files`);
  }
  for (const [db, { backup, files }] of plan.sqlite) {
    for (const f of files) {
      const to = path.join(dest, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      const t0 = Date.now();
      await fs.promises.copyFile(path.join(source, 'backups', 'auto', backup, f), to);
      log(`sqlite ${f} from backup ${backup} (${mb(fs.statSync(to).size)} MB, ${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    }
    void db;
  }
  // Every Watcher row is forced off and paused in the copy.
  const watchersFile = path.join(dest, 'workspace-watchers.json');
  let folders = [];
  if (fs.existsSync(watchersFile)) {
    const doc = JSON.parse(fs.readFileSync(watchersFile, 'utf8'));
    folders = Object.values(doc?.items || {}).map((r) => r?.workspaceFolder).filter((f) => typeof f === 'string' && f);
    fs.writeFileSync(watchersFile, JSON.stringify(disableWatchers(doc)));
  }
  return { folders: [...new Set(folders)] };
}

function serverEnv(owner, port, opts) {
  return {
    PATH: process.env.PATH || '/usr/bin:/bin', LANG: process.env.LANG || 'C.UTF-8',
    HOME: path.join(owner.root, 'home'), XDG_CONFIG_HOME: path.join(owner.root, 'home', '.config'), XDG_CACHE_HOME: path.join(owner.root, 'home', '.cache'),
    TMPDIR: path.join(owner.root, 'tmp'),
    CRETLI_DATA_DIR: owner.dir, CURSOR_REMOTE_DATA_DIR: owner.dir, CRETLI_HEAP_DIAG_ROOT: owner.root, CRETLI_HEAP_DIAG_TOKEN: owner.token,
    CRETLI_HEAP_DIAG_SAMPLING: String(opts.samplingIntervalBytes),
    PORT: String(port), CRETLI_BIND: '127.0.0.1', USE_HTTPS: '0', NODE_ENV: 'production', CRETLI_DELEGATION_STORE: 'sqlite',
    CRETLI_WORKTREE_JANITOR: '0', WORKSPACE_FOLDER: path.join(owner.root, 'workspace'),
  };
}

async function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (error) { console.error(`${error.message}\n\n${USAGE}`); process.exit(2); }
  if (opts.help) { console.log(USAGE); return; }
  const source = fs.realpathSync(path.resolve(opts.dataDir));
  if (!fs.statSync(source).isDirectory()) throw new Error('--data-dir is not a directory');

  const t0 = Date.now();
  const plan = planCopy(source);
  const planSummary = {
    files: plan.copy.length, bytesMb: mb(plan.bytes), secretsExcluded: plan.secret.length,
    secretTopLevel: [...new Set(plan.secret.map((r) => r.split('/')[0]))].sort(),
    skipped: Object.fromEntries(plan.skipped), liveSqliteIgnored: plan.liveSqlite.length,
    sqlite: Object.fromEntries([...plan.sqlite].map(([db, v]) => [db, v.backup])), sqliteMb: mb(plan.sqliteBytes),
  };
  log(`copy plan: ${JSON.stringify(planSummary)}`);
  if (opts.dryRun) return;
  const needMb = mb(plan.bytes + plan.sqliteBytes) + 1024;
  const freeDiskMb = Math.round((fs.statfsSync(os.tmpdir()).bavail * fs.statfsSync(os.tmpdir()).bsize) / 1048576);
  if (freeDiskMb < needMb) throw new Error(`not enough disk in the temp directory: ${freeDiskMb} MB free, ${needMb} MB needed`);

  const owner = createRoot();
  const outDir = opts.outDir ? path.resolve(opts.outDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-heap-report-'));
  fs.mkdirSync(outDir, { recursive: true });
  const replacements = new Map([[owner.root, '<diag-root>'], [source, '<data-dir>'], [os.homedir(), '<home>'], [REPO_ROOT, '<repo>']]);
  let child = null;
  let exited = false;
  let aborted = '';
  const onSignal = (sig) => { aborted = `signal ${sig}`; };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  const summary = { schema: SUMMARY_SCHEMA, startedAt: new Date().toISOString(), plan: planSummary, durationMin: opts.durationMin, warmupSec: opts.warmupSec, concurrency: opts.concurrency };
  try {
    const { folders } = await executeCopy(source, owner.dir, plan);
    folders.forEach((f, i) => replacements.set(f, `<workspace-${i}>`));
    summary.copySec = Math.round((Date.now() - t0) / 1000);
    summary.workspaces = folders.length;
    log(`copy done in ${summary.copySec} s, ${folders.length} workspaces`);

    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const nodeArgs = [...(opts.maxOldSpaceMb ? [`--max-old-space-size=${opts.maxOldSpaceMb}`] : []), ENTRY];
    const serverLog = fs.openSync(path.join(owner.root, 'server.log'), 'w');
    child = spawn(process.execPath, nodeArgs, { cwd: path.join(owner.root, 'workspace'), env: serverEnv(owner, port, opts), stdio: ['ignore', serverLog, serverLog, 'ipc'] });
    child.on('exit', (code, sig) => { exited = true; summary.serverExit = { code, signal: sig }; });
    try { fs.writeFileSync(`/proc/${child.pid}/oom_score_adj`, '1000'); } catch { log('could not raise oom_score_adj'); }

    let nextId = 0;
    const pending = new Map();
    child.on('message', (/** @type {any} */ m) => { const p = pending.get(m?.id); if (!p) return; pending.delete(m.id); clearTimeout(p.timer); if (m.ok) p.resolve(m); else p.reject(new Error(m.error)); });
    const rpc = (type, payload = {}, timeoutMs = 300_000) => new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`rpc timeout ${type}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.send({ id, type, ...payload });
    });

    const bootStart = Date.now();
    for (;;) {
      if (exited) throw new Error('server exited during boot (see server.log)');
      // The server title is "cretli" and a fatal handler may hang in shutdown: treat the log line as the failure.
      try { if (fs.readFileSync(path.join(owner.root, 'server.log'), 'utf8').includes('[fatal]')) throw new Error('server hit a fatal error during boot (see server.log)'); } catch (e) { if (String(e?.message).includes('fatal')) throw e; }
      if (aborted) throw new Error(aborted);
      if (memAvailableMb() < opts.minFreeMb) throw new Error(`host MemAvailable below ${opts.minFreeMb} MB during boot`);
      if (Date.now() - bootStart > opts.bootTimeoutSec * 1000) throw new Error('boot timeout');
      try {
        const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(5000) });
        if (res.ok && (await res.json())?.lifecycle?.state === 'ready') break;
      } catch { /* not up yet */ }
      await sleep(500);
    }
    summary.bootMs = Date.now() - bootStart;
    log(`server ready in ${summary.bootMs} ms`);
    const auth = await signIn(base);
    const call = (method, url, body, timeoutMs = 120_000) => timedRequest(base, auth, method, url, body, timeoutMs);
    const perf = async () => {
      const res = await call('GET', '/api/diagnostics/performance', undefined, 60_000);
      return res.status === 200 ? { windows: res.json?.windows, routes: res.json?.routes, loop_blocks: res.json?.loop_blocks, heapUsedBytes: res.json?.heapUsedBytes, rssBytes: res.json?.rssBytes } : null;
    };
    const point = async (label, window) => ({ label, window, atSec: Math.round((Date.now() - bootStart) / 1000), stats: (await rpc('stats')).stats, perf: await perf() });
    const points = [await point('after boot', '1m')];

    // Workspaces and chat ids for the profile.
    const scopes = folders.length ? folders : [path.join(owner.root, 'workspace')];
    const chatIds = [];
    for (const f of scopes) {
      const res = await call('GET', `/api/chats?workspaceFolder=${encodeURIComponent(f)}`);
      chatIds.push(Array.isArray(res.json?.chats) ? res.json.chats.map((c) => c?.id).filter(Boolean).slice(0, 16) : []);
    }
    const q = (w) => `workspaceFolder=${encodeURIComponent(scopes[w])}`;
    /**
     * Read-only UI poll profile of the perf bench (scripts/perf/bench/run.mjs) without the write routes.
     * @type {Array<[string, string, (w: number) => string, ((w: number) => object)?]>}
     */
    const profile = [
      ['GET /api/health', 'GET', () => '/api/health'],
      ['GET /api/workspace-watcher', 'GET', (w) => `/api/workspace-watcher?${q(w)}`],
      ['GET /api/workspace-watcher/blocked', 'GET', (w) => `/api/workspace-watcher/blocked?${q(w)}`],
      ['GET /api/decisions', 'GET', (w) => `/api/decisions?${q(w)}`],
      ['POST /api/chats/history-batch', 'POST', () => '/api/chats/history-batch', (w) => ({ chats: chatIds[w].slice(0, 8).map((id) => ({ id, since: 0, limit: 50 })) })],
      ['GET /api/native-subagents/discovery', 'GET', (w) => `/api/native-subagents/discovery?${q(w)}&parents=${chatIds[w].join(',')}`],
      ['GET /api/chats/:parentId/native-subagents', 'GET', (w) => `/api/chats/${chatIds[w][0] || 'none'}/native-subagents?${q(w)}`],
      ['GET /api/chats/agent-states', 'GET', (w) => `/api/chats/agent-states?${q(w)}`],
      ['GET /api/todos', 'GET', (w) => `/api/todos?${q(w)}`],
      ['GET /api/chats', 'GET', (w) => `/api/chats?${q(w)}`],
      ['GET /api/notifications', 'GET', () => '/api/notifications'],
    ];
    /** @type {Record<string, { times: number[], errors: number, statuses: Record<string, number>, lastError?: string }>} */
    const samples = Object.fromEntries(profile.map(([route]) => [route, { times: [], errors: 0, statuses: {} }]));
    let stopLoad = false;
    const lanes = [];
    for (let lane = 0; lane < opts.concurrency; lane += 1) {
      lanes.push((async () => {
        let step = lane;
        await sleep(lane * 50);
        while (!stopLoad && !aborted && !exited) {
          const started = Date.now();
          const [route, method, url, body] = profile[step % profile.length];
          const w = Math.floor(step / profile.length) % scopes.length;
          step += 1;
          const res = await call(method, url(w), body?.(w));
          const row = samples[route];
          row.times.push(res.ms);
          row.statuses[res.status] = (row.statuses[res.status] || 0) + 1;
          if (res.status < 200 || res.status >= 300) { row.errors += 1; row.lastError = `HTTP ${res.status} ${res.error || ''}`.trim(); }
          await sleep(Math.max(0, 250 - (Date.now() - started)));
        }
      })());
    }

    const timeline = [];
    const poll = async () => {
      const p = await perf().catch(() => null);
      const s = await rpc('stats', {}, 60_000).then((r) => r.stats).catch(() => null);
      const w = p?.windows?.['1m'] || {};
      timeline.push({ atSec: Math.round((Date.now() - bootStart) / 1000), heapUsedMb: mb(s?.heap?.used_heap_size), rssMb: mb(s?.memory?.rss), gcBusy: w.gc?.busyRatio ?? null, loopP99Ms: w.eventLoopDelayMs?.p99 ?? null, loopMaxMs: w.eventLoopDelayMs?.max ?? null, elu: w.elu ?? null, hostAvailMb: memAvailableMb() });
      if (memAvailableMb() < opts.minFreeMb) aborted = `host MemAvailable below ${opts.minFreeMb} MB`;
    };
    const waitUntil = async (deadline) => {
      while (Date.now() < deadline && !aborted && !exited) {
        await sleep(Math.min(opts.pollSec * 1000, Math.max(0, deadline - Date.now())));
        await poll();
      }
    };

    const loadStart = Date.now();
    await waitUntil(loadStart + opts.warmupSec * 1000);
    if (aborted || exited) throw new Error(aborted || 'server exited during warm-up');
    points.push(await point('after warm-up', '1m'));
    const warmFile = (await rpc('heapProfile', { name: 'heap-warm' })).file;
    log(`warm-up point: heap ${mb(points[1].stats.heap.used_heap_size)} MB`);
    const measureStart = Date.now();
    if (opts.cpuProfileSec > 0) {
      const cpuFile = (await rpc('cpuProfile', { name: 'cpu-load', ms: opts.cpuProfileSec * 1000 }, (opts.cpuProfileSec + 120) * 1000)).file;
      summary.cpu = aggregateCpuProfile(JSON.parse(fs.readFileSync(cpuFile, 'utf8')), { repoRoot: REPO_ROOT, topN: 20 });
      fs.copyFileSync(cpuFile, path.join(outDir, 'cpu-load.cpuprofile'));
    }
    await waitUntil(measureStart + opts.durationMin * 60_000);
    stopLoad = true;
    await Promise.all(lanes);
    if (exited) throw new Error('server exited during the measurement (see server.log)');
    points.push(await point(`after ${opts.durationMin} min`, '5m'));
    const endFile = (await rpc('heapProfile', { name: 'heap-end' })).file;
    if (opts.heapSnapshot) {
      const snap = await rpc('heapSnapshot', { name: 'heap-end', minFreeMb: opts.minFreeMb }, 1_800_000);
      summary.heapSnapshot = snap.skipped ? { skipped: snap.skipped } : { file: 'heap-end.heapsnapshot' };
      if (snap.file) fs.copyFileSync(snap.file, path.join(outDir, 'heap-end.heapsnapshot'));
    }
    const heapWarm = aggregateHeapProfile(JSON.parse(fs.readFileSync(warmFile, 'utf8')), { repoRoot: REPO_ROOT, topN: 20 });
    const heapEnd = aggregateHeapProfile(JSON.parse(fs.readFileSync(endFile, 'utf8')), { repoRoot: REPO_ROOT, topN: 20 });
    fs.copyFileSync(warmFile, path.join(outDir, 'heap-warm.heapprofile'));
    fs.copyFileSync(endFile, path.join(outDir, 'heap-end.heapprofile'));

    const measured = timeline.filter((r) => r.atSec * 1000 >= measureStart - bootStart);
    const vals = (k) => measured.map((r) => r[k]).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const median = (a) => (a.length ? a[Math.floor(a.length / 2)] : null);
    summary.measured = {
      polls: measured.length,
      gcBusyMean: vals('gcBusy').length ? Math.round((vals('gcBusy').reduce((s, v) => s + v, 0) / vals('gcBusy').length) * 1000) / 1000 : null,
      gcBusyMax: vals('gcBusy').at(-1) ?? null,
      loopP99Median: median(vals('loopP99Ms')), loopP99Max: vals('loopP99Ms').at(-1) ?? null, loopMaxMs: vals('loopMaxMs').at(-1) ?? null,
      heapUsedMbMin: vals('heapUsedMb')[0] ?? null, heapUsedMbMax: vals('heapUsedMb').at(-1) ?? null,
    };
    summary.points = points.map((p) => pointRow(p.label, p));
    summary.spaces = points.at(-1).stats.spaces.map((s) => ({ name: s.name, usedMb: mb(s.used) }));
    summary.blocked = points.at(-1).stats.blocked;
    summary.heapSampled = { warmMb: mb(heapWarm.totalBytes), endMb: mb(heapEnd.totalBytes), warmFiles: heapWarm.files, endFiles: heapEnd.files };
    summary.heapSites = heapEnd.sites;
    summary.heapSitesWarm = heapWarm.sites;
    summary.routes = Object.fromEntries(Object.entries(samples).map(([r, row]) => [r, summarizeRoute(row)]));
    summary.serverRoutes = points.at(-1).perf?.routes ?? null;
    summary.loopBlocks = points.at(-1).perf?.loop_blocks ?? null;
    summary.timeline = timeline;
  } catch (error) {
    summary.error = String(error?.stack || error?.message || error);
    log(`ERROR: ${error?.message || error}`);
  } finally {
    if (child && !exited) {
      child.kill('SIGTERM');
      await Promise.race([once(child, 'exit'), sleep(60_000)]);
      if (!exited) { child.kill('SIGKILL'); await Promise.race([once(child, 'exit'), sleep(5000)]); }
    }
    try {
      const logText = fs.readFileSync(path.join(owner.root, 'server.log'), 'utf8').slice(-200_000);
      fs.writeFileSync(path.join(outDir, 'server.log'), scrub(logText, replacements));
    } catch { /* no log */ }
    summary.finishedAt = new Date().toISOString();
    const clean = scrub(summary, replacements);
    fs.writeFileSync(path.join(outDir, 'summary.json'), `${JSON.stringify(clean, null, 2)}\n`);
    if (clean.points) fs.writeFileSync(path.join(outDir, 'summary.md'), formatSummaryMarkdown(clean));
    if (!opts.keepCopy) removeRoot(owner.root);
    log(`artifacts in ${outDir}${opts.keepCopy ? `; copy kept in ${owner.root}` : ''}`);
    if (summary.error) process.exitCode = 1;
  }
}

await main();
