// Unit tests of the pure parts of the heap diagnosis script (scripts/perf/heap/lib.mjs): CLI parsing,
// the copy plan (secret denylist, skip list, SQLite-from-backup rule), Watcher disabling, profile
// aggregation and the summary formatter. The script itself is a manual run and is not executed here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseArgs, DEFAULTS, classifyEntry, isSecretPath, selectBackupSqlite, disableWatchers, appFile,
  aggregateHeapProfile, aggregateCpuProfile, scrub, pointRow, formatSummaryMarkdown, SUMMARY_SCHEMA, classifyStall,
} from '../scripts/perf/heap/lib.mjs';
import { renderTriage } from '../scripts/perf/heap/triage.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = '/repo';

test('parseArgs: defaults, numbers, flags and inline values', () => {
  const opts = parseArgs(['--data-dir', '/d', '--duration-min=3', '--warmup-sec', '30', '--heap-snapshot', '--keep-copy']);
  assert.equal(opts.dataDir, '/d');
  assert.equal(opts.durationMin, 3);
  assert.equal(opts.warmupSec, 30);
  assert.equal(opts.heapSnapshot, true);
  assert.equal(opts.keepCopy, true);
  assert.equal(opts.concurrency, DEFAULTS.concurrency);
  assert.equal(opts.dryRun, false);
});

test('parseArgs: rejects missing data dir, unknown options and bad numbers', () => {
  assert.throws(() => parseArgs([]), /--data-dir is required/);
  assert.throws(() => parseArgs(['--data-dir', '/d', '--bogus']), /unknown option/);
  assert.throws(() => parseArgs(['--data-dir', '/d', '--duration-min', 'abc']), /non-negative number/);
  assert.throws(() => parseArgs(['--data-dir', '/d', '--duration-min', '0']), /positive/);
  assert.throws(() => parseArgs(['--data-dir']), /needs a value/);
  assert.throws(() => parseArgs(['--data-dir', '/d', '--concurrency', '0']), /at least 1/);
  assert.equal(parseArgs(['--help']).help, true);
});

test('copy plan: secrets are denied at any depth and win over every other rule', () => {
  for (const rel of [
    '.env', '.env.local', 'auth.json', 'auth.json.bak-20260905', 'mcp-secrets.json', 'mcp-integration-secret.json',
    'billing-account-hmac-secret.json', 'vapid-keys.json', 'ssh-keys.json', 'key.pem', 'cert.pem', 'ca/root.crt',
    'sessions.json', 'mcp-managed-tokens/x.json', 'claude-home/.credentials.json', 'codex-home/auth.json',
    'config.json', 'mcp.json', 'projects.json', 'chrome-ext/state.json', 'deep/dir/id_ed25519', 'x/api_key.txt',
    'storage/secret-store.sqlite',
    // R1A1-F1: credential documents that used to fall through to `copy`.
    'fleet-instances.json', 'widget-installations.json', 'esp32-ota/state.json', 'apk-releases.json',
    'settings-recovery/config-2026-12-05T10-00-00.json', 'settings-recovery/mcp-2026-12-05T10-00-00.json',
    'settings-snapshots/2026-12-05/config.snapshot', 'native-homes/claude/x.json', 'agent-transcripts/a/b.jsonl',
    'cursor-share/x', 'ssl/server.crt', 'tls/fullchain', 'certs/x.crt', 'ca/root.crt', 'sdk-agent-store/a/b',
    'deep/x/oauth-state.json', 'x/session_cookies.json', 'x/refresh-token', 'x/MY_SECRET',
  ]) {
    assert.equal(classifyEntry(rel).action, 'secret', rel);
    assert.equal(isSecretPath(rel), true, rel);
  }
});

