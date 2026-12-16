import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  BASELINE_CONTROL_ID,
  BASELINE_TEMP_PREFIX,
  classifyReviewVerify,
  extractBaseCommit,
  resolveInheritedBaselineCommit,
  resolveVerifyTargetRootFromRecord,
  sweepBaselineTempDirs,
} from '../lib/review-verify-baseline.js';
import { createTempRepo, commitFile, git } from './helpers/temp-git-repo.js';

after(removeIsolatedDataDir);

const projectRoot = path.resolve(import.meta.dirname, '..');
const CATALOG = {
  [BASELINE_CONTROL_ID]: 'tests/todo-ref.test.js',
  notices: 'tests/notices.test.js',
  'model-stats': 'tests/model-stats.test.js',
};

/**
 * @param {{ present?: string[], failing?: Record<string, number|string>, tmpDir: string, cacheDir: string, extractError?: boolean }} opts
 * failing: id -> number of runs (of the first N) that fail, or 'always'
 */
function makeDeps(opts) {
  const calls = { extract: 0, spawn: [] };
  const counters = {};
  const present = opts.present || Object.keys(CATALOG);
  return {
    calls,
    deps: {
      tmpDir: opts.tmpDir,
      cacheDir: opts.cacheDir,
      async extract({ dest }) {
        calls.extract += 1;
        if (opts.extractError) throw new Error('bad object');
        for (const id of present) {
          fs.mkdirSync(path.join(dest, 'tests'), { recursive: true });
          fs.writeFileSync(path.join(dest, CATALOG[id]), '');
        }
      },
      async spawnFile({ filePath }) {
        const id = Object.keys(CATALOG).find((key) => filePath.endsWith(CATALOG[key]));
        calls.spawn.push(id);
        counters[id] = (counters[id] || 0) + 1;
        const spec = (opts.failing || {})[id];
        const fails = spec === 'always' || (typeof spec === 'number' && counters[id] <= spec)
          || spec === 'env';
        if (spec === 'env') return { ok: false, output: 'Error: ENOENT no such file', error: 'exit 1' };
        return fails ? { ok: false, output: 'boom', error: 'exit 1' } : { ok: true, output: 'ok' };
      },
    },
  };
}

function rawFailing(...ids) {
  return { ok: false, results: ids.map((id) => ({ id, ok: false, durationMs: 1, outputTail: 'x' })), error: 'x' };
}

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-baseline-test-'));
  const tmpDir = path.join(base, 'tmp');
  const cacheDir = path.join(base, 'cache');
  fs.mkdirSync(tmpDir);
  return { base, tmpDir, cacheDir };
}

test('baseline-only failure -> passed with preexistingFailures; temp dir removed', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, failing: { notices: 'always' } });
  const raw = rawFailing('notices');
  const frozen = JSON.stringify(raw);
  const out = await classifyReviewVerify({ raw, projectRoot, baseCommit: 'abc', deps });
  assert.equal(out.status, 'passed');
  assert.deepEqual(out.preexistingFailures, ['notices']);
  assert.deepEqual(out.newFailures, []);
  assert.equal(out.rawOk, false);
  assert.equal(out.baseline.source, 'base-commit');
  assert.equal(JSON.stringify(raw), frozen, 'raw result is not mutated');
  assert.deepEqual(fs.readdirSync(env.tmpDir), [], 'temp tree always removed');
});

test('a failure that passes at base is NEW -> failed; mixed with preexisting', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, failing: { notices: 'always' } });
  const out = await classifyReviewVerify({ raw: rawFailing('notices', 'model-stats'), projectRoot, baseCommit: 'abc', deps });
  assert.equal(out.status, 'failed');
  assert.deepEqual(out.newFailures, ['model-stats']);
  assert.deepEqual(out.preexistingFailures, ['notices']);
});

