/**
 * Background jobs never hold the event loop for long: delegation retention, the
 * worktree janitor (report + cleanup) and the automatic backup run on
 * large-scale test data while `monitorEventLoopDelay` records the longest
 * single block. Each job must stay under LOOP_BLOCK_LIMIT_MS in one piece.
 */
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import './fixtures/fake-transport.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setDelegationStoreBackend } from '../lib/persist/delegation-store-backend.js';
import { createDelegationRecord, getDelegationById, updateDelegationRecord } from '../lib/persist/delegations-persist.js';
import { applyDelegationRetention } from '../lib/delegation-retention.js';
import { prepareWorkspaceWatcherExecution } from '../lib/workspace-watcher-worktree.js';
import { updateWorktreeState } from '../lib/worktree-manager.js';
import { getWorktreeRecord } from '../lib/persist/worktree-registry-persist.js';
import { buildWorktreeReport, cleanupWorktrees, removeIgnoredNodeModules } from '../lib/worktree-deps.js';
import { sweepUploads, sweepUploadsInSlices } from '../lib/uploads-retention.js';
import { createAutoBackup } from '../lib/backup/auto-backup.js';
import { createTempRepo, git, tempDir, worktreeConfig } from './helpers/temp-git-repo.js';
import { budgetMs } from './helpers/time-budget.js';

test.after(() => removeIsolatedDataDir());

/** Acceptance bound for one uninterrupted piece of background work: 50 ms on a developer machine. */
const LOOP_BLOCK_LIMIT_MS = budgetMs(50);

/**
 * Run `fn` while recording the longest event-loop block: the larger of the
 * `monitorEventLoopDelay` maximum and the longest gap between 1 ms interval
 * ticks (the histogram misses a block that starts before its first sample).
 *
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<{ result: T, maxBlockMs: number }>}
 */
async function measureLoop(fn) {
  // Let deferred setup work (persist notifications, timers) drain so it is not attributed to the job:
  // wait until ten consecutive 5 ms sleeps come back on time.
  for (let calm = 0, round = 0; calm < 10 && round < 400; round += 1) {
    const at = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 5));
    calm = performance.now() - at < 15 ? calm + 1 : 0;
  }
  const histogram = monitorEventLoopDelay({ resolution: 1 });
  let last = performance.now();
  let maxGap = 0;
  const probe = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 1);
  histogram.enable();
  try {
    const result = await fn();
    maxGap = Math.max(maxGap, performance.now() - last);
    return { result, maxBlockMs: Math.max(histogram.max / 1e6, maxGap) };
  } finally {
    clearInterval(probe);
    histogram.disable();
  }
}

/**
 * Wall-clock loop gaps also include time the OS did not schedule this process (a parallel test run on a
 * busy machine). A structural block (synchronous work in one piece) exceeds the bound on every attempt, so
 * the scenario is repeated on fresh data up to MAX_ATTEMPTS times and passes when one attempt stays under it.
 */
const MAX_ATTEMPTS = 3;

/**
 * @param {(attempt: number) => Promise<Record<string, number>>} runAttempt returns the max block per phase;
 *   correctness assertions run inside every attempt
 */
async function assertLoopBudget(runAttempt) {
  /** @type {Record<string, number>[]} */
  const seen = [];
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const blocks = await runAttempt(attempt);
    seen.push(blocks);
    if (Object.values(blocks).every((ms) => ms < LOOP_BLOCK_LIMIT_MS)) return;
  }
  assert.fail(`loop blocked >= ${LOOP_BLOCK_LIMIT_MS} ms on every attempt: ${JSON.stringify(seen.map((b) => Object.fromEntries(
    Object.entries(b).map(([k, v]) => [k, Math.round(v)]))))}`);
}

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-06-01T00:00:00.000Z');
const REPORT = `${'finding line with some detail\n'.repeat(150)}VERDICT: PASS`;

