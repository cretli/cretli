/**
 * Cheap worktrees: shared dependency store, disk-space guard, cleanup of
 * finished worktrees and a size/integration report.
 *
 * Shared store: `node_modules` is cached per sha256 of `package-lock.json`
 * under `<worktree root>/.shared-deps/<hash>/node_modules`. The first worktree
 * with a given lock runs the declared prepare command and publishes its
 * `node_modules` into the store; every later worktree with the same lock gets
 * a reflink (copy-on-write) or hardlink clone and skips the prepare command.
 * A hardlink clone costs directory entries and symlinks only (tens of MB), not
 * the full tree.
 *
 * Nothing here runs git directly except through `runGit`/`gitWorktreeRemove`.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { readWorktreeRecord, readWorktreeRegistry, readWorktreeRegistryShared, withWorktreeRegistryLock, writeWorktreeRegistry } from './persist/worktree-registry-persist.js';
import { getTodo, listTodos } from './persist/todos-store.js';
import { assertWorktreeRemovalAllowed, removeWorktree } from './worktree-manager.js';
import { summarizeTodoIntegration } from './todo-integration-read.js';
import { collectWorktreeExecutionDiffAsync, listWorktreeStatusEntriesAsync, runGitAsync } from './worktree/git-worktree.ts';
import { createSliceBudget, removeTreeOffThread } from './periodic-job-runner.js';
import { WORKTREE_ERROR_CODES, WorktreeError } from './worktree/worktree-errors.ts';

export const SHARED_DEPS_DIR = '.shared-deps';
export const DEFAULT_MIN_FREE_GB = 20;
const COMPLETE_MARKER = '.complete';
const GIB = 1024 ** 3;

/**
 * @param {unknown} value
 * @returns {string}
 */
function readString(value) {
  return String(value ?? '').trim();
}

/**
 * @param {string} file
 * @returns {string} sha256 hex of the file, or '' when unreadable
 */
export function hashLockfile(file) {
  try {
    // Native addons and postinstall output depend on the platform, CPU and Node
    // ABI, so they are part of the store key next to the lock contents.
    const env = `${process.platform}-${process.arch}-node${process.versions.node.split('.')[0]}\0`;
    return crypto.createHash('sha256').update(env).update(fs.readFileSync(file)).digest('hex');
  } catch {
    return '';
  }
}

/**
 * @param {Record<string, any> | null | undefined} config worktree layout block
 * @returns {boolean}
 */
export function isSharedDepsEnabled(config) {
  if (config && config.sharedDeps === false) return false;
  // Only a plain `npm ci` is replaceable by a cached node_modules; any other
  // prepare command may do more than install and always runs.
  const cmd = Array.isArray(config?.prepareCommand) ? config.prepareCommand.map(String) : [];
  if (!['npm', 'npm.cmd'].includes(cmd[0]) || cmd[1] !== 'ci') return false;
  return process.env.CRETLI_WORKTREE_SHARED_DEPS !== '0';
}

/**
 * @param {string} root worktree root
 * @param {string} hash
 * @returns {string}
 */
