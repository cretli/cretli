#!/usr/bin/env node
/**
 * Run every tests/*.test.js in an isolated Node process.
 * Files that import node:test use --test; standalone assert scripts run as-is.
 * Each file gets a wall-clock budget (CRETLI_TEST_FILE_TIMEOUT_MS, default 5 min): a hung file is killed
 * (SIGTERM, then SIGKILL after a short grace), counted as failed, and the suite continues.
 * `--core-only` runs only tests/*.test.js; `--plugins-only` runs only harnesses/<id>/tests/*.test.js
 * (CI jobs `core` and `optional`). Without either flag both sets run.
 * `--jobs N` (or CRETLI_TEST_JOBS=N) runs N files at once, each with its own temp CRETLI_DATA_DIR and
 * fully buffered output; N=1 keeps the original sequential path. Without either, the runner uses
 * defaultJobs(): half of the available cores, capped, because a fully sequential run of ~1600 files
 * takes over 20 minutes while the suite is built for per-file isolation.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { assertNodeVersion } from './node-version-check.mjs';

/**
 * Tests that create Git repositories must not inherit the contributor's global Git config: a global
 * `core.autocrlf=true` (common on WSL/Windows) turns checked-out files into CRLF and breaks byte
 * comparisons, and `safe.directory` / identity settings change results between machines. Every test
 * process gets this neutral global config instead, and the system config is skipped.
 */
const testGitConfigDir = mkdtempSync(path.join(os.tmpdir(), 'cretli-test-gitconfig-'));
const testGitConfigPath = path.join(testGitConfigDir, 'gitconfig');
writeFileSync(testGitConfigPath, [
  '[user]',
  '\tname = Cretli Test',
  '\temail = cretli-test@example.com',
  '[core]',
  '\tautocrlf = false',
  '[init]',
  '\tdefaultBranch = main',
  '',
].join('\n'));
process.on('exit', () => rmSync(testGitConfigDir, { recursive: true, force: true }));

/**
 * Temp root of this run. Every test file gets its own TMPDIR inside it, so whatever a
 * test forgets to remove goes away with the file, also when the run is interrupted.
 * The name stays short because unix socket paths are limited to about 108 bytes.
 */
const runTmpDir = mkdtempSync(path.join(os.tmpdir(), 'cretli-t-'));
/** @type {Set<import('node:child_process').ChildProcess>} */
const liveChildren = new Set();
/** Set by a signal: the run then only stops its children and exits with the signal's code. */
let interrupted = false;
/** Each test file leads its own process group, so whatever it started can be stopped with it. */
const ownGroups = process.platform !== 'win32';

/**
 * @param {import('node:child_process').ChildProcess} child
 * @param {NodeJS.Signals | 0} signal
 * @returns {boolean} false when nothing is left to signal
 */
function signalTree(child, signal) {
  if (!child.pid) return false;
  try { return ownGroups ? process.kill(-child.pid, signal) : child.kill(signal); } catch { return false; }
}