test('copy plan: every PROTECTED_TOP and CREDENTIAL_PATHS entry of the offline backup is a secret', async () => {
  const { CREDENTIAL_PATHS } = await import('../lib/backup/offline/managed-files.js');
  const src = fs.readFileSync(new URL('../lib/backup/offline/managed-files.js', import.meta.url), 'utf8');
  const block = /const PROTECTED_TOP = new Set\(\[([\s\S]*?)\]\)/.exec(src);
  assert.ok(block, 'PROTECTED_TOP literal not found in managed-files.js');
  const protectedTop = [...block[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(protectedTop.length >= 10, 'PROTECTED_TOP parse looks wrong');
  assert.ok(CREDENTIAL_PATHS.length >= 5);
  for (const rel of [...protectedTop, ...protectedTop.map((p) => `${p}/nested/file.json`), ...CREDENTIAL_PATHS]) {
    assert.equal(classifyEntry(rel).action, 'secret', rel);
  }
});

test('copy plan: content-addressed todo-material paths are copied (R1A1-F2)', () => {
  const hex = 'ca'.padEnd(64, '0f');
  for (const rel of [
    `todo-material/ca/${hex}`, `todo-material/ca/${hex}.deleting`, 'todo-material/ce/' + 'ce'.padEnd(64, 'ab'),
    `todo-material/pins/${hex}.1765000000000.pin`, 'todo-material/00/' + '0'.repeat(64),
    'chat-history/tokenizer-notes.jsonl', 'docs/secretary.md',
  ]) {
    assert.equal(classifyEntry(rel).action, 'copy', rel);
  }
  // Every two-character hex shard must survive the denylist.
  for (let i = 0; i < 256; i += 1) {
    const shard = i.toString(16).padStart(2, '0');
    assert.equal(classifyEntry(`todo-material/${shard}/${shard.padEnd(64, '9')}`).action, 'copy', shard);
  }
});

test('copy plan: live SQLite is never copied, bulky/live-state entries are skipped, data is copied', () => {
  assert.equal(classifyEntry('delegations.sqlite').action, 'sqlite-live');
  assert.equal(classifyEntry('storage/cretli-store.sqlite-wal').action, 'sqlite-live');
  assert.equal(classifyEntry('decisions/decisions.sqlite.full-check').action, 'sqlite-live');
  for (const rel of ['backups/auto/x/delegations.sqlite', 'child-processes.json', 'job-queue/job-queue.sqlite',
    'server.log', 'supervisor.log.2', 'chats.json.daily-2026-12-01.json', 'context-send-manifests.json.pre-prune.bak',
    'workspace-watchers.lock.sqlite', 'wakeups.json', 'apps-state.json', 'uploads/a.png', 'storage-control/owner-lease.json']) {
    assert.equal(classifyEntry(rel).action, 'skip', rel);
  }
  for (const rel of ['chats.json', 'context-send-manifests.json', 'model-pick-decisions.json', 'todos/abc.json', 'workspace-watchers.json', 'chat-history/x.jsonl',
    'storage-control/history-backend.json', '.cretli-control/chat-search-dataset.json']) {
    assert.equal(classifyEntry(rel).action, 'copy', rel);
  }
  assert.equal(classifyEntry('../etc/passwd').action, 'skip');
  assert.equal(classifyEntry('/abs/path').action, 'skip');
});

test('selectBackupSqlite: newest backup holding each database, wal kept, shm/lock/secret dropped', () => {
  const picked = selectBackupSqlite([
    { backup: '2026-12-05T10-00-00-000Z', files: ['delegations.sqlite', 'recovery.sqlite', 'storage/cretli-store.sqlite'] },
    { backup: '2026-12-05T19-43-29-757Z', files: ['delegations.sqlite', 'storage/cretli-store.sqlite', 'storage/cretli-store.sqlite-wal', 'storage/cretli-store.sqlite-shm', 'x.lock.sqlite', 'secret.sqlite'] },
    { backup: '2026-12-05T21-48-59-529Z', files: ['chats.json'] },
  ]);
  assert.deepEqual([...picked.keys()].sort(), ['delegations.sqlite', 'recovery.sqlite', 'storage/cretli-store.sqlite']);
  assert.equal(picked.get('delegations.sqlite').backup, '2026-12-05T19-43-29-757Z');
  assert.equal(picked.get('recovery.sqlite').backup, '2026-12-05T10-00-00-000Z');
  assert.deepEqual(picked.get('storage/cretli-store.sqlite').files, ['storage/cretli-store.sqlite', 'storage/cretli-store.sqlite-wal']);
});

test('disableWatchers: every row forced off and paused without touching other fields', () => {
  const doc = { v: 1, items: { a: { workspaceFolder: '/w', mode: 'autopilot', enabled: true, paused: false, activeCycles: [{ id: 1 }], cycles: [1] } } };
  const out = disableWatchers(doc);
  assert.deepEqual(out.items.a, { workspaceFolder: '/w', mode: 'off', enabled: false, paused: true, activeCycles: [], activeCycle: null, lease: null, cycles: [1] });
  assert.equal(doc.items.a.mode, 'autopilot', 'input not mutated');
  assert.equal(disableWatchers(null), null);
});

const frame = (fn, url, line = 0) => ({ functionName: fn, url, lineNumber: line, columnNumber: 0, scriptId: '0' });

test('appFile: only repo files outside node_modules count as application frames', () => {
  assert.equal(appFile(`file://${ROOT}/lib/a.js`, ROOT), 'lib/a.js');
  assert.equal(appFile(`${ROOT}/lib/a.js`, ROOT), 'lib/a.js');
  assert.equal(appFile(`${ROOT}/node_modules/x/i.js`, ROOT), '');
  assert.equal(appFile('node:fs', ROOT), '');
  assert.equal(appFile('', ROOT), '');
});

test('aggregateHeapProfile: live bytes attributed to the deepest application frame', () => {
  const profile = { head: { callFrame: frame('(root)', ''), selfSize: 0, children: [
    { callFrame: frame('loadStore', `${ROOT}/lib/persist/store.js`, 9), selfSize: 100, children: [
      { callFrame: frame('parse', ''), selfSize: 4000, children: [] },
      { callFrame: frame('dep', `${ROOT}/node_modules/d/i.js`), selfSize: 500, children: [] },
    ] },
    { callFrame: frame('(program)', ''), selfSize: 50, children: [] },
  ] } };
  const out = aggregateHeapProfile(profile, { repoRoot: ROOT });
  assert.equal(out.totalBytes, 4650);
  assert.equal(out.sites[0].site, 'lib/persist/store.js:10 loadStore');
  assert.equal(out.sites[0].bytes, 4600);
  assert.equal(out.sites[0].leaf, 'parse [native/dep]');
  assert.equal(out.sites[1].site, '(no application frame)');
  assert.equal(out.files[0].file, 'lib/persist/store.js');
  assert.deepEqual(aggregateHeapProfile(null), { totalBytes: 0, sites: [], files: [] });
});

test('aggregateCpuProfile: self/inclusive time per app function, idle and GC separated', () => {
  const profile = {
    nodes: [
      { id: 1, callFrame: frame('(root)', ''), children: [2, 5, 6] },
      { id: 2, callFrame: frame('handler', `${ROOT}/lib/routes/r.js`, 4), children: [3] },
      { id: 3, callFrame: frame('serialize', `${ROOT}/lib/persist/p.js`, 1), children: [4] },
      { id: 4, callFrame: frame('stringify', ''), children: [] },
      { id: 5, callFrame: frame('(idle)', ''), children: [] },
      { id: 6, callFrame: frame('(garbage collector)', ''), children: [] },
    ],
    samples: [4, 4, 3, 5, 6],
    timeDeltas: [1000, 1000, 1000, 5000, 2000],
  };
  const out = aggregateCpuProfile(profile, { repoRoot: ROOT });
  assert.equal(out.totalMs, 10);
  assert.equal(out.busyMs, 5);
  assert.equal(out.gcMs, 2);
  assert.equal(out.gcPercentOfBusy, 40);
  assert.deepEqual(out.inclusive.map((r) => [r.fn, r.ms]), [['lib/persist/p.js:2 serialize', 3], ['lib/routes/r.js:5 handler', 3]]);
  assert.deepEqual(out.self.map((r) => [r.fn, r.ms]), [['lib/persist/p.js:2 serialize', 1]]);
});

test('scrub: private paths replaced (longest first) in nested values', () => {
  const out = scrub({ a: '/tmp/cretli-heap-diag-x/data/f', b: ['/home/u/data/x'] }, new Map([['/home/u/data', '<data-dir>'], ['/home/u', '<home>'], ['/tmp/cretli-heap-diag-x', '<diag-root>'], ['ab', 'ignored-short']]));
  assert.deepEqual(out, { a: '<diag-root>/data/f', b: ['<data-dir>/x'] });
});

test('scrub: percent-encoded paths in request URLs are replaced too', () => {
  const out = scrub({ line: 'GET /api/chats?workspaceFolder=%2Fsrv%2Fu%2Fprojects%2FPrivate 200' }, new Map([['/srv/u/projects/Private', '<workspace-0>']]));
  assert.deepEqual(out, { line: 'GET /api/chats?workspaceFolder=<workspace-0> 200' });
});

test('pointRow + formatSummaryMarkdown: numbers rendered, missing values as n/a', () => {
  const point = {
    atSec: 130, window: '1m',
    stats: { heap: { used_heap_size: 1024 * 1048576, total_heap_size: 1200 * 1048576 }, memory: { rss: 2048 * 1048576, external: 10 * 1048576 } },
    perf: { windows: { '1m': { samples: 6, gc: { busyRatio: 0.153 }, eventLoopDelayMs: { p99: 512.4, max: 900 }, elu: 0.8 } } },
  };
  const row = pointRow('after warm-up', point);
  assert.deepEqual(row, { label: 'after warm-up', atSec: 130, heapUsedMb: 1024, heapTotalMb: 1200, rssMb: 2048, externalMb: 10, gcBusy: 0.153, loopP99Ms: 512.4, loopMaxMs: 900, elu: 0.8 });
  const md = formatSummaryMarkdown({
    schema: SUMMARY_SCHEMA, bootMs: 1000, durationMin: 10, warmupSec: 120,
    points: [row, pointRow('empty', {})],
    heapSites: [{ site: 'lib/a.js:1 f', bytes: 3 * 1048576, percent: 50, leaf: 'parse [native/dep]' }],
    routes: { 'GET /api/x': { count: 2, errors: 0, p50: 1, p95: 2, p99: 2, max: 2 } },
    cpu: { totalMs: 10, busyMs: 5, gcPercentOfBusy: 40, inclusive: [{ fn: 'lib/a.js:1 f', ms: 3, percentOfBusy: 60 }] },
  });
  assert.match(md, /\| after warm-up \| 130 \| 1024 \| 1200 \| 2048 \| 15\.3% \| 512\.4 \| 900 \| 0\.8 \|/);
  assert.match(md, /\| empty \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \| n\/a \|/);
  assert.match(md, /\| 1 \| `lib\/a\.js:1 f` \| 3\.0 \| 50% \| parse \[native\/dep\] \|/);
  assert.match(md, /\| GET \/api\/x \| 2 \| 0 \| 1 \| 2 \| 2 \| 2 \|/);
  assert.match(md, /GC 40% of busy/);
});

test('classifyStall: GC wins over a smaller app frame, then app, native, diffuse and no-data', () => {
  assert.equal(classifyStall({ gcPct: 60, topLibPct: 30 }).verdict, 'gc');
  // A dominant app frame beats a GC share that is smaller than it.
  assert.equal(classifyStall({ gcPct: 30, topLibPct: 80 }).verdict, 'app');
  assert.equal(classifyStall({ gcPct: 6.9, topLibPct: 80.5 }).verdict, 'app');
  assert.equal(classifyStall({ gcPct: 5, topLibPct: 10, topOverallFn: 'JSON.parse', topOverallPct: 55 }).verdict, 'native');
  // Pseudo frames never count as a native cause.
  assert.equal(classifyStall({ gcPct: 5, topLibPct: 10, topOverallFn: '(program)', topOverallPct: 70 }).verdict, 'diffuse');
  assert.equal(classifyStall({ gcPct: 24.9, topLibPct: 39.9 }).verdict, 'diffuse');
  assert.equal(classifyStall({}).verdict, 'no-data');
  assert.equal(classifyStall({ gcPct: null, topLibPct: '', topOverallPct: undefined }).verdict, 'no-data');
});

test('renderTriage: one row per unique todo, malformed input fails loudly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heap-triage-test-'));
  try {
    const a = path.join(dir, 'a.jsonl');
    const b = path.join(dir, 'b.jsonl');
    fs.writeFileSync(a, `${JSON.stringify({ id: 'aaaaaaaa-1', status: 'idea', title: 'Event-loop stall: f (lib/x.js)', gcPct: 50, topLibPct: 10 })}\n\n`);
    fs.writeFileSync(b, [
      JSON.stringify({ id: 'bbbbbbbb-2', status: 'deferred', title: 'Event-loop stall: g | h (lib/y.js)', topLibFn: 'g', topLibPct: 90, gcPct: 2 }),
      JSON.stringify({ id: 'aaaaaaaa-1', status: 'idea', title: 'Event-loop stall: f (lib/x.js)', gcPct: 50 }),
    ].join('\n'));
    const res = renderTriage([a, b]);
    assert.equal(res.rows, 2);
    assert.deepEqual(res.counts, { gc: 1, app: 1 });
    assert.match(res.markdown, /`aaaaaaaa` \| idea \| f \(lib\/x\.js\)/);
    // Pipes inside a title are escaped so the table keeps its columns.
    assert.match(res.markdown, /g \\\| h/);
    fs.writeFileSync(b, '{not json');
    assert.throws(() => renderTriage([b]), SyntaxError);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