test('test file absent at base is NEW', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, present: [BASELINE_CONTROL_ID] });
  const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'abc', deps });
  assert.equal(out.status, 'failed');
  assert.deepEqual(out.newFailures, ['notices']);
});

test('a catalog file missing from the material and absent at base does not block', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, present: [BASELINE_CONTROL_ID] });
  // A host catalog newer than the leaf's branch names a test the branch never had.
  const raw = {
    ok: false,
    results: [
      { id: 'notices', ok: false, durationMs: 0, outputTail: 'Missing catalog file tests/notices.test.js' },
      { id: 'model-stats', ok: false, durationMs: 1, outputTail: 'assertion failed' },
    ],
    error: 'x',
  };
  const out = await classifyReviewVerify({ raw, projectRoot, baseCommit: 'abc', deps });
  assert.deepEqual(out.preexistingFailures, ['notices']);
  // A real failure of a test absent at base still counts as new.
  assert.deepEqual(out.newFailures, ['model-stats']);
  assert.equal(out.status, 'failed');
  const onlyMissing = await classifyReviewVerify({ raw: { ...raw, results: [raw.results[0]] }, projectRoot, baseCommit: 'abc', deps });
  assert.equal(onlyMissing.status, 'passed');
});

test('disagreeing runs are flaky and do not block', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, failing: { notices: 1 } });
  const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'abc', deps });
  assert.equal(out.status, 'passed');
  assert.deepEqual(out.flakyFailures, ['notices']);
});

test('unavailable baseline keeps the raw failure (control failing, ENOENT, extract error, no commit)', async () => {
  for (const scenario of [
    { failing: { [BASELINE_CONTROL_ID]: 'always', notices: 'always' }, reason: 'baseline_control_not_passing' },
    { failing: { notices: 'env' }, reason: 'baseline_environment_error' },
    { extractError: true, reason: /base_extract_failed/ },
  ]) {
    const env = setup();
    const { deps } = makeDeps({ ...env, ...scenario });
    const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'abc', deps });
    assert.equal(out.status, 'failed');
    assert.equal(out.baseline.source, 'unavailable');
    assert.match(out.baseline.reason, scenario.reason instanceof RegExp ? scenario.reason : new RegExp(scenario.reason));
    assert.deepEqual(out.newFailures, ['notices']);
    assert.deepEqual(fs.readdirSync(env.tmpDir), []);
  }
  const noCommit = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: '' });
  assert.equal(noCommit.status, 'failed');
  assert.equal(noCommit.baseline.reason, 'no_base_commit');
});

test('budget expiry -> unavailable', async () => {
  const env = setup();
  const { deps } = makeDeps({ ...env, failing: { notices: 'always' } });
  let tick = 0;
  deps.now = () => (tick += 100000);
  const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'abc', budgetMs: 1000, deps });
  assert.equal(out.baseline.source, 'unavailable');
  assert.equal(out.baseline.reason, 'baseline_budget_expired');
});

test('cache is reused per base commit; a new commit recomputes', async () => {
  const env = setup();
  const first = makeDeps({ ...env, failing: { notices: 'always' } });
  await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'c1', deps: first.deps });
  assert.equal(first.calls.extract, 1);
  const second = makeDeps({ ...env, failing: { notices: 'always' } });
  const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'c1', deps: second.deps });
  assert.equal(second.calls.extract, 0);
  assert.equal(second.calls.spawn.length, 0);
  assert.deepEqual(out.preexistingFailures, ['notices']);
  const third = makeDeps({ ...env, failing: { notices: 'always' } });
  await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'c2', deps: third.deps });
  assert.equal(third.calls.extract, 1);
});

test('an all-green raw run never touches the baseline', async () => {
  const { deps, calls } = makeDeps(setup());
  const out = await classifyReviewVerify({ raw: { ok: true, results: [] }, projectRoot, baseCommit: 'abc', deps });
  assert.equal(out.status, 'passed');
  assert.equal(out.baseline.source, 'not-needed');
  assert.equal(calls.extract, 0);
});