export function sharedDepsEntryDir(root, hash) {
  return path.join(root, SHARED_DEPS_DIR, hash);
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {Function} [execFileFn]
 * @returns {Promise<boolean>} true on exit 0
 */
function runOk(cmd, args, execFileFn) {
  const run = typeof execFileFn === 'function' ? execFileFn : execFile;
  return new Promise((resolve) => {
    run(cmd, args, { timeout: 10 * 60 * 1000, maxBuffer: 1024 * 1024 }, (error) => resolve(!error));
  });
}

/** File inside `<worktree>/node_modules` naming the lockfile hash it was installed for. */
export const INSTALLED_HASH_MARKER = '.cretli-lock-hash';

/**
 * Record which lockfile hash `<worktree>/node_modules` matches. Best-effort.
 *
 * @param {string} worktreePath
 * @param {string} hash
 * @returns {void}
 */
export function writeInstalledDepsHash(worktreePath, hash) {
  if (!hash) return;
  try {
    fs.writeFileSync(path.join(worktreePath, 'node_modules', INSTALLED_HASH_MARKER), `${hash}\n`);
  } catch {
    // A missing marker only costs one extra prepare on the next reuse.
  }
}

/**
 * True when `<worktree>/node_modules` was installed or provisioned for the
 * worktree's current lockfile. A reused worktree in that state must not rerun
 * the prepare command: `npm ci` deletes the hardlinked tree and writes a full
 * copy (~2.3 GB) on every retry, fix round or restart re-queue.
 *
 * @param {string} worktreePath
 * @returns {boolean}
 */
export function hasCurrentInstalledDeps(worktreePath) {
  const hash = hashLockfile(path.join(worktreePath, 'package-lock.json'));
  if (!hash) return false;
  try {
    return fs.readFileSync(path.join(worktreePath, 'node_modules', INSTALLED_HASH_MARKER), 'utf8').trim() === hash;
  } catch {
    return false;
  }
}

/**
 * Clone `src` to `dest` with copy-on-write, falling back to hardlinks.
 * Removes `dest` after a failed attempt so the next strategy starts clean.
 *
 * @param {string} src
 * @param {string} dest
 * @param {{ cpFn?: (src: string, dest: string, mode: 'reflink' | 'hardlink') => Promise<boolean> }} [deps]
 * @returns {Promise<'reflink' | 'hardlink' | null>}
 */
export async function cloneDirectory(src, dest, deps = {}) {
  const cp = typeof deps.cpFn === 'function'
    ? deps.cpFn
    : (from, to, mode) => runOk('cp', mode === 'reflink' ? ['-a', '--reflink=always', from, to] : ['-al', from, to]);
  for (const mode of /** @type {const} */ (['reflink', 'hardlink'])) {
    if (await cp(src, dest, mode)) return mode;
    fs.rmSync(dest, { recursive: true, force: true });
  }
  return null;
}

/**
 * Populate `<worktree>/node_modules` from the shared store when an entry for
 * the worktree's lockfile exists.
 *
 * @param {{ worktreePath: string, config: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<{ provisioned: boolean, hash: string, reason?: string, method?: string }>}
 */
export async function provisionSharedDeps(input) {
  const hash = hashLockfile(path.join(input.worktreePath, 'package-lock.json'));
  if (!hash) return { provisioned: false, hash: '', reason: 'no_lockfile' };
  const target = path.join(input.worktreePath, 'node_modules');
  if (fs.existsSync(target)) return { provisioned: false, hash, reason: 'already_present' };
  const entry = sharedDepsEntryDir(input.config.root, hash);
  const source = path.join(entry, 'node_modules');
  if (!fs.existsSync(path.join(entry, COMPLETE_MARKER)) || !fs.existsSync(source)) {
    return { provisioned: false, hash, reason: 'store_miss' };
  }
  const method = await cloneDirectory(source, target, input.deps);
  if (!method) return { provisioned: false, hash, reason: 'clone_failed' };
  writeInstalledDepsHash(input.worktreePath, hash);
  return { provisioned: true, hash, method };
}

/**
 * Publish a freshly prepared `node_modules` into the store (hardlink clone, so
 * the store costs almost nothing extra). Best-effort and atomic: the entry is
 * built under a temp name and renamed; the `.complete` marker is written last.
 *
 * @param {{ worktreePath: string, config: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<{ published: boolean, hash: string, reason?: string }>}
 */
export async function publishSharedDeps(input) {
  const hash = hashLockfile(path.join(input.worktreePath, 'package-lock.json'));
  if (!hash) return { published: false, hash: '', reason: 'no_lockfile' };
  const source = path.join(input.worktreePath, 'node_modules');
  if (!fs.existsSync(source)) return { published: false, hash, reason: 'no_node_modules' };
  const entry = sharedDepsEntryDir(input.config.root, hash);
  if (fs.existsSync(path.join(entry, COMPLETE_MARKER))) return { published: false, hash, reason: 'exists' };
  const tmp = `${entry}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.mkdirSync(tmp, { recursive: true });
    // Hardlink only: a full copy of the tree would defeat the purpose.
    const cp = typeof input.deps?.cpFn === 'function'
      ? input.deps.cpFn
      : (from, to) => runOk('cp', ['-al', from, to]);
    if (!(await cp(source, path.join(tmp, 'node_modules'), 'hardlink'))) {
      fs.rmSync(tmp, { recursive: true, force: true });
      return { published: false, hash, reason: 'clone_failed' };
    }
    fs.writeFileSync(path.join(tmp, COMPLETE_MARKER), `${new Date().toISOString()}\n`);
    // Never remove an existing entry: a concurrent publisher may have just
    // completed it and readers may be cloning from it. A stale incomplete
    // entry (no marker) is replaced by renaming it aside first.
    if (fs.existsSync(entry) && !fs.existsSync(path.join(entry, COMPLETE_MARKER))) {
      fs.rmSync(entry, { recursive: true, force: true });
    }
    try {
      fs.renameSync(tmp, entry);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      fs.rmSync(tmp, { recursive: true, force: true });
      if ((code === 'EEXIST' || code === 'ENOTEMPTY') && fs.existsSync(path.join(entry, COMPLETE_MARKER))) {
        return { published: false, hash, reason: 'exists' };
      }
      throw error;
    }
    return { published: true, hash };
  } catch (error) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { published: false, hash, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Free space (bytes) of the filesystem holding `target` (nearest existing
 * ancestor). Returns null when it cannot be measured.
 *
 * @param {string} target
 * @param {(p: string) => { bavail: number | bigint, bsize: number | bigint }} [statfs]
 * @returns {number | null}
 */
export function readFreeBytes(target, statfs = (p) => fs.statfsSync(p)) {
  let cur = path.resolve(target);
  for (let i = 0; i < 64; i += 1) {
    try {
      const s = statfs(cur);
      return Number(s.bavail) * Number(s.bsize);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return null;
      cur = parent;
    }
  }
  return null;
}

/**
 * Minimum free space (GB) required to create a new worktree. `0` disables.
 *
 * @param {Record<string, any> | null | undefined} config
 * @returns {number}
 */
export function resolveMinFreeGb(config) {
  const raw = config?.minFreeGb ?? process.env.CRETLI_WORKTREE_MIN_FREE_GB;
  if (raw === undefined || raw === null || raw === '') return DEFAULT_MIN_FREE_GB;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_FREE_GB;
}

/**
 * Refuse a new worktree when free disk space is below the configured floor.
 * An unmeasurable disk never blocks (fail open: this is a convenience guard).
 *
 * @param {{ root: string, config?: Record<string, any> | null, statfs?: (p: string) => { bavail: number | bigint, bsize: number | bigint } }} input
 * @returns {{ ok: boolean, freeGb: number | null, minFreeGb: number }}
 * @throws {WorktreeError} DISK_LOW
 */
export function assertWorktreeDiskSpace(input) {
  const minFreeGb = resolveMinFreeGb(input.config);
  if (minFreeGb <= 0) return { ok: true, freeGb: null, minFreeGb };
  const free = readFreeBytes(input.root, input.statfs);
  if (free === null) return { ok: true, freeGb: null, minFreeGb };
  const freeGb = Math.round((free / GIB) * 10) / 10;
  if (free < minFreeGb * GIB) {
    throw new WorktreeError(
      WORKTREE_ERROR_CODES.DISK_LOW,
      `Not enough free disk space for a new worktree: ${freeGb} GB free under ${input.root}, need at least ${minFreeGb} GB (worktree.minFreeGb). Clean up finished worktrees first.`,
      { details: { freeGb, minFreeGb, root: input.root } },
    );
  }
  return { ok: true, freeGb, minFreeGb };
}

/**
 * Allocated bytes of a directory tree. Hardlinked files are counted once per
 * inode within one call, so a shared `node_modules` clone reports its real
 * marginal cost relative to what was already counted.
 *
 * @param {string} dir
 * @param {Set<string>} [seen] inode keys already counted
 * @returns {number}
 */
export function directorySizeBytes(dir, seen = new Set()) {
  let total = 0;
  /** @type {string[]} */
  const stack = [dir];
  while (stack.length) {
    const cur = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
        total += st.blocks * 512;
      } else {
        if (st.nlink > 1) {
          const key = `${st.dev}:${st.ino}`;
          if (seen.has(key)) continue;
          seen.add(key);
        }
        total += st.blocks * 512;
      }
    }
  }
  return total;
}

/**
 * Async twin of {@link directorySizeBytes} for when no worker thread can be
 * started: same accounting, but every directory read and stat goes through the
 * libuv pool and the walk yields the event loop between slices.
 *
 * @param {string} dir
 * @param {Set<string>} [seen]
 * @returns {Promise<number>}
 */
export async function directorySizeBytesAsync(dir, seen = new Set()) {
  let total = 0;
  const budget = createSliceBudget();
  /** @type {string[]} */
  const stack = [dir];
  while (stack.length) {
    const cur = /** @type {string} */ (stack.pop());
    let entries;
    try {
      entries = await fs.promises.readdir(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      let st;
      try {
        st = await fs.promises.lstat(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.nlink > 1) {
        const key = `${st.dev}:${st.ino}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      total += st.blocks * 512;
      const pause = budget.maybeYield();
      if (pause) await pause;
    }
  }
  return total;
}

/**
 * Worker source: the synchronous walk runs off the main thread. The function
 * body is taken from {@link directorySizeBytes}, so both paths count alike.
 */