test('delegation retention over 2000 finished jobs never blocks the loop > 50 ms', async () => {
  setDelegationStoreBackend('sqlite');
  try {
    const rows = 2000;
    await assertLoopBudget(async (attempt) => {
      for (let i = 0; i < rows; i += 1) {
        const id = `ret-${attempt}-${i}`;
        createDelegationRecord({ id, parentChatId: `p-${id}`, childChatId: `c-${id}`, harness: 'claude', model: 'm', task: 't' });
        updateDelegationRecord(id, {
          status: 'completed',
          finishedAt: new Date(NOW - 10 * DAY).toISOString(),
          report: REPORT,
          sourceText: 'task text '.repeat(50),
        });
      }
      const { result, maxBlockMs } = await measureLoop(() => applyDelegationRetention({ now: NOW, isLeafOpen: () => false }));
      assert.equal(result.archived, rows);
      assert.ok(getDelegationById(`ret-${attempt}-0`).archivedAt, 'rows are archived');
      return { retention: maxBlockMs };
    });
  } finally {
    setDelegationStoreBackend('json');
  }
});

test('worktree report and janitor cleanup over large node_modules trees never block the loop > 50 ms', async (t) => {
  await assertLoopBudget(async () => {
    const dataDir = tempDir('cretli-loop-wt-data-');
    const baseDir = tempDir('cretli-loop-wt-base-');
    const repo = createTempRepo().dir;
    t.after(() => { for (const d of [dataDir, baseDir, repo]) fs.rmSync(d, { recursive: true, force: true }); });
    fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ name: 'x', lockfileVersion: 3 }));
    fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
    git(repo, ['add', 'package-lock.json', '.gitignore']);
    git(repo, ['commit', '-qm', 'lock']);
    // A different lock per worktree defeats the shared store, so every tree owns a real node_modules.
    let lockSeq = 0;
    const deps = {
      execFileFn: (_cmd, _args, _opts, cb) => cb(null, '', ''),
      runPrepareCommand: async ({ cwd }) => {
        for (let p = 0; p < 60; p += 1) {
          const dir = path.join(cwd, 'node_modules', `pkg${p}`, 'lib');
          fs.mkdirSync(dir, { recursive: true });
          for (let f = 0; f < 100; f += 1) fs.writeFileSync(path.join(dir, `f${f}.js`), 'module.exports = 1;\n');
        }
      },
    };
    const ids = ['bbbbbbb1-0000-4000-8000-000000000001', 'bbbbbbb2-0000-4000-8000-000000000002', 'bbbbbbb3-0000-4000-8000-000000000003'];
    const opts = { dataDir };
    for (const id of ids) {
      lockSeq += 1;
      fs.writeFileSync(path.join(repo, 'package-lock.json'), JSON.stringify({ name: 'x', lockfileVersion: 3, seq: lockSeq }));
      git(repo, ['commit', '-qam', `lock ${lockSeq}`]);
      await prepareWorkspaceWatcherExecution({
        todoId: id,
        workspaceFolder: repo,
        todo: { executionMode: 'worktree' },
        policy: { executionMode: 'worktree', worktree: { ...worktreeConfig(baseDir), prepareCommand: ['npm', 'ci'], minFreeGb: 0, sharedDeps: false } },
        dataDir,
        deps,
      });
      updateWorktreeState({ todoId: id, registryOptions: opts, executionState: 'execution_closed', integrationState: 'integrated' });
    }

    const report = await measureLoop(() => buildWorktreeReport({ dataDir, workspaceFolder: repo }));
    assert.equal(report.result.rows.length, ids.length);
    assert.ok(report.result.rows.every((row) => row.sizeBytes > 6000 * 512), 'sizes include node_modules');

    const cleanup = await measureLoop(() => cleanupWorktrees({ dataDir, workspaceFolder: repo, apply: true, hasActiveAgent: () => false }));
    assert.equal(cleanup.result.removed.length, ids.length, JSON.stringify(cleanup.result.failed));
    for (const id of ids) assert.equal(fs.existsSync(getWorktreeRecord(id, opts).worktreePath), false);
    return { report: report.maxBlockMs, cleanup: cleanup.maxBlockMs };
  });
});