test('extractBaseCommit extracts the base into a temp dir and leaves the repo and stash alone', async () => {
  const repo = createTempRepo();
  const repoDir = repo.dir || repo;
  const base = commitFile(repoDir, 'old.txt', 'old\n');
  const baseSha = git(repoDir, ['rev-parse', 'HEAD']).trim();
  commitFile(repoDir, 'new.txt', 'new\n');
  fs.writeFileSync(path.join(repoDir, 'dirty.txt'), 'wip');
  const stashBefore = git(repoDir, ['stash', 'list']);
  const statusBefore = git(repoDir, ['status', '--porcelain']);
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), `${BASELINE_TEMP_PREFIX}t-`));
  await extractBaseCommit({ projectRoot: repoDir, baseCommit: baseSha, dest });
  assert.ok(fs.existsSync(path.join(dest, 'old.txt')));
  assert.ok(!fs.existsSync(path.join(dest, 'new.txt')));
  assert.equal(git(repoDir, ['stash', 'list']), stashBefore);
  assert.equal(git(repoDir, ['status', '--porcelain']), statusBefore);
  await assert.rejects(extractBaseCommit({ projectRoot: repoDir, baseCommit: 'deadbeef'.repeat(5), dest }));
  fs.rmSync(dest, { recursive: true, force: true });
  void base;
});

// A Watcher worktree may be owned by a different user than the one running the
// server (root serving /home/<user> checkouts). Without a scoped safe.directory
// Git refuses it as "dubious ownership" and the verify baseline is lost.
test('extractBaseCommit works on a checkout owned by another user', { skip: typeof process.getuid !== 'function' || process.getuid() !== 0 }, async () => {
  const repo = createTempRepo();
  const repoDir = repo.dir;
  const baseSha = repo.baseCommit;
  fs.chownSync(repoDir, 65534, 65534);
  for (const entry of fs.readdirSync(repoDir, { recursive: true })) {
    fs.lchownSync(path.join(repoDir, String(entry)), 65534, 65534);
  }
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), `${BASELINE_TEMP_PREFIX}own-`));
  try {
    await extractBaseCommit({ projectRoot: repoDir, baseCommit: baseSha, dest });
    assert.ok(fs.existsSync(path.join(dest, 'README.md')));
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('startup sweep removes only old prefixed dirs', () => {
  const env = setup();
  const old = path.join(env.tmpDir, `${BASELINE_TEMP_PREFIX}old`);
  const other = path.join(env.tmpDir, 'unrelated');
  fs.mkdirSync(old);
  fs.mkdirSync(other);
  sweepBaselineTempDirs({ tmpDir: env.tmpDir, now: Date.now() + 2 * 60 * 60 * 1000 });
  assert.ok(!fs.existsSync(old));
  assert.ok(fs.existsSync(other));
});

/**
 * Commit-aware fakes: each extracted tree records its commit, and `failingAt`
 * maps a commit to the ids that fail there.
 *
 * @param {{ tmpDir: string, cacheDir: string, failingAt: Record<string, string[]>, inherited: string | Error }} opts
 */
function inheritedDeps(opts) {
  return {
    tmpDir: opts.tmpDir,
    cacheDir: opts.cacheDir,
    async resolveInheritedCommit() {
      if (opts.inherited instanceof Error) throw opts.inherited;
      return opts.inherited;
    },
    async extract({ baseCommit, dest }) {
      fs.mkdirSync(path.join(dest, 'tests'), { recursive: true });
      for (const rel of Object.values(CATALOG)) fs.writeFileSync(path.join(dest, rel), baseCommit);
    },
    async spawnFile({ filePath }) {
      const id = Object.keys(CATALOG).find((key) => filePath.endsWith(CATALOG[key]));
      const commit = fs.readFileSync(filePath, 'utf8');
      return (opts.failingAt[commit] || []).includes(id) ? { ok: false, output: 'boom', error: 'exit 1' } : { ok: true, output: 'ok' };
    },
  };
}

// A target refresh moved HEAD past the leaf base and brought a failing test
// with it (front-size-ratchet on 2026-11-30): it passes at the old base but is
// not the leaf's regression.
test('a failure inherited with HEAD after the base is preexisting, not new', async () => {
  const env = setup();
  const deps = inheritedDeps({ ...env, failingAt: { head1: ['notices'] }, inherited: 'head1' });
  const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: 'base1', deps });
  assert.equal(out.status, 'passed');
  assert.deepEqual(out.newFailures, []);
  assert.deepEqual(out.preexistingFailures, ['notices']);
  assert.equal(out.baseline.source, 'base-commit');
  assert.equal(out.baseline.inheritedCommit, 'head1');
  assert.deepEqual(out.baseline.inheritedFailures, ['notices']);
  assert.deepEqual(fs.readdirSync(env.tmpDir), []);
});