const SIZE_WORKER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const path = require('node:path');
${directorySizeBytes.toString()}
const seen = new Set();
parentPort.postMessage(workerData.dirs.map((dir) => directorySizeBytes(dir, seen)));
`;

/**
 * Run a small CommonJS worker script (`eval`) and resolve with its first message.
 *
 * @param {string} source
 * @param {unknown} workerData
 * @returns {Promise<unknown>}
 */
function runEvalWorker(source, workerData) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(source, { eval: true, workerData });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => reject(new Error(`worker exited with ${code}`)));
  });
}

/**
 * Sizes of several directory trees, hardlinks counted once across all of them
 * (like one shared `seen` set). The recursive walk over multi-GB `node_modules`
 * trees runs in a worker thread so the main event loop never blocks on it;
 * when no worker can be started it falls back to {@link directorySizeBytesAsync}.
 *
 * @param {string[]} dirs
 * @param {{ useWorker?: boolean }} [options]
 * @returns {Promise<number[]>}
 */
export async function directorySizesOffThread(dirs, options = {}) {
  if (!dirs.length) return [];
  if (options.useWorker !== false) {
    try {
      return /** @type {number[]} */ (await runEvalWorker(SIZE_WORKER_SOURCE, { dirs }));
    } catch {
      // Fall through to the async walk below.
    }
  }
  const seen = new Set();
  const sizes = [];
  for (const dir of dirs) sizes.push(await directorySizeBytesAsync(dir, seen));
  return sizes;
}

/**
 * Integration outcomes after which the unattended janitor may drop a worktree:
 * its work is in the workspace, or there never was any. A rejected result is
 * discarded only on an explicit human action (contract §11).
 */
const JANITOR_INTEGRATION = new Set(['integrated', 'no_code_changes']);

/** A stale `active` execution is only closed after this much quiet time. */
export const STALE_EXECUTION_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * @param {unknown} iso
 * @param {number} now
 * @param {number} minAgeMs
 * @returns {boolean} true when the timestamp is valid and older than `minAgeMs`
 */
function isOlderThan(iso, now, minAgeMs) {
  const at = Date.parse(String(iso || ''));
  return Number.isFinite(at) && now - at >= minAgeMs;
}

/**
 * Decide whether a worktree may be removed.
 *
 * The default (manual route) trusts the record's integration flag. `strict`
 * is the unattended janitor: the todo must exist, be `done` and carry current
 * integration evidence, because a sticky `integrated` flag survives a reopen.
 * Only `strict` closes an execution left `active` after the todo finished;
 * it never removes a rejected result (that stays a human decision).
 *
 * @param {Record<string, any>} record
 * @param {Record<string, any> | null} todo
 * @param {{ strict?: boolean, now?: number, openDescendants?: boolean, liveLeaves?: boolean }} [options]
 * @returns {{ category: 'removable' | 'keep', reason: string, integration: string, closeExecution?: boolean }}
 */
export function classifyWorktreeForCleanup(record, todo, options = {}) {
  const summary = todo ? summarizeTodoIntegration(todo) : null;
  const integration = summary
    ? (summary.detail === 'no_code_changes' ? 'no_code_changes' : summary.detail === 'rejected' ? 'rejected' : summary.state)
    : 'unknown';
  const strict = options.strict === true;
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  if (record.creationState === 'reserved') return { category: 'keep', reason: 'creating', integration };
  // A tree worktree is shared: later leaves still branch from or merge into it.
  if (options.liveLeaves === true) return { category: 'keep', reason: 'leaf_worktrees_live', integration };
  if (options.openDescendants === true) return { category: 'keep', reason: 'open_descendants', integration };
  const executionLive = record.executionState === 'active' || record.executionState === 'preparing';
  if (strict) {
    if (!todo) return { category: 'keep', reason: 'todo_missing', integration };
    if (todo.status !== 'done') return { category: 'keep', reason: executionLive ? 'execution_active' : 'todo_not_done', integration };
    if (!JANITOR_INTEGRATION.has(integration)) {
      const reason = integration === 'awaiting' ? 'awaiting_integration' : integration === 'rejected' ? 'rejected_needs_human' : 'unintegrated';
      return { category: 'keep', reason, integration };
    }
    if (executionLive) {
      // The run that owned this execution finished long ago but never closed it.
      const quiet = isOlderThan(record.updatedAt, now, STALE_EXECUTION_MIN_AGE_MS)
        && isOlderThan(todo.updatedAt, now, STALE_EXECUTION_MIN_AGE_MS);
      return quiet
        ? { category: 'removable', reason: 'stale_execution', integration, closeExecution: true }
        : { category: 'keep', reason: 'execution_active', integration };
    }
    return { category: 'removable', reason: integration, integration };
  }
  if (executionLive) return { category: 'keep', reason: 'execution_active', integration };
  if (record.integrationState === 'integrated' || integration === 'integrated') {
    return { category: 'removable', reason: 'integrated', integration };
  }
  if (integration === 'no_code_changes' && todo?.status === 'done') {
    return { category: 'removable', reason: 'no_code_changes', integration };
  }
  if (record.integrationState === 'rejected' || integration === 'rejected') {
    return { category: 'removable', reason: 'rejected', integration };
  }
  return { category: 'keep', reason: integration === 'awaiting' ? 'awaiting_integration' : 'unintegrated', integration };
}

/**
 * Loads the registry records and todos of one workspace. With `strictTodos` a
 * failed todo read throws instead of reading as "no todos" (fail closed).
 *
 * @param {{ dataDir?: string, workspaceFolder: string, strictTodos?: boolean, listTodosFn?: typeof listTodos }} input
 * @returns {Promise<{ records: Record<string, any>[], allRecords: Record<string, any>[], todoById: Map<string, Record<string, any>> }>}
 */
async function loadWorkspaceState(input) {
  const registry = readWorktreeRegistryShared(input.dataDir ? { dataDir: input.dataDir } : {});
  const ws = path.resolve(readString(input.workspaceFolder));
  const allRecords = structuredClone(Object.values(registry.items)
    .filter((r) => path.resolve(readString(r.workspaceFolder)) === ws));
  let todos = [];
  try {
    todos = (await (input.listTodosFn || listTodos)(input.dataDir, input.workspaceFolder)).items || [];
  } catch (error) {
    if (input.strictTodos === true) throw error;
    todos = [];
  }
  return {
    records: allRecords.filter((r) => !r.cleanedAt),
    allRecords,
    todoById: new Map(todos.map((t) => [String(t.id), t])),
  };
}

/**
 * @param {Map<string, Record<string, any>>} todoById
 * @returns {(todoId: string) => boolean} true when any descendant is not `done`
 */
function openDescendantCheck(todoById) {
  /** @type {Map<string, string[]>} */
  const children = new Map();
  for (const todo of todoById.values()) {
    const parent = readString(todo.parentId);
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)?.push(String(todo.id));
  }
  return (todoId) => {
    const stack = [...(children.get(String(todoId)) || [])];
    const seen = new Set();
    while (stack.length) {
      const id = String(stack.pop());
      if (seen.has(id)) continue;
      seen.add(id);
      if (todoById.get(id)?.status !== 'done') return true;
      stack.push(...(children.get(id) || []));
    }
    return false;
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Does the index hold content for some path that the working tree does not?
 * The collected diff compares the base with the working tree only, so a
 * staged version that differs from the file on disk (and from HEAD) would be
 * lost by a forced removal without showing up in any patch.
 *
 * @param {string} worktreePath
 * @param {typeof runGitAsync} git
 * @returns {Promise<boolean>} true (refuse) on such a path or on any git error
 */
async function stagedContentDiffers(worktreePath, git) {
  const staged = await git(['diff', '--cached', '--name-only', '-z', '--no-renames'], worktreePath, { allowFailure: true });
  const unstaged = await git(['diff', '--name-only', '-z', '--no-renames'], worktreePath, { allowFailure: true });
  if (staged.status !== 0 || unstaged.status !== 0) return true;
  const onDisk = new Set(String(unstaged.stdout || '').split('\0').filter(Boolean));
  return String(staged.stdout || '').split('\0').filter(Boolean).some((name) => onDisk.has(name));
}

/**
 * Is every change of a dirty worktree already present in the workspace
 * working tree? The worktree diff against its frozen base (commits, tracked
 * edits and untracked files as new-file diffs) must reverse-apply cleanly to
 * the repository checkout. Every doubt answers "no": a missing base, a git
 * error, an empty patch or a status path the patch does not cover.
 *
 * @param {Record<string, any>} record
 * @param {{ collectDiff?: typeof collectWorktreeExecutionDiffAsync, runGit?: typeof runGitAsync }} [deps]
 * @returns {Promise<{ contained: boolean, reason: string, patch?: string, hash?: string }>}
 */
export async function checkWorktreeContainedInWorkspace(record, deps = {}) {
  const collect = deps.collectDiff || collectWorktreeExecutionDiffAsync;
  const git = deps.runGit || runGitAsync;
  const baseCommit = readString(record?.baseCommit);
  const repoRoot = readString(record?.repoRoot || record?.workspaceFolder);
  if (!baseCommit || !repoRoot || !readString(record?.worktreePath)) return { contained: false, reason: 'record_incomplete' };
  let diff;
  try {
    diff = await collect({ worktreePath: record.worktreePath, baseCommit });
  } catch {
    return { contained: false, reason: 'diff_failed' };
  }
  const patch = String(diff?.patch || '');
  if (!patch.trim()) return { contained: false, reason: 'empty_patch' };
  if (await stagedContentDiffers(record.worktreePath, git)) return { contained: false, reason: 'index_differs' };
  // `collect` silently drops an untracked file whose diff came back empty, so
  // every changed path must show up as a patch header.
  for (const file of diff.changedFiles || []) {
    const name = readString(file?.path);
    if (!name || !patchCoversPath(patch, name)) return { contained: false, reason: 'path_not_in_patch' };
  }
  const check = await git(['apply', '--reverse', '--check', '--binary', '-'], repoRoot, { allowFailure: true, input: patch });
  if (check.status !== 0) return { contained: false, reason: 'not_in_workspace' };
  return { contained: true, reason: 'contained', patch, hash: sha256(patch) };
}

/** `_carry` subdirectory for patches kept on the long window (see worktree-tree-leaf.js). */
export const CARRY_LONG_DIR_NAME = 'long';

/**
 * Git's C-style quoting of a path in a diff header (`core.quotePath` on):
 * `"`, `\`, control characters and non-ASCII bytes force quoting.
 *
 * @param {string} name
 * @returns {string} the header form of `b/<name>`
 */