/** Stops what is left of finished or aborted files before their temp directory is removed. */
async function stopTrees(children) {
  for (const child of children) signalTree(child, 'SIGKILL');
  const deadline = Date.now() + 2000;
  while (ownGroups && Date.now() < deadline && children.some((child) => signalTree(child, 0))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
process.on('exit', () => {
  for (const child of liveChildren) signalTree(child, 'SIGKILL');
  rmSync(runTmpDir, { recursive: true, force: true, maxRetries: 3 });
});
for (const [signal, code] of /** @type {Array<[NodeJS.Signals, number]>} */ ([['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]])) {
  process.once(signal, () => {
    if (interrupted) return;
    interrupted = true;
    void stopTrees([...liveChildren]).finally(() => process.exit(code));
  });
}

/** @param {import('node:child_process').ChildProcess} child */
function trackChild(child) {
  liveChildren.add(child);
  child.once('close', () => liveChildren.delete(child));
  return child;
}

/**
 * Child env for a test file. The worktree free-disk floor (20 GB by default)
 * is a production guard; hosted CI runners have less free space than that, so
 * tests run with it off unless the caller sets CRETLI_WORKTREE_MIN_FREE_GB.
 * Git always reads the neutral test config above (see testGitConfigPath).
 *
 * @param {string} name
 * @param {Record<string, string>} extra
 * @param {string} tmpDir
 * @returns {NodeJS.ProcessEnv}
 */
function testEnv(name, extra, tmpDir) {
  return {
    CRETLI_WORKTREE_MIN_FREE_GB: '0',
    ...process.env,
    GIT_CONFIG_GLOBAL: testGitConfigPath,
    GIT_CONFIG_NOSYSTEM: '1',
    TMPDIR: tmpDir,
    TMP: tmpDir,
    TEMP: tmpDir,
    // Only the synthetic 50k-chat benchmark uses the optional memory-backed
    // scratch volume. Functional storage and recovery tests stay on disk.
    ...(name === 'perf-budget-chats-baseline.test.js' && process.env.CRETLI_PERF_TMPDIR
      ? { TMPDIR: process.env.CRETLI_PERF_TMPDIR } : {}),
    ...extra,
  };
}

/**
 * Test files that must not overlap with any other file: they share state outside their own
 * CRETLI_DATA_DIR (the repo tree, fixed ports) or measure timing. With --jobs > 1 they run
 * one at a time after the parallel pool drains.
 */
const SERIAL_ONLY_TEST_FILES = new Set([
  // Both write and delete the same marker files under the real <repo>/data and the repo root.
  'review-verify.test.js',
  'delegation-review-tools.test.js',
  // Bind real OpenCode servers from a fixed OPENCODE_PORT_BASE (26000 / 28000) and sweep listeners.
  'opencode-shutdown.test.js',
  'opencode-instance-limit.test.js',
  // sidebar-chat-row / sidebar-transient-patch now pick a free port per run (kept serial as a belt-and-braces guard)...
  'sidebar-chat-row.test.js',
  'sidebar-transient-patch.test.js',
  // ...and SIDEBAR_WORKSPACE_DOM_PORT (default 3398 here, 3399 in the *-lit tests).
  'sidebar-archive-virtual-dom.test.js',
  'sidebar-lit-lifecycle.test.js',
  // Fixed SIDEBAR_SUBCHAT_GROUP_DOM port.
  'sidebar-subchat-group-dom.test.js',
  'sidebar-workspace-lit.test.js',
  // Wall-clock benchmark: contention from parallel files would skew its timings.
  'storage-chat-history-bench.test.js',
  'todo-rows-repository.test.js',
  // Performance budgets: wall-clock thresholds against docs/perf-budgets-baseline.json.
  'perf-budget-chats-baseline.test.js',
  'perf-budget-presence.test.js',
  // Wall-clock assertions that pass alone but fail under a busy parallel pool.
  'delegation-stats-performance.test.js',
  'usage-top.test.js',
  'harness-diagnostics-perf.test.js',
]);

/** Upper bound for the default pool: leaves headroom for the dev server and agents on the same machine. */
const MAX_DEFAULT_JOBS = 12;

/**
 * Default parallelism when neither --jobs nor CRETLI_TEST_JOBS is given.
 * @returns {number}
 */
function defaultJobs() {
  const cores = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(1, Math.min(MAX_DEFAULT_JOBS, Math.floor(cores / 2)));
}

/**
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} env
 * @returns {{ jobs: number, fileArgs: string[], selection: 'all' | 'core' | 'plugins' }}
 */
function parseRunnerArgs(argv, env) {
  let rawJobs = env.CRETLI_TEST_JOBS === undefined || env.CRETLI_TEST_JOBS === '' ? undefined : env.CRETLI_TEST_JOBS;
  const fileArgs = [];
  /** @type {'all' | 'core' | 'plugins'} */
  let selection = 'all';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--jobs') {
      if (i + 1 >= argv.length) fail('--jobs requires a value (a positive integer)');
      rawJobs = argv[++i];
    } else if (arg === '--core-only' || arg === '--plugins-only') {
      const next = arg === '--core-only' ? 'core' : 'plugins';
      if (selection !== 'all' && selection !== next) fail('--core-only and --plugins-only cannot be combined');
      selection = next;
    } else if (arg.startsWith('--jobs=')) {
      rawJobs = arg.slice('--jobs='.length);
    } else {
      fileArgs.push(arg);
    }
  }
  if (rawJobs === undefined) return { jobs: defaultJobs(), fileArgs, selection };
  if (!/^[1-9][0-9]*$/.test(String(rawJobs).trim())) {
    fail(`--jobs must be a positive integer (got ${JSON.stringify(rawJobs)})`);
  }
  return { jobs: Number(String(rawJobs).trim()), fileArgs, selection };
}

/**
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
  console.error(message);
  process.exit(1);
}

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
assertNodeVersion(path.join(projectRoot, 'package.json'));
// CRETLI_TEST_DIR lets tests/run-unit-tests-runner.test.js point the runner at tiny fixture files.
const testsDir = process.env.CRETLI_TEST_DIR ? path.resolve(process.env.CRETLI_TEST_DIR) : path.join(projectRoot, 'tests');
const { jobs, fileArgs, selection } = parseRunnerArgs(process.argv.slice(2), process.env);
// Persistence tests write real chats/settings/history. Point them at a scratch
// directory so running the suite never touches a contributor's own data/.
const dataDir = jobs > 1 ? null : await mkdtemp(path.join(runTmpDir, 'cretli-test-data-'));
// Optional file arguments (`tests/x.test.js` or `x.test.js`) narrow the run;
// scripts/run-affected-tests.mjs passes the tests touched by a change.
const requested = new Set(fileArgs.map((arg) => path.basename(arg)));
const allFiles = selection === 'plugins' ? [] : (await readdir(testsDir))
  .filter((name) => name.endsWith('.test.js'))
  .sort();
// Repo harness plugins keep their tests next to the plugin (harnesses/<id>/tests/*.test.js).
// They are addressed relative to testsDir so the rest of the runner treats them like any other file.
// CRETLI_TEST_PLUGINS_DIR points the plugin scan at fixtures (tests/run-unit-tests-runner.test.js).
const pluginsDir = process.env.CRETLI_TEST_PLUGINS_DIR ? path.resolve(process.env.CRETLI_TEST_PLUGINS_DIR) : path.join(projectRoot, 'harnesses');
if (selection !== 'core' && (!process.env.CRETLI_TEST_DIR || process.env.CRETLI_TEST_PLUGINS_DIR)) {
  for (const entry of await readdir(pluginsDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const pluginTests = await readdir(path.join(pluginsDir, entry.name, 'tests')).catch(() => []);
    for (const name of pluginTests.filter((file) => file.endsWith('.test.js')).sort()) {
      allFiles.push(path.relative(testsDir, path.join(pluginsDir, entry.name, 'tests', name)));
    }
  }
}
const unknown = [...requested].filter((name) => !allFiles.some((file) => path.basename(file) === name));
if (unknown.length > 0) {
  console.error(`Unknown test file(s): ${unknown.join(', ')}`);
  process.exit(1);
}
const files = requested.size > 0 ? allFiles.filter((name) => requested.has(path.basename(name))) : allFiles;

const DEFAULT_FILE_TIMEOUT_MS = 5 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const rawTimeout = process.env.CRETLI_TEST_FILE_TIMEOUT_MS;
const fileTimeoutMs = rawTimeout === undefined || rawTimeout === '' ? DEFAULT_FILE_TIMEOUT_MS : Number(rawTimeout);
if (!Number.isFinite(fileTimeoutMs) || fileTimeoutMs <= 0) {
  console.error(`CRETLI_TEST_FILE_TIMEOUT_MS must be a positive number of milliseconds (got ${JSON.stringify(rawTimeout)})`);
  process.exit(1);
}

if (files.length === 0) {
  console.error('No tests/*.test.js files found');
  process.exit(1);
}

/**
 * Runs one test file with buffered output and its own data dir; resolves with the full report.
 * @param {string} name
 * @returns {Promise<{ name: string, output: string, failure: string }>}
 */
async function runFileBuffered(name) {
  const filePath = path.join(testsDir, name);
  const usesNodeTest = /from ['"]node:test['"]/.test(readFileSync(filePath, 'utf8'));
  const args = usesNodeTest ? ['--test', filePath] : [filePath];
  const fileDataDir = await mkdtemp(path.join(runTmpDir, 'cretli-test-data-'));
  const fileTmpDir = await mkdtemp(path.join(runTmpDir, 'f-'));
  const chunks = [];
  let timedOut = false;
  try {
    const exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: projectRoot,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: ownGroups,
        env: testEnv(name, { CRETLI_DATA_DIR: fileDataDir }, fileTmpDir),
      });
      trackChild(child);
      child.stdout.on('data', (chunk) => chunks.push(chunk));
      child.stderr.on('data', (chunk) => chunks.push(chunk));
      let killTimer = null;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        signalTree(child, 'SIGTERM');
        killTimer = setTimeout(() => signalTree(child, 'SIGKILL'), KILL_GRACE_MS);
      }, fileTimeoutMs);
      child.on('error', () => resolve(1));
      child.on('close', (code) => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (interrupted) return;
        void stopTrees([child]).then(() => { if (!interrupted) resolve(code ?? 1); });
      });
    });
    let failure = '';
    if (timedOut) failure = `FAILED ${name} (timeout after ${Math.round(fileTimeoutMs / 1000)}s)`;
    else if (exitCode !== 0) failure = `FAILED ${name} (exit ${exitCode})`;
    return { name, output: Buffer.concat(chunks).toString('utf8'), failure };
  } finally {
    await Promise.all([fileDataDir, fileTmpDir].map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 })));
  }
}