test('automatic backup of many state files with expired backups to prune never blocks the loop > 50 ms', async () => {
  const dataDir = ISOLATED_DATA_DIR;
  const root = path.join(dataDir, 'backups', 'auto');
  await assertLoopBudget(async () => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(path.join(dataDir, 'todos'), { recursive: true });
    const items = Array.from({ length: 2000 }, (_, i) => ({ id: `t${i}`, title: `todo ${i}`, body: 'b'.repeat(200) }));
    for (let i = 0; i < 300; i += 1) fs.writeFileSync(path.join(dataDir, 'todos', `w${i}.json`), JSON.stringify({ items: items.slice(0, 50) }));
    // A large JSON store: copied and hashed, never parsed on the main thread.
    fs.writeFileSync(path.join(dataDir, 'chats.json'), JSON.stringify({ chats: items.concat(items, items, items) }));
    for (let b = 0; b < 30; b += 1) {
      const dir = path.join(root, new Date(NOW - (60 + b) * DAY).toISOString().replace(/[:.]/g, '-'));
      fs.mkdirSync(path.join(dir, 'todos'), { recursive: true });
      for (let f = 0; f < 200; f += 1) fs.writeFileSync(path.join(dir, 'todos', `w${f}.json`), '{}');
      const old = new Date(NOW - (60 + b) * DAY);
      fs.utimesSync(dir, old, old);
    }
    const { result, maxBlockMs } = await measureLoop(() => createAutoBackup({ dataDir, includeSqlite: false }));
    assert.ok(result.manifest.entries.length >= 301);
    assert.equal(fs.readdirSync(root).filter((name) => !name.startsWith('.')).length, 1, 'expired backups pruned');
    return { backup: maxBlockMs };
  });
});

for (const backend of ['sqlite', 'json']) {
  test(`retention (${backend}) skips rows changed between planning and write and counts only applied patches`, async () => {
    setDelegationStoreBackend(backend);
    try {
      const p = `guard-${backend}`;
      const ids = { touched: `${p}-touched`, verify: `${p}-verify`, resumed: `${p}-resumed`, clean: `${p}-clean` };
      for (const id of Object.values(ids)) {
        createDelegationRecord({ id, parentChatId: `p-${id}`, childChatId: `c-${id}`, harness: 'claude', model: 'm', task: 't' });
        updateDelegationRecord(id, {
          status: 'completed',
          finishedAt: new Date(NOW - 10 * DAY).toISOString(),
          report: REPORT,
          verifyResult: { status: 'passed', outputTail: 'old tail', recordedAt: new Date(NOW - 10 * DAY).toISOString() },
        });
      }
      const fresh = { status: 'failed', outputTail: 'fresh tail', recordedAt: new Date(NOW).toISOString() };
      const changed = new Set();
      const result = await applyDelegationRetention({
        now: NOW,
        // Runs during planning, after the rows were read: concurrent writers change three of them.
        isLeafOpen: (row) => {
          if (!changed.has(row.id)) {
            changed.add(row.id);
            if (row.id === ids.touched) updateDelegationRecord(ids.touched, { lastTransitionAt: new Date(NOW).toISOString() });
            // A verify result recorded without any status change.
            if (row.id === ids.verify) updateDelegationRecord(ids.verify, { verifyResult: fresh });
            // The job is resumed.
            if (row.id === ids.resumed) updateDelegationRecord(ids.resumed, { status: 'running', finishedAt: '' });
          }
          return false;
        },
      });
      assert.equal(getDelegationById(ids.touched).archivedAt || '', '', 'changed row is left for the next pass');
      const verify = getDelegationById(ids.verify);
      assert.equal(verify.archivedAt || '', '');
      assert.equal(verify.verifyResult.outputTail, 'fresh tail', 'a fresh verify result is never overwritten');
      assert.equal(verify.verifyResult.status, 'failed');
      const resumed = getDelegationById(ids.resumed);
      assert.equal(resumed.archivedAt || '', '', 'a resumed job is not archived');
      assert.equal(resumed.status, 'running');
      assert.equal(String(resumed.report).length, REPORT.length, 'report of the resumed job is intact');
      const clean = getDelegationById(ids.clean);
      assert.ok(clean.archivedAt, 'unchanged row is archived');
      assert.equal(clean.verifyResult.outputTail, '', 'unchanged archived row is compacted');
      // Only the applied patch is counted (the plan had four archives).
      assert.equal(result.archived, 1);
      assert.equal(result.trimmed, 0);
    } finally {
      setDelegationStoreBackend('json');
    }
  });
}