function diffHeaderPath(name) {
  const raw = `b/${name}`;
  const bytes = Buffer.from(raw, 'utf8');
  if (!bytes.some((b) => b < 0x20 || b >= 0x7f || b === 0x22 || b === 0x5c)) return raw;
  const named = { 0x07: '\\a', 0x08: '\\b', 0x09: '\\t', 0x0a: '\\n', 0x0b: '\\v', 0x0c: '\\f', 0x0d: '\\r', 0x22: '\\"', 0x5c: '\\\\' };
  let out = '"';
  for (const b of bytes) {
    if (named[b]) out += named[b];
    else if (b < 0x20 || b >= 0x7f) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return `${out}"`;
}

/**
 * Only `diff --git` header lines count: a content line that quotes a diff
 * (for example a `.patch` or `.md` file) must not stand in for a header.
 * Binary diffs have no `+++` line, so the `diff --git` line is the one
 * every entry carries.
 *
 * @param {string} patch
 * @param {string} name
 * @returns {boolean} true when the patch has a header for `name`
 */
function patchCoversPath(patch, name) {
  const target = ` ${diffHeaderPath(name)}`;
  return patch.split('\n').some((line) => line.startsWith('diff --git ') && line.endsWith(target));
}

/**
 * Is a dirty worktree byte-for-byte the result that was integrated? Used when
 * the containment check fails only because the workspace moved on after the
 * integration. The full diff against the frozen base (commits, edits,
 * deletions, untracked files) is collected the same way the integration
 * result was, and its sha256 must equal `patchSha256` of the result of the
 * integrated cycle (`todo.integration.cycleId`) recorded on the same base.
 * The todo must hold current integration evidence (checked here as well, so
 * the re-check right before removal sees a proof invalidated meanwhile).
 * Every doubt answers "no".
 *
 * @param {Record<string, any>} record
 * @param {Record<string, any> | null} todo
 * @param {{ collectDiff?: typeof collectWorktreeExecutionDiffAsync, runGit?: typeof runGitAsync }} [deps]
 * @returns {Promise<{ unchanged: boolean, reason: string, patch?: string, hash?: string }>}
 */
export async function checkWorktreeUnchangedSinceIntegration(record, todo, deps = {}) {
  const collect = deps.collectDiff || collectWorktreeExecutionDiffAsync;
  const git = deps.runGit || runGitAsync;
  const worktreePath = readString(record?.worktreePath);
  const baseCommit = readString(record?.baseCommit);
  if (!worktreePath || !baseCommit) return { unchanged: false, reason: 'record_incomplete' };
  // Current evidence, not the stored state: an invalidated proof keeps
  // `state: integrated` and the cycle id but drops the evidence.
  if (!todo || summarizeTodoIntegration(todo).state !== 'integrated') return { unchanged: false, reason: 'not_integrated' };
  const cycleId = readString(todo?.integration?.cycleId);
  const result = cycleId ? record?.results?.[cycleId] : null;
  const expected = readString(result?.patchSha256);
  if (!result || !expected) return { unchanged: false, reason: 'no_integration_result' };
  if (readString(result.baseCommit) !== baseCommit) return { unchanged: false, reason: 'base_changed' };
  let diff;
  try {
    diff = await collect({ worktreePath, baseCommit });
  } catch {
    return { unchanged: false, reason: 'diff_failed' };
  }
  const patch = String(diff?.patch || '');
  if (!patch.trim()) return { unchanged: false, reason: 'empty_patch' };
  if (await stagedContentDiffers(worktreePath, git)) return { unchanged: false, reason: 'index_differs' };
  // `collect` silently drops an untracked file whose diff came back empty, so
  // every changed path must show up as a patch header.
  for (const file of diff.changedFiles || []) {
    const name = readString(file?.path);
    if (!name || !patchCoversPath(patch, name)) return { unchanged: false, reason: 'path_not_in_patch' };
  }
  const hash = sha256(patch);
  if (hash !== expected) return { unchanged: false, reason: 'differs_from_result' };
  return { unchanged: true, reason: 'unchanged', patch, hash };
}

/**
 * Is every change of a dirty worktree already in the commit its integration
 * landed in (bytes and executable bit)? Used when the diff neither reverse-applies to the workspace nor
 * matches the recorded result hash (for example a result recorded by an older
 * collector, or a smart merge that rewrote the patch). With current evidence,
 * `evidence.targetCommit` must exist in the repository and be an ancestor of
 * `evidence.targetBranch` (never a worktree branch), and for every path changed against the frozen base (commits,
 * edits, deletions, untracked files) the bytes in the worktree must equal the
 * blob at that commit, or the path must be absent there when it was deleted.
 * Symlinks, directories (submodules) and a staged version that differs from
 * the file on disk are refused. The full diff is collected as the carry patch,
 * and its hash pins the state for the re-check right before removal.
 *
 * @param {Record<string, any>} record
 * @param {Record<string, any> | null} todo
 * @param {{ collectDiff?: typeof collectWorktreeExecutionDiffAsync, runGit?: typeof runGitAsync }} [deps]
 * @returns {Promise<{ inTarget: boolean, reason: string, patch?: string, hash?: string }>}
 */
export async function checkWorktreeChangesInIntegrationCommit(record, todo, deps = {}) {
  const collect = deps.collectDiff || collectWorktreeExecutionDiffAsync;
  const git = deps.runGit || runGitAsync;
  const worktreePath = readString(record?.worktreePath);
  const baseCommit = readString(record?.baseCommit);
  const repoRoot = readString(record?.repoRoot || record?.workspaceFolder);
  if (!worktreePath || !baseCommit || !repoRoot) return { inTarget: false, reason: 'record_incomplete' };
  if (!todo || summarizeTodoIntegration(todo).state !== 'integrated') return { inTarget: false, reason: 'not_integrated' };
  const target = readString(todo?.integration?.evidence?.targetCommit).toLowerCase();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(target)) return { inTarget: false, reason: 'no_target_commit' };
  const exists = await git(['cat-file', '-e', `${target}^{commit}`], repoRoot, { allowFailure: true });
  if (exists.status !== 0) return { inTarget: false, reason: 'target_missing' };
  // The commit must stay in history: it has to be on the branch the work was
  // integrated into. Worktree branches (this todo's or another's) are deleted
  // with their trees, so they do not count.
  const targetBranch = readString(todo?.integration?.evidence?.targetBranch);
  const ownBranch = readString(record?.branch);
  const todoId = readString(record?.todoId);
  // Worktree branches are `<branchPrefix><todoId>`; the prefix need not end in `/`.
  const worktreePrefix = todoId && ownBranch.endsWith(todoId) ? ownBranch.slice(0, -todoId.length) : '';
  const looksLikeLeafBranch = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetBranch);
  if (!targetBranch || targetBranch === ownBranch || targetBranch === readString(record?.treeBranch)
    || (worktreePrefix && targetBranch.startsWith(worktreePrefix)) || (!worktreePrefix && looksLikeLeafBranch)) {
    return { inTarget: false, reason: 'target_unreachable' };
  }
  const reach = await git(['merge-base', '--is-ancestor', target, `refs/heads/${targetBranch}`], repoRoot, { allowFailure: true });
  if (reach.status !== 0) return { inTarget: false, reason: 'target_unreachable' };
  if (await stagedContentDiffers(worktreePath, git)) return { inTarget: false, reason: 'index_differs' };
  const changed = await git(['diff', '--name-only', '-z', '--no-renames', baseCommit, '--'], worktreePath, { allowFailure: true });
  const untracked = await git(['ls-files', '-z', '--others', '--exclude-standard'], worktreePath, { allowFailure: true });
  if (changed.status !== 0 || untracked.status !== 0) return { inTarget: false, reason: 'git_failed' };
  const paths = [...new Set([...String(changed.stdout || '').split('\0'), ...String(untracked.stdout || '').split('\0')].filter(Boolean))];
  if (!paths.length) return { inTarget: false, reason: 'empty_patch' };
  // `hash-object --stdin-paths` unquotes a leading `"` and drops a trailing CR.
  if (paths.length > 2000 || paths.some((name) => /[\n\r]/.test(name) || name.startsWith('"'))) return { inTarget: false, reason: 'unsupported_path' };
  const untrackedSet = new Set(String(untracked.stdout || '').split('\0').filter(Boolean));
  const fileMode = await git(['config', '--bool', 'core.fileMode'], worktreePath, { allowFailure: true });
  const checkExec = String(fileMode.stdout || '').trim() !== 'false';
  const present = [];
  /** @type {Map<string, string>} */
  const localMode = new Map();
  for (const name of paths) {
    let stat = null;
    try {
      stat = fs.lstatSync(path.join(worktreePath, name));
    } catch (error) {
      // Only a confirmed absence is a deletion; git listed untracked files as present.
      if (/** @type {any} */ (error)?.code !== 'ENOENT' || untrackedSet.has(name)) return { inTarget: false, reason: 'unsupported_path' };
    }
    if (stat && !stat.isFile()) return { inTarget: false, reason: 'unsupported_path' };
    if (stat) {
      present.push(name);
      // Git records 100755 from the owner execute bit only.
      localMode.set(name, stat.mode & 0o100 ? '100755' : '100644');
    }
  }
  // Blobs as git would store them (clean filters, line endings) next to the
  // blobs at the target commit.
  const hashed = present.length
    ? await git(['hash-object', '--stdin-paths'], worktreePath, { allowFailure: true, input: `${present.join('\n')}\n` })
    : { status: 0, stdout: '' };
  if (hashed.status !== 0) return { inTarget: false, reason: 'git_failed' };
  const hashes = String(hashed.stdout || '').split('\n');
  const local = new Map(present.map((name, i) => [name, hashes[i]?.trim() || '']));
  const tree = await git(['--literal-pathspecs', 'ls-tree', '-z', '--full-tree', target, '--', ...paths], repoRoot, { allowFailure: true });
  if (tree.status !== 0) return { inTarget: false, reason: 'git_failed' };
  /** @type {Map<string, { mode: string, type: string, sha: string }>} */
  const atTarget = new Map();
  for (const entry of String(tree.stdout || '').split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, sha] = entry.slice(0, tab).split(' ');
    atTarget.set(entry.slice(tab + 1), { mode, type, sha });
  }
  for (const name of paths) {
    const want = atTarget.get(name);
    if (!local.has(name)) {
      if (want) return { inTarget: false, reason: 'differs_from_target' };
      continue;
    }
    // A regular file with the same bytes and the same executable bit; a
    // symlink or gitlink at the target never matches a file on disk.
    if (!want || want.type !== 'blob' || (want.mode !== '100644' && want.mode !== '100755') || local.get(name) !== want.sha) {
      return { inTarget: false, reason: 'differs_from_target' };
    }
    if (checkExec && localMode.get(name) !== want.mode) return { inTarget: false, reason: 'differs_from_target' };
  }
  let diff;
  try {
    diff = await collect({ worktreePath, baseCommit });
  } catch {
    return { inTarget: false, reason: 'diff_failed' };
  }
  const patch = String(diff?.patch || '');
  if (!patch.trim()) return { inTarget: false, reason: 'empty_patch' };
  for (const file of diff.changedFiles || []) {
    const name = readString(file?.path);
    if (!name || !patchCoversPath(patch, name)) return { inTarget: false, reason: 'path_not_in_patch' };
  }
  return { inTarget: true, reason: 'in_target', patch, hash: sha256(`${target}\n${patch}`) };
}