test('a failure that passes at the base AND the inherited HEAD stays new', async () => {
  const env = setup();
  const deps = inheritedDeps({ ...env, failingAt: { head2: ['notices'] }, inherited: 'head2' });
  const out = await classifyReviewVerify({ raw: rawFailing('notices', 'model-stats'), projectRoot, baseCommit: 'base2', deps });
  assert.equal(out.status, 'failed');
  assert.deepEqual(out.newFailures, ['model-stats']);
  assert.deepEqual(out.preexistingFailures, ['notices']);
});

test('no inherited commit, a failing resolver or a failing control keeps the failure new', async () => {
  for (const [i, scenario] of [
    { inherited: '', reason: undefined },
    { inherited: new Error('git broke'), reason: 'inherited_resolve_failed' },
    { inherited: 'head3', failingAt: { head3: ['notices', BASELINE_CONTROL_ID] }, reason: 'baseline_control_not_passing' },
  ].entries()) {
    const env = setup();
    const deps = inheritedDeps({ ...env, failingAt: scenario.failingAt || {}, inherited: scenario.inherited });
    const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: `base3-${i}`, deps });
    assert.equal(out.status, 'failed');
    assert.deepEqual(out.newFailures, ['notices']);
    assert.equal(out.baseline.source, 'base-commit');
    assert.equal(out.baseline.inheritedReason, scenario.reason);
  }
});

/**
 * Main checkout on `main` (the target) plus a linked leaf worktree at the base.
 *
 * @returns {{ main: string, leaf: string, base: string, cleanup: () => void }}
 */
function createLeafWorktree() {
  const repo = createTempRepo();
  const leaf = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-baseline-leaf-'));
  fs.rmSync(leaf, { recursive: true, force: true });
  git(repo.dir, ['worktree', 'add', '-q', '-b', 'leaf', leaf, repo.baseCommit]);
  return {
    main: repo.dir,
    leaf,
    base: repo.baseCommit,
    cleanup: () => {
      fs.rmSync(leaf, { recursive: true, force: true });
      fs.rmSync(repo.dir, { recursive: true, force: true });
    },
  };
}