test('removeIgnoredNodeModules drops only an ignored real node_modules directory', async (t) => {
  const repo = createTempRepo().dir;
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), '1');
  assert.equal(await removeIgnoredNodeModules(repo), false, 'not ignored: kept');
  assert.equal(fs.existsSync(path.join(repo, 'node_modules')), true);
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n');
  assert.equal(await removeIgnoredNodeModules(repo), true);
  assert.equal(fs.existsSync(path.join(repo, 'node_modules')), false);
  // A file force-added under the ignored directory is tracked: the directory must survive whole.
  fs.mkdirSync(path.join(repo, 'node_modules', 'patched'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'patched', 'fix.js'), 'tracked');
  fs.writeFileSync(path.join(repo, 'node_modules', 'patched', 'other.js'), 'dep');
  git(repo, ['add', '-f', 'node_modules/patched/fix.js']);
  git(repo, ['commit', '-qm', 'force-added']);
  assert.equal(await removeIgnoredNodeModules(repo), false, 'tracked file inside: kept');
  assert.equal(fs.readFileSync(path.join(repo, 'node_modules', 'patched', 'fix.js'), 'utf8'), 'tracked');
  assert.equal(fs.existsSync(path.join(repo, 'node_modules', 'patched', 'other.js')), true);
  git(repo, ['rm', '-rq', '--cached', 'node_modules']);
  git(repo, ['commit', '-qm', 'untrack']);
  assert.equal(await removeIgnoredNodeModules(repo, { beforeDelete: () => false }), false, 'veto keeps it');
  assert.equal(fs.existsSync(path.join(repo, 'node_modules')), true);
  const [first, second] = await Promise.all([removeIgnoredNodeModules(repo), removeIgnoredNodeModules(repo)]);
  assert.deepEqual([first, second], [true, false], 'a concurrent call for the same tree does nothing');
  assert.equal(fs.existsSync(path.join(repo, 'node_modules')), false);
  const target = tempDir('cretli-loop-nm-target-');
  t.after(() => fs.rmSync(target, { recursive: true, force: true }));
  fs.symlinkSync(target, path.join(repo, 'node_modules'));
  assert.equal(await removeIgnoredNodeModules(repo), false, 'symlink left to git');
  assert.equal(fs.existsSync(target), true);
});

test('sliced uploads sweep matches the synchronous sweep', async (t) => {
  const dir = tempDir('cretli-loop-uploads-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new Date(NOW - 40 * DAY);
  for (let i = 0; i < 50; i += 1) {
    const file = path.join(dir, `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000.jpg`);
    fs.writeFileSync(file, 'x');
    if (i % 2 === 0) fs.utimesSync(file, old, old);
  }
  fs.writeFileSync(path.join(dir, 'keep-me.txt'), 'user file');
  const result = await sweepUploadsInSlices({ uploadsDir: dir, days: 30, now: NOW });
  assert.deepEqual(result, { deleted: 25, freedBytes: 25, scanned: 50 });
  assert.deepEqual(sweepUploads({ uploadsDir: dir, days: 30, now: NOW }), { deleted: 0, freedBytes: 0, scanned: 25 });
  assert.equal(fs.existsSync(path.join(dir, 'keep-me.txt')), true);
});