/**
 * Size and integration report of every non-cleaned worktree of a workspace.
 *
 * @param {{
 *   dataDir?: string,
 *   workspaceFolder: string,
 *   withSize?: boolean,
 *   strict?: boolean,
 *   now?: number,
 *   checkContainment?: boolean,
 *   containmentDeps?: Parameters<typeof checkWorktreeContainedInWorkspace>[1],
 *   listTodosFn?: typeof listTodos,
 * }} input
 * @returns {Promise<{ rows: Record<string, any>[], totalBytes: number, removableBytes: number }>}
 */
export async function buildWorktreeReport(input) {
  const strict = input.strict === true;
  const { records, allRecords, todoById } = await loadWorkspaceState({ ...input, strictTodos: strict });
  const hasOpenDescendants = openDescendantCheck(todoById);
  const liveLeafTrees = new Set(allRecords.filter((r) => !r.cleanedAt && r.treeTodoId).map((r) => String(r.treeTodoId)));
  let totalBytes = 0;
  let removableBytes = 0;
  const rows = [];
  const existing = new Map(records.map((record) => [record, fs.existsSync(record.worktreePath)]));
  // Sizes come from a worker thread: a recursive walk over worktrees with GB-sized `node_modules` held the main
  // loop for over a minute when it ran inline here.
  const sizedRecords = input.withSize !== false ? records.filter((record) => existing.get(record)) : [];
  const sizes = await directorySizesOffThread(sizedRecords.map((record) => record.worktreePath));
  const sizeOf = new Map(sizedRecords.map((record, i) => [record, Number(sizes[i]) || 0]));
  for (const record of records) {
    const todo = todoById.get(String(record.todoId)) || null;
    const exists = Boolean(existing.get(record));
    const verdict = classifyWorktreeForCleanup(record, todo, {
      strict,
      now: input.now,
      openDescendants: hasOpenDescendants(record.todoId),
      liveLeaves: liveLeafTrees.has(String(record.todoId)),
    });
    // A record whose directory is already gone loses nothing when it is marked
    // cleaned, so the strict todo requirements do not hold it back.
    if (strict && !exists && verdict.category === 'keep' && ['todo_missing', 'todo_not_done', 'unintegrated'].includes(verdict.reason)
      && record.integrationState === 'integrated' && record.executionState !== 'active' && record.executionState !== 'preparing') {
      verdict.category = 'removable';
      verdict.reason = 'directory_missing';
    }
    const sizeBytes = exists ? sizeOf.get(record) ?? 0 : 0;
    let uncommittedFiles = 0;
    let statusFailed = false;
    if (exists) {
      try {
        uncommittedFiles = (await listWorktreeStatusEntriesAsync(record.worktreePath)).length;
      } catch {
        statusFailed = true;
      }
    }
    let containedHash = '';
    // Unsaved work (modified or untracked files) always wins over the
    // integration verdict; an unreadable status is treated as dirty. The only
    // exception is an integrated worktree whose changes are provably already
    // in the workspace (integration applied them from the uncommitted tree).
    if (verdict.category === 'removable' && exists && (uncommittedFiles > 0 || statusFailed)) {
      let contained = null;
      // Strict mode needs current integration evidence; the manual route
      // accepts the record's own integrated flag, as it does for clean trees.
      const integrated = verdict.integration === 'integrated' || (!strict && record.integrationState === 'integrated');
      if (!statusFailed && input.checkContainment !== false && integrated) {
        contained = await checkWorktreeContainedInWorkspace(record, input.containmentDeps);
      }
      // The workspace may have moved on since the integration, so the patch no
      // longer reverse-applies; a tree that is byte-for-byte the integrated
      // result still holds only integrated work. Current evidence is required
      // on both routes: the record flag alone may outlive a revert.
      let unchanged = null;
      if (!statusFailed && input.checkContainment !== false && verdict.integration === 'integrated' && !contained?.contained) {
        unchanged = await checkWorktreeUnchangedSinceIntegration(record, todo, input.containmentDeps);
      }
      // Last resort: every changed file is byte-identical to the commit the
      // integration landed in.
      let inTarget = null;
      if (!statusFailed && input.checkContainment !== false && verdict.integration === 'integrated' && !contained?.contained && !unchanged?.unchanged) {
        inTarget = await checkWorktreeChangesInIntegrationCommit(record, todo, input.containmentDeps);
      }
      if (contained?.contained) {
        verdict.reason = 'integrated_contained';
        containedHash = contained.hash || '';
      } else if (unchanged?.unchanged) {
        verdict.reason = 'integrated_unchanged';
        containedHash = unchanged.hash || '';
      } else if (inTarget?.inTarget) {
        verdict.reason = 'integrated_in_target';
        containedHash = inTarget.hash || '';
      } else {
        verdict.category = 'keep';
        verdict.reason = statusFailed ? 'status_unavailable' : 'uncommitted_changes';
      }
    }
    totalBytes += sizeBytes;
    if (verdict.category === 'removable') removableBytes += sizeBytes;
    rows.push({
      todoId: record.todoId,
      title: readString(todo?.title),
      branch: record.branch,
      worktreePath: record.worktreePath,
      exists,
      sizeBytes,
      uncommittedFiles,
      integration: verdict.integration,
      category: verdict.category,
      reason: verdict.reason,
      ...(verdict.closeExecution ? { closeExecution: true } : {}),
      ...(containedHash ? { containedHash } : {}),
    });
  }
  return { rows, totalBytes, removableBytes };
}