/** @param {string} dir @param {string} file @param {string} subject */
function commitWithSubject(dir, file, subject) {
  fs.writeFileSync(path.join(dir, file), `${subject}\n`);
  git(dir, ['add', file]);
  git(dir, ['commit', '-qm', subject]);
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

test('resolveInheritedBaselineCommit: only content reachable from the target', async () => {
  const wt = createLeafWorktree();
  const resolve = (/** @type {Record<string, any>} */ extra = {}) => resolveInheritedBaselineCommit({ projectRoot: wt.leaf, baseCommit: wt.base, todoId: 'leaf-1', targetRoot: wt.main, ...extra });
  try {
    assert.equal(await resolve(), '', 'HEAD == base');
    commitFile(wt.main, 'pre.txt');
    git(wt.leaf, ['merge', '-q', '--ff-only', 'main']);
    // R1A2-F3: no target checkout given, or the verified checkout itself: never guessed.
    assert.equal(await resolve({ targetRoot: '' }), '', 'no target');
    assert.equal(await resolve({ targetRoot: wt.leaf }), '', 'target == checkout');
    assert.equal(await resolve({ targetRoot: os.tmpdir() }), '', 'target outside the repo');
    git(wt.leaf, ['reset', '-q', '--hard', wt.base]);
    git(wt.main, ['reset', '-q', '--hard', wt.base]);
    assert.equal(await resolve({ baseCommit: 'f'.repeat(40) }), '', 'unknown base');

    // Fast-forward onto target content, leaf work uncommitted: HEAD itself.
    const target1 = commitFile(wt.main, 'target1.txt');
    git(wt.leaf, ['merge', '-q', '--ff-only', target1]);
    assert.equal(await resolve(), target1);

    // R1A1-F2: the target already carries ANOTHER todo's checkpoint and the leaf
    // fast-forwards onto it (no refresh merge): still inherited content.
    const sibling = commitWithSubject(wt.main, 'sibling.txt', 'Cretli leaf checkpoint for sibling-9');
    git(wt.leaf, ['merge', '-q', '--ff-only', sibling]);
    assert.equal(await resolve(), sibling);

    // R1A1-F1: an ordinary commit that exists only on the leaf branch is never
    // inherited, whatever its subject: the candidate stops at the target.
    const leafOnly = commitWithSubject(wt.leaf, 'regression.txt', 'tweak notices');
    assert.equal(await resolve(), sibling);
    assert.notEqual(await resolve(), leafOnly);

    // The leaf's own checkpoint plus a later target refresh merge: the
    // refreshed target commit, never the leaf's work.
    commitWithSubject(wt.leaf, 'leaf.txt', 'Cretli leaf checkpoint for leaf-1');
    const target2 = commitFile(wt.main, 'target2.txt');
    git(wt.leaf, ['merge', '-q', '--no-ff', '-m', `Cretli target refresh: merge ${target2.slice(0, 12)} into leaf`, target2]);
    assert.equal(await resolve(), target2);

    // Explicit target override.
    assert.equal(await resolve({ targetCommit: target1 }), target1);
    assert.equal(await resolve({ targetCommit: 'f'.repeat(40) }), '', 'unknown target');

    // The leaf's own work integrated into the target: refuse (fail closed).
    const own = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-baseline-own-'));
    fs.rmSync(own, { recursive: true, force: true });
    git(wt.main, ['worktree', 'add', '-q', '-b', 'leaf-own', own, wt.base]);
    commitWithSubject(wt.main, 'own.txt', 'Cretli leaf checkpoint for leaf-own');
    git(own, ['merge', '-q', '--ff-only', 'main']);
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: own, baseCommit: wt.base, todoId: 'leaf-own', targetRoot: wt.main }), '');
    assert.notEqual(await resolveInheritedBaselineCommit({ projectRoot: own, baseCommit: wt.base, todoId: 'other', targetRoot: wt.main }), '');
    fs.rmSync(own, { recursive: true, force: true });

    // The main checkout has no independent target: nothing.
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: wt.main, baseCommit: wt.base, targetRoot: wt.main }), '');

    // Target rewritten so it no longer descends from the base: nothing.
    git(wt.main, ['checkout', '-q', '--orphan', 'rewritten']);
    git(wt.main, ['commit', '-qm', 'unrelated']);
    assert.equal(await resolve(), '');
  } finally {
    wt.cleanup();
  }
});