/**
 * Prints a finished file's whole report in one write so parallel files never interleave.
 * @param {{ name: string, output: string, failure: string }} result
 * @returns {boolean} true when the file failed
 */
function printResult(result) {
  process.stdout.write(`\n==> ${result.name}\n${result.output}`);
  if (result.failure) console.error(result.failure);
  return Boolean(result.failure);
}

/**
 * @param {string[]} names
 * @param {number} limit
 * @returns {Promise<number>} number of failed files
 */
async function runPool(names, limit) {
  let failedCount = 0;
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      if (printResult(await runFileBuffered(name))) failedCount += 1;
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, names.length) }, worker));
  return failedCount;
}

let failed = 0;
if (jobs > 1) {
  const parallelNames = files.filter((name) => !SERIAL_ONLY_TEST_FILES.has(name));
  const serialNames = files.filter((name) => SERIAL_ONLY_TEST_FILES.has(name));
  failed += await runPool(parallelNames, jobs);
  failed += await runPool(serialNames, 1);
} else {
  for (const name of files) {
    const filePath = path.join(testsDir, name);
    const source = readFileSync(filePath, 'utf8');
    const usesNodeTest = /from ['"]node:test['"]/.test(source);
    const args = usesNodeTest ? ['--test', filePath] : [filePath];
    process.stdout.write(`\n==> ${name}\n`);
    let timedOut = false;
    const fileTmpDir = await mkdtemp(path.join(runTmpDir, 'f-'));
    const exitCode = await new Promise((resolve) => {
      const child = spawn(process.execPath, args, {
        cwd: projectRoot,
        stdio: 'inherit',
        detached: ownGroups,
        env: testEnv(name, { CRETLI_DATA_DIR: dataDir }, fileTmpDir),
      });
      trackChild(child);
      let killTimer = null;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        signalTree(child, 'SIGTERM');
        killTimer = setTimeout(() => signalTree(child, 'SIGKILL'), KILL_GRACE_MS);
      }, fileTimeoutMs);
      child.on('close', (code) => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        if (interrupted) return;
        void stopTrees([child]).then(() => { if (!interrupted) resolve(code ?? 1); });
      });
    });
    await rm(fileTmpDir, { recursive: true, force: true, maxRetries: 3 });
    if (timedOut) {
      failed += 1;
      console.error(`FAILED ${name} (timeout after ${Math.round(fileTimeoutMs / 1000)}s)`);
    } else if (exitCode !== 0) {
      failed += 1;
      console.error(`FAILED ${name} (exit ${exitCode})`);
    }
  }
}

if (dataDir) await rm(dataDir, { recursive: true, force: true });

if (failed > 0) {
  console.error(`\n${failed}/${files.length} test file(s) failed`);
  process.exit(1);
}
console.log(`\n${files.length} test file(s) passed`);