/**
 * Close an execution that was left `active`/`preparing`, re-reading the record
 * under the registry lock so a run that started meanwhile is never closed.
 *
 * @param {{ todoId: string, registryOptions: Record<string, any>, hasActiveAgent: (record: Record<string, any>) => boolean }} input
 * @returns {boolean} true when the execution is closed now
 */
function closeStaleExecution(input) {
  return withWorktreeRegistryLock(() => {
    const doc = readWorktreeRegistry(input.registryOptions);
    const record = doc.items?.[input.todoId];
    if (!record || record.cleanedAt) return false;
    if (record.executionState !== 'active' && record.executionState !== 'preparing') return true;
    if (input.hasActiveAgent(record) !== false) return false;
    record.executionState = 'execution_closed';
    record.updatedAt = new Date().toISOString();
    writeWorktreeRegistry(doc, input.registryOptions);
    return true;
  }, input.registryOptions);
}

/**
 * Keep a copy of the verified patch before a contained worktree is forced away.
 * `subdir` (`long`) selects the longer carry retention window.
 *
 * @param {string} dataDir
 * @param {string} todoId
 * @param {string} patch
 * @param {string} [subdir]
 * @returns {string} written path, or '' when the copy could not be made
 */
function writeContainedCarryPatch(dataDir, todoId, patch, subdir = '') {
  try {
    const dir = path.resolve(dataDir, 'worktree-results', '_carry', subdir);
    fs.mkdirSync(dir, { recursive: true });
    const safeId = String(todoId).replace(/[^A-Za-z0-9._-]/g, '_');
    const file = path.join(dir, `${safeId}-${new Date().toISOString().replace(/[:.]/g, '-')}.patch`);
    fs.writeFileSync(file, patch);
    return fs.statSync(file).size > 0 ? file : '';
  } catch {
    return '';
  }
}