// R1A1-F1 end to end: a regression committed only on the leaf branch passes at
// the base and at the inherited target content, so it stays NEW and blocks.
test('a regression in a leaf-only ordinary commit stays new (real resolver)', async () => {
  const wt = createLeafWorktree();
  const env = setup();
  try {
    const target1 = commitFile(wt.main, 'target1.txt');
    git(wt.leaf, ['merge', '-q', '--ff-only', target1]);
    const leafCommit = commitWithSubject(wt.leaf, 'regression.txt', 'tweak notices');
    const deps = {
      ...inheritedDeps({ ...env, failingAt: { [leafCommit]: ['notices'] }, inherited: '' }),
      resolveInheritedCommit: (/** @type {any} */ args) => resolveInheritedBaselineCommit({ ...args, projectRoot: wt.leaf, targetRoot: wt.main }),
    };
    const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: wt.base, todoId: 'leaf-1', deps });
    assert.equal(out.status, 'failed');
    assert.deepEqual(out.newFailures, ['notices']);
    assert.equal(out.baseline.inheritedCommit, target1);
    assert.deepEqual(out.baseline.inheritedFailures, []);

    // R1A1-F2 end to end: the target fast-forward brought a sibling checkpoint
    // whose content already fails: preexisting.
    const sibling = commitWithSubject(wt.main, 'sibling.txt', 'Cretli leaf checkpoint for sibling-9');
    const wt2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-baseline-ff-'));
    fs.rmSync(wt2, { recursive: true, force: true });
    git(wt.main, ['worktree', 'add', '-q', '-b', 'leaf-ff', wt2, wt.base]);
    git(wt2, ['merge', '-q', '--ff-only', sibling]);
    const env2 = setup();
    const deps2 = {
      ...inheritedDeps({ ...env2, failingAt: { [sibling]: ['notices'] }, inherited: '' }),
      resolveInheritedCommit: (/** @type {any} */ args) => resolveInheritedBaselineCommit({ ...args, projectRoot: wt2, targetRoot: wt.main }),
    };
    const out2 = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: wt.base, todoId: 'leaf-ff', deps: deps2 });
    assert.equal(out2.status, 'passed');
    assert.deepEqual(out2.preexistingFailures, ['notices']);
    assert.equal(out2.baseline.inheritedCommit, sibling);
    fs.rmSync(wt2, { recursive: true, force: true });
  } finally {
    wt.cleanup();
  }
});


/**
 * R1A2-F3: three checkouts with diverging HEADs. M = main checkout, W = the
 * workspace, itself a linked worktree (the leaf record's repoRoot, i.e. the
 * real refresh target), L = the leaf worktree branched from W.
 */