/** Worktree paths whose `node_modules` is being deleted right now (guards concurrent cleanup passes). */
const nodeModulesDeletesInFlight = new Set();

/**
 * Delete `<worktree>/node_modules` off the main thread when it is a real
 * directory that git ignores and that holds no tracked file (a `git add -f`
 * file inside an ignored directory is still tracked and must survive). It only
 * holds reinstallable dependencies; anything else is left to
 * `git worktree remove`. `beforeDelete` is re-checked right before the
 * destructive step, after every await, and can veto it. A second call for the
 * same worktree while one is running does nothing.
 *
 * @param {string} worktreePath
 * @param {{ beforeDelete?: () => boolean | Promise<boolean> }} [options]
 * @returns {Promise<boolean>} true when the directory was removed
 */
export async function removeIgnoredNodeModules(worktreePath, options = {}) {
  const key = path.resolve(worktreePath);
  if (nodeModulesDeletesInFlight.has(key)) return false;
  nodeModulesDeletesInFlight.add(key);
  const dir = path.join(worktreePath, 'node_modules');
  try {
    const st = await fs.promises.lstat(dir);
    if (!st.isDirectory()) return false;
    const ignored = await runGitAsync(['check-ignore', '-q', 'node_modules'], worktreePath, { allowFailure: true });
    if (ignored.status !== 0) return false;
    const tracked = await runGitAsync(['ls-files', '-z', '--', 'node_modules'], worktreePath, { allowFailure: true });
    if (tracked.status !== 0 || String(tracked.stdout || '') !== '') return false;
    if (typeof options.beforeDelete === 'function' && (await options.beforeDelete()) !== true) return false;
    await removeTreeOffThread(dir);
    return true;
  } catch {
    return false;
  } finally {
    nodeModulesDeletesInFlight.delete(key);
  }
}

/**
 * Pre-delete the ignored `node_modules` of a worktree that `removeWorktree` is
 * about to remove, only when the same safety predicate `removeWorktree` applies
 * passes on a fresh registry read (checked before and again right before the
 * delete) and, for a non-forced removal, the tree is clean (git would refuse
 * otherwise and the dependencies would be lost for nothing).
 *
 * @param {{ todoId: string, registryOptions: Record<string, any>, hasActiveAgent: (record: Record<string, any>) => boolean, confirmation?: { discard: boolean, worktreePath: string, branch: string }, force: boolean }} input
 * @returns {Promise<boolean>}
 */
async function preRemoveIgnoredDeps(input) {
  const allowed = () => {
    const current = readWorktreeRecord(input.todoId, input.registryOptions);
    if (!current || current.cleanedAt) return null;
    try {
      assertWorktreeRemovalAllowed(current, { todoId: input.todoId, hasActiveAgent: input.hasActiveAgent, confirmation: input.confirmation });
    } catch {
      return null;
    }
    return current;
  };
  const record = allowed();
  if (!record || !fs.existsSync(record.worktreePath)) return false;
  if (!input.force) {
    try {
      if ((await listWorktreeStatusEntriesAsync(record.worktreePath)).length > 0) return false;
    } catch {
      return false;
    }
  }
  return removeIgnoredNodeModules(record.worktreePath, {
    beforeDelete: () => {
      const again = allowed();
      return Boolean(again) && again.worktreePath === record.worktreePath;
    },
  });
}

/**
 * Remove worktrees of finished todos. Dry-run by default: nothing is touched
 * unless `apply === true`. Worktrees with unintegrated changes are always kept
 * and listed in `kept` so a human can decide.
 *
 * `strict` is the unattended janitor mode (see `classifyWorktreeForCleanup`):
 * right before an existing directory is removed it re-reads the todo and
 * re-classifies the record, and `refreshActivity` (when given) rebuilds the
 * busy check from fresh chat/delegation sources, so a run that started after
 * the report is seen. `isIntegrationLocked` is re-checked before every row, `maxRemovals` caps the
 * directories removed per call (records whose directory is already gone are
 * not counted).
 *
 * @param {{
 *   dataDir?: string,
 *   workspaceFolder: string,
 *   apply?: boolean,
 *   strict?: boolean,
 *   now?: number,
 *   maxRemovals?: number,
 *   hasActiveAgent?: (record: Record<string, any>) => boolean,
 *   isIntegrationLocked?: () => boolean,
 *   refreshActivity?: () => Promise<(record: Record<string, any>) => boolean>,
 *   getTodoFn?: typeof getTodo,
 *   removeFn?: typeof removeWorktree,
 *   containmentDeps?: Parameters<typeof checkWorktreeContainedInWorkspace>[1],
 *   listTodosFn?: typeof listTodos,
 *   preRemoveDeps?: boolean,
 * }} input
 * @returns {Promise<{
 *   dryRun: boolean,
 *   removed: Record<string, any>[],
 *   candidates: Record<string, any>[],
 *   kept: Record<string, any>[],
 *   failed: Record<string, any>[],
 *   freedBytes: number,
 *   stopped?: string,
 * }>}
 */
export async function cleanupWorktrees(input) {
  const apply = input.apply === true;
  const strict = input.strict === true;
  const report = await buildWorktreeReport({
    dataDir: input.dataDir,
    workspaceFolder: input.workspaceFolder,
    strict,
    now: input.now,
    containmentDeps: input.containmentDeps,
    listTodosFn: input.listTodosFn,
  });
  const remove = input.removeFn || removeWorktree;
  const reportBusyCheck = typeof input.hasActiveAgent === 'function' ? input.hasActiveAgent : () => false;
  const registryOptions = input.dataDir ? { dataDir: input.dataDir } : {};
  const maxRemovals = Number.isFinite(input.maxRemovals) ? Math.max(0, Number(input.maxRemovals)) : Infinity;
  /** @type {{ dryRun: boolean, removed: Record<string, any>[], candidates: Record<string, any>[], kept: Record<string, any>[], failed: Record<string, any>[], freedBytes: number, stopped?: string }} */
  const out = { dryRun: !apply, removed: [], candidates: [], kept: [], failed: [], freedBytes: 0 };
  let removedDirs = 0;
  for (const row of report.rows) {
    if (row.category !== 'removable') {
      out.kept.push(row);
      continue;
    }
    out.candidates.push(row);
    if (!apply || out.stopped) continue;
    if (typeof input.isIntegrationLocked === 'function' && input.isIntegrationLocked()) {
      out.stopped = 'integration_locked';
      continue;
    }
    if (row.exists && removedDirs >= maxRemovals) {
      out.stopped = 'max_removals';
      continue;
    }
    try {
      let hasActiveAgent = reportBusyCheck;
      if (strict && row.exists) {
        // The report may be minutes old: re-read the todo and the record and
        // look for new activity before touching a directory.
        if (typeof input.refreshActivity === 'function') hasActiveAgent = await input.refreshActivity();
        const current = readWorktreeRecord(row.todoId, registryOptions);
        const todo = current ? await (input.getTodoFn || getTodo)(input.dataDir, input.workspaceFolder, row.todoId) : null;
        // Open descendants need no recount here: reopening a child reopens
        // its ancestors, which the fresh `todo.status` already reflects.
        const again = current && todo ? classifyWorktreeForCleanup(current, todo, { strict, now: input.now }) : null;
        if (!again || again.category !== 'removable' || Boolean(again.closeExecution) !== Boolean(row.closeExecution)) {
          out.failed.push({ ...row, error: 'state_changed' });
          continue;
        }
      }
      if (row.closeExecution && !closeStaleExecution({ todoId: row.todoId, registryOptions, hasActiveAgent })) {
        out.failed.push({ ...row, error: 'execution_busy' });
        continue;
      }
      const record = readWorktreeRecord(row.todoId, registryOptions);
      let force = false;
      if (row.containedHash) {
        // Re-verify right before removal: the tree or the workspace may have
        // moved since the report. Any difference keeps it for the next run.
        if (!record || !input.dataDir) {
          out.failed.push({ ...row, error: 'containment_unverified' });
          continue;
        }
        // A run writing after the diff below is collected must not slip
        // through: check activity before the re-check too, not only inside
        // `removeWorktree`.
        if (hasActiveAgent(record) !== false) {
          out.failed.push({ ...row, error: 'execution_busy' });
          continue;
        }
        // Rules that remove work the workspace may have changed since keep their copy longer.
        const longCarry = row.reason === 'integrated_unchanged' || row.reason === 'integrated_in_target';
        let again;
        if (row.reason === 'integrated_unchanged') {
          const todo = await (input.getTodoFn || getTodo)(input.dataDir, input.workspaceFolder, row.todoId);
          const check = await checkWorktreeUnchangedSinceIntegration(record, todo, input.containmentDeps);
          again = { ok: check.unchanged, hash: check.hash, patch: check.patch };
        } else if (row.reason === 'integrated_in_target') {
          const todo = await (input.getTodoFn || getTodo)(input.dataDir, input.workspaceFolder, row.todoId);
          const check = await checkWorktreeChangesInIntegrationCommit(record, todo, input.containmentDeps);
          again = { ok: check.inTarget, hash: check.hash, patch: check.patch };
        } else {
          const check = await checkWorktreeContainedInWorkspace(record, input.containmentDeps);
          again = { ok: check.contained, hash: check.hash, patch: check.patch };
        }
        if (!again.ok || again.hash !== row.containedHash) {
          out.failed.push({ ...row, error: 'containment_changed' });
          continue;
        }
        if (!writeContainedCarryPatch(input.dataDir, row.todoId, String(again.patch), longCarry ? CARRY_LONG_DIR_NAME : '')) {
          out.failed.push({ ...row, error: 'carry_patch_failed' });
          continue;
        }
        force = true;
      }
      const needsAcceptance = Boolean(record) && record.integrationState !== 'integrated';
      const confirmation = (needsAcceptance || force) && record
        ? { discard: true, worktreePath: record.worktreePath, branch: record.branch }
        : undefined;
      // `git worktree remove` deletes the tree from a synchronous child process; a GB-sized ignored `node_modules`
      // made that one call block the loop. Drop it asynchronously first, gated on the same checks `removeWorktree`
      // applies, so a removal that will be refused never loses the dependencies.
      if (row.exists && record && input.preRemoveDeps !== false && remove === removeWorktree) {
        await preRemoveIgnoredDeps({ todoId: row.todoId, registryOptions, hasActiveAgent, confirmation, force });
      }
      // Without containment the report already proved the tree has no
      // modified/untracked files, so a plain `git worktree remove` is enough
      // and `forbidForce` guarantees a refusal is never retried with --force.
      const result = remove({
        todoId: row.todoId,
        registryOptions,
        hasActiveAgent,
        forbidForce: !force,
        ...(confirmation ? { confirmation } : {}),
      });
      if (result.removed || result.alreadyMissing || result.alreadyCleaned) {
        out.removed.push(row);
        out.freedBytes += row.sizeBytes;
        if (result.removed) removedDirs += 1;
      } else {
        out.failed.push({ ...row, error: 'not_removed' });
      }
    } catch (error) {
      out.failed.push({ ...row, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return out;
}