function createThreeCheckouts() {
  const repo = createTempRepo();
  const mk = (/** @type {string} */ prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    fs.rmSync(dir, { recursive: true, force: true });
    return dir;
  };
  const workspace = mk('cretli-baseline-ws-');
  const leaf = mk('cretli-baseline-l-');
  git(repo.dir, ['worktree', 'add', '-q', '-b', 'ws', workspace, repo.baseCommit]);
  git(workspace, ['worktree', 'add', '-q', '-b', 'ws-leaf', leaf, repo.baseCommit]);
  return {
    main: repo.dir,
    workspace,
    leaf,
    base: repo.baseCommit,
    cleanup: () => {
      for (const dir of [leaf, workspace, repo.dir]) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('linked-worktree workspace: the target is the record repoRoot, not the main worktree (M/W/L)', async () => {
  const t = createThreeCheckouts();
  const env = setup();
  const record = { mode: 'worktree', worktreePath: t.leaf, repoRoot: t.workspace, workspaceFolder: t.workspace };
  try {
    // M diverges from W: its own commit never reaches the leaf's target.
    commitFile(t.main, 'main-only.txt');

    // Case 1: W carries a sibling checkpoint and L fast-forwards onto it.
    const sibling = commitWithSubject(t.workspace, 'sibling.txt', 'Cretli leaf checkpoint for sibling-9');
    git(t.leaf, ['merge', '-q', '--ff-only', sibling]);
    const targetRoot = resolveVerifyTargetRootFromRecord(record, t.leaf);
    assert.equal(targetRoot, t.workspace);
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: t.leaf, baseCommit: t.base, todoId: 'leaf-1', targetRoot }), sibling);
    // The main worktree would have missed the sibling checkpoint entirely.
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: t.leaf, baseCommit: t.base, todoId: 'leaf-1', targetRoot: t.main }), '');
    const deps = {
      ...inheritedDeps({ ...env, failingAt: { [sibling]: ['notices'] }, inherited: '' }),
      resolveInheritedCommit: (/** @type {any} */ args) => resolveInheritedBaselineCommit({ ...args, projectRoot: t.leaf }),
    };
    const inheritedOut = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: t.base, todoId: 'leaf-1', targetRoot, deps });
    assert.equal(inheritedOut.status, 'passed');
    assert.deepEqual(inheritedOut.preexistingFailures, ['notices']);
    assert.equal(inheritedOut.baseline.inheritedCommit, sibling);

    // Case 2: an ordinary leaf-only commit with a regression. M merges the leaf
    // branch (so the main worktree contains it), W does not: against the real
    // target it stays NEW.
    const regression = commitWithSubject(t.leaf, 'regression.txt', 'tweak notices');
    git(t.main, ['merge', '-q', '--no-edit', 'ws-leaf']);
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: t.leaf, baseCommit: t.base, todoId: 'leaf-1', targetRoot: t.main }), regression, 'wrong target would hide it');
    assert.equal(await resolveInheritedBaselineCommit({ projectRoot: t.leaf, baseCommit: t.base, todoId: 'leaf-1', targetRoot }), sibling);
    const env2 = setup();
    const deps2 = {
      ...inheritedDeps({ ...env2, failingAt: { [regression]: ['notices'] }, inherited: '' }),
      resolveInheritedCommit: (/** @type {any} */ args) => resolveInheritedBaselineCommit({ ...args, projectRoot: t.leaf }),
    };
    const out = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: t.base, todoId: 'leaf-1', targetRoot, deps: deps2 });
    assert.equal(out.status, 'failed');
    assert.deepEqual(out.newFailures, ['notices']);
    assert.equal(out.baseline.inheritedCommit, sibling);
    // Without a provable target the same input fails closed: NEW, no inherited commit.
    const env3 = setup();
    const deps3 = { ...deps2, ...inheritedDeps({ ...env3, failingAt: { [regression]: ['notices'] }, inherited: '' }), resolveInheritedCommit: deps2.resolveInheritedCommit };
    const closed = await classifyReviewVerify({ raw: rawFailing('notices'), projectRoot, baseCommit: t.base, todoId: 'leaf-1', deps: deps3 });
    assert.equal(closed.status, 'failed');
    assert.equal(closed.baseline.inheritedCommit, undefined);
  } finally {
    t.cleanup();
  }
});

test('resolveVerifyTargetRootFromRecord: only a live standalone worktree record of this checkout', () => {
  const live = { mode: 'worktree', worktreePath: '/w/leaf', repoRoot: '/w/ws', workspaceFolder: '/w/project' };
  assert.equal(resolveVerifyTargetRootFromRecord(live, '/w/leaf'), '/w/ws');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, repoRoot: '' }, '/w/leaf'), '/w/project');
  assert.equal(resolveVerifyTargetRootFromRecord(null, '/w/leaf'), '');
  assert.equal(resolveVerifyTargetRootFromRecord(live, '/w/other'), '', 'verify ran elsewhere');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, cleanedAt: 'x' }, '/w/leaf'), '');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, releasedAt: 'x' }, '/w/leaf'), '');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, mode: 'project' }, '/w/leaf'), '');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, treeTodoId: 'tree' }, '/w/leaf'), '', 'tree leaf: target is the tree branch');
  assert.equal(resolveVerifyTargetRootFromRecord({ ...live, baseKind: 'snapshot' }, '/w/leaf'), '');
});
