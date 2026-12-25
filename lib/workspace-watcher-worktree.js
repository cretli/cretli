/**
 * Worktree preparation for a Workspace Watcher cycle (contract §4, §5, §7).
 *
 * The watcher stays the only writer of a cycle; this module turns a claimed
 * leaf into an execution folder:
 *   - resolve the per-leaf override against the watcher policy default (O1 is
 *     still OPEN, so the resolver never walks ancestors);
 *   - for `worktree` mode create/reuse the persistent worktree at its frozen
 *     base, run the explicit prepare action, then mark the execution `active`;
 *   - for `project` mode keep the logical workspace.
 *
 * Fail-closed rules: a missing worktree layout, a dirty logical tree, a
 * foreign/orphaned worktree and a failed prepare all refuse the start. There is
 * no silent fallback to `project` and no secret/data copy.
 */

import path from 'node:path';
import { access, constants, readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { resolveWorktreeMode } from './worktree/worktree-mode.ts';
import { getWorktreeRecord, readWorktreeRegistryShared } from './persist/worktree-registry-persist.js';
import { getExecutionSettings, saveExecutionSettings } from './persist/execution-settings-persist.js';
import { applyExecutionSettingsToPolicy } from './execution-settings.js';
import {
  DEFAULT_WORKTREE_MAX_BEHIND,
  completeWorktreeTargetMerge,
  ensureWorktreeAsync,
  readWorktreeFreshnessFacts,
  adoptAdvancedTargetBase,
  refreshWorktreeToTarget,
  releaseWorktree,
  saveWorktreeCarryPatch,
  startWorktreeTargetMerge,
  updateWorktreeState,
  verifyWorktreeRecord,
} from './worktree-manager.js';
import { WORKTREE_ERROR_CODES, WorktreeError } from './worktree/worktree-errors.ts';
import {
  TREE_MERGE_CONFLICT_CODE,
  ensureLeafWorktree,
  isParallelLeafWorktreeEnabled,
  syncLeafWithTree,
} from './worktree-tree-leaf.js';
import { mutateWorktreeRegistry } from './persist/worktree-registry-persist.js';
import { logDelegationEvent } from './delegation-log.js';
import { getTodo, updateTodo } from './persist/todos-store.js';
import { getTodoRepository } from './persist/todo-repository.js';
import { isGitRepositoryAsync, listDirtyWorktreePathsAsync } from './worktree/git-worktree.ts';
import { backfillWorktreeLayout, isWorktreeLayoutComplete } from './execution-settings-suggest.js';
import { isWorktreeRecordLive } from './worktree/worktree-record.ts';
import {
  assertWorktreeDiskSpace,
  hasCurrentInstalledDeps,
  hashLockfile,
  isSharedDepsEnabled,
  provisionSharedDeps,
  publishSharedDeps,
  writeInstalledDepsHash,
} from './worktree-deps.js';

/**
 * Pure freshness decision for a live worktree.
 *   - `keep`: within the threshold (or threshold disabled with 0);
 *   - `release`: stale and holds no unintegrated work, so a fresh worktree is
 *     created on the next start;
 *   - `notify_carry`: stale but holds work; never released, the operator is told
 *     to integrate or move it and a patch is saved to the carry location.
 *
 * @param {{ behind?: number, unintegrated?: boolean, active?: boolean }} state
 * @param {{ maxBehind?: number }} [options] `0` disables the check
 * @returns {{ action: 'keep' | 'release' | 'notify_carry', reason: string }}
 */
export function decideWorktreeFreshness(state = {}, options = {}) {
  const raw = Number(options.maxBehind);
  const max = Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : DEFAULT_WORKTREE_MAX_BEHIND;
  const behind = Number.isFinite(Number(state.behind)) ? Number(state.behind) : 0;
  if (max === 0 || behind <= max) return { action: 'keep', reason: 'fresh' };
  if (state.active === true) return { action: 'keep', reason: 'agent_active' };
  return state.unintegrated === true
    ? { action: 'notify_carry', reason: 'stale_with_work' }
    : { action: 'release', reason: 'stale_clean' };
}

/**
 * Build the "agent running in this worktree" check from a chat liveness probe,
 * mirroring the release/cleanup routes: a worktree is busy while any chat linked
 * to its record has a live run, and an unknown probe result counts as busy.
 * `excludeChatId` is the chat starting this execution (it is not a competitor).
 *
 * @param {((arg: { chatId: string }) => any) | null | undefined} probe
 * @param {string} [excludeChatId]
 * @returns {(record: Record<string, any>) => boolean}
 */
export function buildWorktreeActiveAgentCheck(probe, excludeChatId = '') {
  const chatBusy = (chatId) => {
    if (typeof probe !== 'function' || !chatId) return true;
    try {
      const result = probe({ chatId });
      if (result?.known === true) return result.busy !== false;
      return !['chat_missing', 'state_missing', 'adapter_missing'].includes(result?.reason);
    } catch {
      return true;
    }
  };
  return (record) => (Array.isArray(record?.chats) ? record.chats : [])
    .filter((id) => id && id !== excludeChatId)
    .some(chatBusy);
}

/**
 * Assess one live worktree record and apply the decision: release a stale clean
 * one, or save a carry patch for a stale one with work. Returns the decision
 * plus what was done; the caller emits the "integrate or move" notification.
 *
 * @param {Record<string, any>} record
 * @param {{ maxBehind?: number, hasActiveAgent?: (record: object) => boolean, registryOptions?: { dataDir?: string }, deps?: Record<string, any> }} [options]
 * @returns {Promise<{ action: string, reason: string, behind: number, released?: boolean, patchPath?: string | null }>}
 */
export async function applyWorktreeFreshness(record, options = {}) {
  const readFacts = options.deps?.readFacts || readWorktreeFreshnessFacts;
  const facts = await readFacts(record);
  // Fail closed: without a real liveness check the worktree is treated as in use.
  const hasActiveAgent = typeof options.hasActiveAgent === 'function' ? options.hasActiveAgent : () => true;
  let active;
  try {
    active = hasActiveAgent(record) !== false;
  } catch {
    active = true;
  }
  const decision = decideWorktreeFreshness({ ...facts, active }, options);
  const base = { ...decision, behind: facts.behind };
  if (decision.action === 'release') {
    const release = options.deps?.release || releaseWorktree;
    const out = release({ todoId: record.todoId, registryOptions: options.registryOptions, hasActiveAgent });
    return { ...base, released: out.released === true };
  }
  if (decision.action === 'notify_carry') {
    const save = options.deps?.saveCarry || saveWorktreeCarryPatch;
    let patchPath = null;
    try {
      patchPath = await save(record, options.registryOptions);
    } catch {
      // Best-effort: the notification still fires without a patch.
    }
    return { ...base, patchPath };
  }
  return base;
}

const PREPARE_TIMEOUT_MS = 10 * 60 * 1000;
const PREPARE_OUTPUT_LIMIT = 4000;

/**
 * Per-key serialization of worktree preparation. The registry lock already
 * covers the durable write, but creation + prepare command can take minutes;
 * serializing in-process prevents two starts for the same tree from racing a
 * `git worktree add` and a long prepare step. Single-process only — the
 * multi-instance contract stays the registry lock.
 *
 * @type {Map<string, Promise<unknown>>}
 */
const prepareLocks = new Map();

/**
 * Run `fn` after every previously queued task for `key` settles. Exported so
 * the manual route and the watcher cycle share the same gate without changing
 * the key each of them uses.
 *
 * @template T
 * @param {string} key
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function withWorktreePrepareLock(key, fn) {
  const lockKey = String(key ?? '').trim() || 'default';
  const previous = prepareLocks.get(lockKey) || Promise.resolve();
  const next = previous.then(() => fn(), () => fn());
  // Keep the chain alive but never reject the stored tail (a failure belongs to
  // the caller's promise only).
  prepareLocks.set(lockKey, next.then(() => undefined, () => undefined));
  return next;
}

/** Test-only seam: drop every queued lock so suites stay isolated. */
export function clearWorktreePrepareLocks() {
  prepareLocks.clear();
}

/**
 * Resolve the leaf's requested mode against the watcher policy default.
 *
 * @param {{ todo?: Record<string, any> | null, policy?: Record<string, any> | null }} [input]
 * @returns {{ mode: 'worktree' | 'project', source: 'leaf' | 'policy' }}
 */
export function resolveWorkspaceWatcherExecutionMode(input = {}) {
  return resolveWorktreeMode({
    leafMode: input.todo?.executionMode,
    policyDefault: input.policy?.executionMode,
  });
}

/**
 * The worktree layout block from the watcher policy, or null when absent.
 *
 * @param {Record<string, any> | null | undefined} policy
 * @returns {Record<string, any> | null}
 */
export function readWorkspaceWatcherWorktreeLayout(policy) {
  const raw = policy?.worktree;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  // The effective-policy overlay always carries `dirtyPolicy`; on its own it is
  // not a layout, so a policy that only has it still counts as "no layout".
  const onlyDirtyPolicy = Object.keys(raw).every((key) => key === 'dirtyPolicy' || key === 'dirtyPolicyExplicit');
  return onlyDirtyPolicy ? null : raw;
}

/**
 * @param {unknown} dataDir
 * @returns {{ dataDir?: string }}
 */
export function worktreeRegistryOptions(dataDir) {
  const dir = String(dataDir ?? '').trim();
  return dir ? { dataDir: dir } : {};
}

/**
 * Complete an incomplete worktree layout from the workspace-derived suggestion
 * and persist it, so the start runs instead of dead-ending on a settings form
 * that is scoped to a different workspace. A stored value always wins; a
 * workspace without a Git repository keeps its policy and still fails closed.
 *
 * The write is best-effort: the derived layout is returned either way, so a
 * persistence failure never turns a usable layout into a refused start.
 *
 * @param {{ policy?: Record<string, any> | null, workspaceFolder?: string, dataDir?: string }} input
 * @returns {Record<string, any> | null | undefined} the effective policy (unchanged when nothing was derived)
 */
export function ensureWorktreeLayoutForStart(input = {}) {
  const { policy, changed } = backfillWorktreeLayout(input.policy, input.workspaceFolder);
  if (!changed) return input.policy;
  const workspaceFolder = String(input.workspaceFolder ?? '').trim();
  try {
    const layout = {};
    for (const key of ['root', 'namespace', 'branchPrefix', 'directoryPrefix']) layout[key] = policy.worktree?.[key];
    saveExecutionSettings(workspaceFolder, { worktree: layout }, worktreeRegistryOptions(input.dataDir));
  } catch {
    // Best-effort persistence; the derived layout is still used for this start.
  }
  return policy;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function prepareTimeout(value) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms) : PREPARE_TIMEOUT_MS;
}

/**
 * Check npm ci lockfile compatibility in the source folder before creating a
 * worktree. The dry run does not install or modify dependencies.
 * @param {{ command: unknown, cwd: string, execFileFn?: Function }} input
 * @returns {Promise<void>}
 */
export function preflightWorktreePrepare(input) {
  const command = Array.isArray(input.command) ? input.command.map((part) => String(part)) : [];
  if (!['npm', 'npm.cmd'].includes(command[0]) || command[1] !== 'ci') return Promise.resolve();
  const args = [...command.slice(2), '--dry-run', '--ignore-scripts', '--no-audit', '--no-fund'];
  const run = typeof input.execFileFn === 'function' ? input.execFileFn : execFile;
  return new Promise((resolve, reject) => {
    run(command[0], ['ci', ...args], {
      cwd: input.cwd,
      timeout: PREPARE_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    }, (error, stdout, stderr) => {
      if (!error) return resolve();
      const out = String(stdout || '').slice(-PREPARE_OUTPUT_LIMIT);
      const err = String(stderr || '').slice(-PREPARE_OUTPUT_LIMIT);
      reject(new WorktreeError(
        WORKTREE_ERROR_CODES.PREPARE_FAILED,
        `Worktree dependency preflight failed: ${error.code || error.message}${err ? ` — ${err.trim()}` : ''}`,
        {
          cause: error,
          details: {
            stage: 'preflight',
            command: [command[0], 'ci', ...args],
            cwd: input.cwd,
            exitCode: error.code || error.message,
            signal: error.signal || '',
            stdout: out,
            stderr: err,
          },
        },
      ));
    });
  });
}

/**
 * Only check a known source build after shared dependency reuse was ruled out.
 * Other releases may ship Linux binaries. Leave ambiguous cases to npm.
 * @param {{cwd: string, command: string[], run: Function, env?: NodeJS.ProcessEnv}} input
 */
export async function checkNativeBuildTools({ cwd, command, run, env = process.env }) {
  if (process.platform !== 'linux' || command.length !== 2 || command[0] !== 'npm' || command[1] !== 'ci') return;
  if (!env.PATH || env.MAKE || env.npm_config_make || env.CXX) return;
  const dirs = env.PATH.split(path.delimiter);
  const available = async (name) => {
    try {
      await Promise.any(dirs.map(dir => access(path.resolve(cwd, dir, name), constants.X_OK)));
      return true;
    } catch { return false; }
  };
  const missing = [];
  if (!await available('make')) missing.push('make');
  if (!await available('g++')) missing.push('g++');
  if (!missing.length) return;
  try {
    const { packages } = JSON.parse(await readFile(path.join(cwd, 'package-lock.json'), 'utf8'));
    const pty = packages?.['node_modules/node-pty'];
    if (!packages?.['']?.dependencies?.['node-pty'] || pty?.version !== '1.1.0' ||
        !pty.hasInstallScript || pty.optional || pty.link) return;
  } catch { return; }
  const scriptsEnabled = await new Promise(resolve => {
    run('npm', ['config', 'get', 'ignore-scripts'], { cwd, env, timeout: 5000 },
      (error, stdout) => resolve(!error && String(stdout).trim() === 'false'));
  });
  if (scriptsEnabled) {
    const message = `node-pty: missing build tools on PATH: ${missing.join(', ')}`;
    throw new WorktreeError(WORKTREE_ERROR_CODES.PREPARE_FAILED, message, {
      details: { command, cwd, stage: 'build_tools', diagnosis: 'missing_build_tools', stderr: message },
    });
  }
}

/**
 * Run one declared argv prepare action in the execution folder. A string
 * command is refused: only an explicit argv array is executed, so a
 * shell-quoted value can never be reinterpreted.
 *
 * @param {{ command: unknown, cwd: string, timeoutMs?: number, execFileFn?: Function }} input
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>}
 */
export async function runWorktreePrepareCommand(input) {
  const command = Array.isArray(input.command) ? input.command.map((part) => String(part)) : [];
  if (command.length === 0 || !command[0]) {
    throw new WorktreeError(
      WORKTREE_ERROR_CODES.CONFIG_INVALID,
      'worktree.prepareCommand must be a non-empty argv array (OPEN configuration; nothing was run).',
    );
  }
  const run = typeof input.execFileFn === 'function' ? input.execFileFn : execFile;
  await checkNativeBuildTools({ cwd: input.cwd, command, run });
  const timeout = prepareTimeout(input.timeoutMs);
  return new Promise((resolve, reject) => {
    run(command[0], command.slice(1), {
      cwd: input.cwd,
      timeout,
      maxBuffer: 8 * 1024 * 1024,
      env: process.env,
    }, (error, stdout, stderr) => {
      const out = String(stdout || '').slice(-PREPARE_OUTPUT_LIMIT);
      const err = String(stderr || '').slice(-PREPARE_OUTPUT_LIMIT);
      if (error) {
        reject(new WorktreeError(
          WORKTREE_ERROR_CODES.PREPARE_FAILED,
          `Worktree prepare failed (${command[0]}): ${error.code || error.message}${err ? ` — ${err.trim()}` : ''}`,
          {
            cause: error,
            details: {
              command,
              // Classify before truncation. Never forward a command extracted from a build log.
              ...([stderr, stdout].some(stream =>
                /gyp ERR! stack Error: not found: make\s*$/m.test(String(stream)) ||
                /^(?:npm (?:error|ERR!) )?make: (?:g\+\+|cc|gcc): (?:No such file or directory|Command not found)/m.test(String(stream))
              ) ? { diagnosis: 'missing_build_tools' } : {}),
              cwd: input.cwd,
              exitCode: error.code || error.message,
              signal: error.signal || '',
              stdout: out,
              stderr: err,
            },
          },
        ));
        return;
      }
      resolve({ code: 0, stdout: out, stderr: err });
    });
  });
}

/**
 * Explicit, idempotent prepare step between worktree creation and the first
 * agent run (§7.1). It never copies secrets or the main `data/` directory; the
 * declared action runs in the worktree and fails the start on a non-zero exit.
 *
 * @param {{ record: Record<string, any>, config: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<{ ran: boolean, command: string[] }>}
 */
export async function runWorktreePrepare(input) {
  const raw = input?.config?.prepareCommand;
  if (typeof raw === 'string' && raw.trim()) {
    throw new WorktreeError(
      WORKTREE_ERROR_CODES.CONFIG_INVALID,
      'worktree.prepareCommand must be an argv array; a shell string is refused so it is never reinterpreted (nothing was run).',
    );
  }
  const command = Array.isArray(raw) ? raw : [];
  if (command.length === 0) return { ran: false, command: [] };
  const run = typeof input?.deps?.runPrepareCommand === 'function'
    ? input.deps.runPrepareCommand
    : runWorktreePrepareCommand;
  await run({
    command,
    cwd: input.record.worktreePath,
    timeoutMs: input?.deps?.prepareTimeoutMs,
    execFileFn: input?.deps?.execFileFn,
  });
  return { ran: true, command: command.map((part) => String(part)) };
}

/**
 * D1 guard: one tree must not own two live worktrees under different ids.
 *
 * The registry is keyed by todo id. A manual start keys by the ROOT; the
 * Watcher keys by the claimed LEAF. The two keyings are unsupported together,
 * so a start refuses with a 409 (`REGISTRY_CONFLICT`) when any other todo on
 * the same direct line already has a live record. Siblings are not on the line,
 * so two sibling leaves may still run in parallel (the pre-existing Watcher
 * behaviour).
 *
 * @param {{ todoId: string, registryOptions: Record<string, any>, lineageTodoIds?: unknown }} input
 * @returns {void}
 */
function refuseWorktreeMixing(input) {
  const ids = Array.isArray(input.lineageTodoIds)
    ? [...new Set(input.lineageTodoIds.map((id) => String(id ?? '').trim()).filter(Boolean))]
    : [];
  const lineage = ids.filter((id) => id !== input.todoId);
  if (lineage.length === 0) return;
  let registry;
  try {
    registry = readWorktreeRegistryShared(input.registryOptions);
  } catch (error) {
    throw new WorktreeError(
      WORKTREE_ERROR_CODES.REGISTRY_CONFLICT,
      `Could not read the worktree registry while checking for mixing: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }
  const conflictId = lineage.find((id) => {
    const record = registry.items?.[id];
    return isWorktreeRecordLive(record);
  });
  if (!conflictId) return;
  throw new WorktreeError(
    WORKTREE_ERROR_CODES.REGISTRY_CONFLICT,
    `Worktree mixing is not supported: todo ${conflictId} on the same tree already has a live worktree (manual starts key by the tree root, the Watcher keys by the leaf). Finish or clean up that worktree first.`,
    { details: { conflictTodoId: conflictId } },
  );
}

/**
 * Freeze and prepare the execution folder for one claimed leaf. Serialized per
 * `lockKey` (defaults to `todoId`) so a long prepare cannot race a second start
 * for the same tree.
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   todo?: Record<string, any> | null,
 *   policy?: Record<string, any> | null,
 *   dataDir?: string,
 *   cycleId?: string,
 *   chatId?: string,
 *   hasActiveAgent?: Function,
 *   planOnly?: boolean,
 *   lockKey?: string,
 *   lineageTodoIds?: string[],
 *   allowSuggestedLayout?: boolean,
 *   reuseActivePrepare?: boolean,
 *   parallelTreeTodoId?: string,
 *   parallelTreeTodo?: Record<string, any> | null,
 *   deps?: Record<string, any>,
 * }} input
 * @returns {Promise<{ mode: 'worktree' | 'project', executionFolder: string, record: Record<string, any> | null, resolution: Record<string, any>, created?: boolean, reused?: boolean, recovered?: boolean, frozen?: boolean }>}
 */
export function prepareWorkspaceWatcherExecution(input = {}) {
  const lockKey = String(input.lockKey ?? input.todoId ?? '').trim() || 'default';
  return withWorktreePrepareLock(lockKey, () => prepareWorkspaceWatcherExecutionInner(input));
}

/**
 * @param {Record<string, any>} input
 * @returns {Promise<{ mode: 'worktree' | 'project', executionFolder: string, record: Record<string, any> | null, resolution: Record<string, any>, created?: boolean, reused?: boolean, recovered?: boolean, frozen?: boolean }>}
 */
async function prepareWorkspaceWatcherExecutionInner(input = {}) {
  const workspaceFolder = String(input.workspaceFolder ?? '').trim();
  const todoId = String(input.todoId ?? '').trim();
  const registryOptions = worktreeRegistryOptions(input.dataDir);
  // Execution settings live in their own store; overlay them on the legacy
  // watcher policy so the Watcher cycle and the manual start read one source.
  input = { ...input, policy: applyExecutionSettingsToPolicy(input.policy, workspaceFolder, input.dataDir) };
  const resolution = resolveWorkspaceWatcherExecutionMode(input);
  // A plan-only cycle never executes leaf work, so it must not create an empty
  // worktree directory (leaf scope + OPEN O7). It keeps the logical workspace.
  if (input.planOnly === true) {
    return {
      mode: 'project',
      executionFolder: workspaceFolder,
      record: null,
      resolution,
      frozen: false,
    };
  }
  // A worktree that already exists is frozen: a settings or override change
  // must not move an in-flight or retried leaf to another directory (S4). The
  // manager re-verifies the record against Git and refuses a missing/foreign
  // one instead of recreating or adopting it (S9/O4).
  let existing = getWorktreeRecord(todoId, registryOptions);
  let existingLive = isWorktreeRecordLive(existing);
  /** @type {Record<string, any> | null} */
  let targetRefresh = null;
  // A retried leaf (its worktree served an earlier cycle) first takes the
  // current HEAD in, whatever the stale threshold: dependencies that landed
  // since the last attempt must be visible to the new execution.
  /** @type {Record<string, any> | null} */
  let targetMerge = null;
  // A merge of the target the server started for an earlier cycle: conclude it
  // when the conflict markers are gone, otherwise hand it to this cycle again.
  // A leaf branch fast-forwarded to a newer target commit (by an agent, the
  // operator or a human) keeps only its own work on a newer base: adopt that
  // base instead of refusing every start with "no longer matches the frozen base".
  if (existingLive && !existing.treeTodoId && !existing.pendingTargetMerge && input.reuseActivePrepare !== true) {
    const adopt = typeof input.deps?.adoptAdvancedTargetBase === 'function'
      ? input.deps.adoptAdvancedTargetBase
      : adoptAdvancedTargetBase;
    try {
      const adopted = await adopt({ todoId, registryOptions });
      if (adopted?.action === 'adopted') {
        logDelegationEvent('workspace-watcher-worktree-base-adopted', {}, { todoId, fromBase: adopted.fromBase, toBase: adopted.toBase });
        await rebaseLeafMaterialAfterRefresh({ dataDir: input.dataDir, workspaceFolder, todoId, fromBase: adopted.fromBase, toBase: adopted.toBase });
        existing = getWorktreeRecord(todoId, registryOptions);
        existingLive = isWorktreeRecordLive(existing);
      }
    } catch (error) {
      logDelegationEvent('workspace-watcher-worktree-base-adopt-failed', {}, { todoId, message: error instanceof Error ? error.message : String(error) });
    }
  }
  if (existingLive && !existing.treeTodoId && input.skipFreshness !== true && input.reuseActivePrepare !== true
    && (existing.pendingTargetMerge || isRetriedLeafWorktree(existing, input))) {
    targetMerge = await settlePendingTargetMerge({ todoId, workspaceFolder, dataDir: input.dataDir, record: existing, hasActiveAgent: input.hasActiveAgent, deps: input.deps });
    if (targetMerge?.action === 'completed') {
      existing = getWorktreeRecord(todoId, registryOptions);
      existingLive = isWorktreeRecordLive(existing);
      targetMerge = null;
    }
  }
  if (existingLive && !targetMerge && isRetriedLeafWorktree(existing, input)) {
    try {
      const refresh = typeof input.deps?.refreshWorktreeToTarget === 'function'
        ? input.deps.refreshWorktreeToTarget
        : refreshWorktreeToTarget;
      targetRefresh = await refresh({ todoId, registryOptions, hasActiveAgent: input.hasActiveAgent });
      if (targetRefresh && ['reset', 'fast_forward', 'merged'].includes(targetRefresh.action)) {
        logDelegationEvent('workspace-watcher-worktree-target-refreshed', {}, { todoId, action: targetRefresh.action, behind: targetRefresh.behind, fromBase: targetRefresh.fromBase, toBase: targetRefresh.toBase });
        await rebaseLeafMaterialAfterRefresh({ dataDir: input.dataDir, workspaceFolder, todoId, fromBase: targetRefresh.fromBase, toBase: targetRefresh.toBase });
        existing = getWorktreeRecord(todoId, registryOptions);
        existingLive = isWorktreeRecordLive(existing);
      } else if (targetRefresh?.action === 'kept' && targetRefresh.fromBase) {
        logDelegationEvent('workspace-watcher-worktree-target-refresh-kept', {}, { todoId, reason: targetRefresh.reason, behind: targetRefresh.behind, conflicts: targetRefresh.conflicts || [] });
        // The work conflicts with the target: start the merge so the conflict
        // markers are in the worktree and the next implement/fix resolves them
        // by editing. Agents never run Git, so this is the server's job.
        if (TARGET_MERGE_REFRESH_REASONS.has(targetRefresh.reason)) {
          const start = typeof input.deps?.startWorktreeTargetMerge === 'function'
            ? input.deps.startWorktreeTargetMerge
            : startWorktreeTargetMerge;
          const started = await start({ todoId, registryOptions, hasActiveAgent: input.hasActiveAgent });
          logDelegationEvent('workspace-watcher-worktree-target-merge', {}, { todoId, action: started?.action, reason: started?.reason, conflicts: started?.conflicts || [] });
          if (started?.action === 'merged') {
            await rebaseLeafMaterialAfterRefresh({ dataDir: input.dataDir, workspaceFolder, todoId, fromBase: started.fromBase, toBase: started.toBase });
          } else if (started?.action === 'merge_started' || started?.action === 'pending') {
            targetMerge = { action: 'pending', conflicts: started.conflicts || [], target: started.target || '' };
          }
          existing = getWorktreeRecord(todoId, registryOptions);
          existingLive = isWorktreeRecordLive(existing);
        }
      }
    } catch (error) {
      // Advisory like the stale check: the start continues on the frozen base.
      logDelegationEvent('workspace-watcher-worktree-target-refresh-failed', {}, { todoId, message: error instanceof Error ? error.message : String(error) });
    }
  }
  // A worktree far behind HEAD is released (clean) or flagged for carry (work).
  if (existingLive && existing.creationState === 'ready' && input.skipFreshness !== true) {
    try {
      const fresh = await applyWorktreeFreshness(existing, {
        maxBehind: input.policy?.worktree?.maxBehindCommits,
        // Callers without a liveness check skip nothing: the missing check
        // reads as "agent active" and the worktree is kept.
        hasActiveAgent: typeof input.hasActiveAgent === 'function' ? input.hasActiveAgent : undefined,
        registryOptions,
        deps: input.deps?.freshness,
      });
      if (fresh.action === 'release' && fresh.released) {
        logDelegationEvent('workspace-watcher-worktree-stale-released', {}, { todoId, behind: fresh.behind });
        existing = getWorktreeRecord(todoId, registryOptions);
        existingLive = isWorktreeRecordLive(existing);
      } else if (fresh.action === 'notify_carry') {
        logDelegationEvent('workspace-watcher-worktree-stale-integrate-or-move', {}, { todoId, behind: fresh.behind, patchPath: fresh.patchPath || null });
      }
    } catch {
      // Freshness is advisory; never block a start on it.
    }
  }
  // Parallel-leaf mode: the leaf owns a worktree branched from the live TREE
  // worktree. Anything else keeps the shared-tree behaviour below.
  const parallelTreeId = String(input.parallelTreeTodoId ?? '').trim();
  const parallelTreeRecord = parallelTreeId && parallelTreeId !== todoId
    && isParallelLeafWorktreeEnabled({ tree: input.parallelTreeTodo, policy: input.policy })
    ? getWorktreeRecord(parallelTreeId, registryOptions)
    : null;
  const parallelLeaf = Boolean(parallelTreeRecord
    && isWorktreeRecordLive(parallelTreeRecord)
    && parallelTreeRecord.creationState === 'ready');
  if (!existingLive && resolution.mode === 'project' && !parallelLeaf) {
    await refuseDirtyProjectStart({
      ...input,
      workspaceFolder,
      todoId,
      // Opt-in: only an explicitly saved `block` gates project starts. The
      // normalized policy reports `block` by default, and gating on that would
      // silently stop every default project-mode workspace with local edits.
      dirtyPolicy: input.dirtyPolicy ?? readSavedDirtyPolicy(workspaceFolder, input.dataDir),
    });
    return {
      mode: 'project',
      executionFolder: workspaceFolder,
      record: null,
      resolution,
      frozen: false,
    };
  }
  // Mixing check only matters when this start actually involves a worktree.
  refuseWorktreeMixing({ todoId, registryOptions, lineageTodoIds: input.lineageTodoIds });
  // A tree that is already prepared and running only needs its frozen folder.
  // Re-running the prepare command here would block the caller for the whole
  // install and rewrite dependencies under chats that still run in the
  // worktree, so an opted-in restart (a new orchestrator chat for the same
  // tree) verifies the record against Git and returns.
  if (input.reuseActivePrepare === true
    && existingLive
    && existing.creationState === 'ready'
    && existing.executionState === 'active') {
    const record = verifyFrozenWorktreeRecord(existing);
    return {
      mode: 'worktree',
      executionFolder: record.worktreePath,
      record,
      resolution,
      frozen: true,
      created: false,
      reused: true,
      recovered: false,
    };
  }
  // Self-heal an incomplete layout so a worktree-mode start is not dead-ended on
  // a settings form scoped to another workspace. Only an explicit production
  // start opts in (`allowSuggestedLayout`); the low-level default and the frozen
  // reuse path stay fail-closed.
  let effectivePolicy = input.policy;
  if (!existingLive
    && input.allowSuggestedLayout === true
    && !isWorktreeLayoutComplete(readWorkspaceWatcherWorktreeLayout(effectivePolicy))) {
    effectivePolicy = ensureWorktreeLayoutForStart({
      policy: effectivePolicy,
      workspaceFolder,
      dataDir: input.dataDir,
    });
  }
  const config = readWorkspaceWatcherWorktreeLayout(effectivePolicy);
  let record;
  /** @type {{ created?: boolean, reused?: boolean, recovered?: boolean, createMs?: number, syncedWithTree?: { clean: boolean, conflicts: string[] } }} */
  let outcome = {};
  if (existingLive && !config) {
    // Frozen reuse does not depend on the current layout configuration.
    record = verifyFrozenWorktreeRecord(existing);
  } else {
    if (!config) {
      throw new WorktreeError(
        WORKTREE_ERROR_CODES.CONFIG_INVALID,
        'Watcher policy has no worktree layout; configure policy.worktree before worktree mode can start (OPEN O3).',
      );
    }
    // Disk guard: only a brand-new worktree grows the disk; a live record is reused as is.
    if (!existingLive) {
      const guard = typeof input?.deps?.assertDiskSpace === 'function' ? input.deps.assertDiskSpace : assertWorktreeDiskSpace;
      guard({ root: config.root, config, statfs: input?.deps?.statfs });
    }
    await preflightWorktreePrepare({
      command: config.prepareCommand,
      cwd: workspaceFolder,
      execFileFn: input?.deps?.execFileFn,
    });
    const ensure = typeof input?.deps?.ensureWorktree === 'function' ? input.deps.ensureWorktree : ensureWorktreeAsync;
    if (parallelLeaf && !existingLive) {
      const leaf = await ensureLeafWorktree({ leafTodoId: todoId, treeRecord: parallelTreeRecord, config, registryOptions, ensure });
      record = leaf.record;
      outcome = { created: leaf.created, reused: !leaf.created, recovered: false, createMs: leaf.createMs };
      logDelegationEvent('workspace-watcher-leaf-worktree-created', {}, { todoId, treeTodoId: parallelTreeId, createMs: leaf.createMs });
    } else {
      const result = await ensure({ todoId, workspaceFolder, mode: 'worktree', config, registryOptions, dirtyPolicy: input.dirtyPolicy ?? config.dirtyPolicy ?? 'block' });
      record = result.record;
      outcome = { created: result.created, reused: result.reused, recovered: result.recovered };
      // Fix round after a conflicting merge: bring the current tree branch in.
      if (parallelLeaf && record.lastError?.code === TREE_MERGE_CONFLICT_CODE) {
        const synced = await syncLeafWithTree({ leafRecord: record, treeRecord: parallelTreeRecord });
        mutateWorktreeRegistry((doc) => {
          if (!doc.items[todoId]) return { result: null, changed: false };
          doc.items[todoId].lastError = null;
          return { result: null };
        }, registryOptions);
        outcome.syncedWithTree = synced;
      }
    }
  }
  const prepared = await materializeWorktree(
    record,
    effectivePolicy === input.policy ? input : { ...input, policy: effectivePolicy },
    registryOptions,
  );
  return {
    ...prepared,
    resolution,
    frozen: existingLive,
    ...outcome,
    ...(targetRefresh && targetRefresh.action !== 'none' ? { targetRefresh } : {}),
    ...(targetMerge ? { targetMerge } : {}),
  };
}

/** Refresh refusals a server-started merge can turn into an editable conflict. */
const TARGET_MERGE_REFRESH_REASONS = new Set(['merge_conflict', 'dirty_overlap']);

/**
 * Before a start: conclude a pending target merge whose markers are resolved,
 * or report it as still pending (with the files that keep markers). Never runs
 * while an agent holds the worktree. Never throws.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, record: Record<string, any>, hasActiveAgent?: Function, deps?: Record<string, any> }} input
 * @returns {Promise<{ action: 'completed' | 'pending', conflicts?: string[], target?: string } | null>}
 */
async function settlePendingTargetMerge(input) {
  try {
    if (typeof input.hasActiveAgent !== 'function' || input.hasActiveAgent(input.record) !== false) return null;
    const outcome = await completeLeafTargetMerge({ todoId: input.todoId, workspaceFolder: input.workspaceFolder, dataDir: input.dataDir, deps: input.deps });
    if (outcome.action === 'completed') return { action: 'completed' };
    if (outcome.action === 'unresolved' || outcome.action === 'failed') {
      const target = String(input.record.pendingTargetMerge?.target || '');
      return { action: 'pending', conflicts: outcome.files?.length ? outcome.files : (input.record.pendingTargetMerge?.conflicts || []), target };
    }
  } catch (error) {
    logDelegationEvent('workspace-watcher-worktree-target-merge-failed', {}, { todoId: input.todoId, message: error instanceof Error ? error.message : String(error) });
  }
  return null;
}

/**
 * Conclude a server-started target merge in a leaf worktree (no conflict
 * markers left) and move the leaf material baseline with the frozen base, so
 * review and integration see only the leaf's own change on the new target.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, deps?: Record<string, any> }} input
 * @returns {Promise<{ action: string, reason: string, files?: string[], fromBase?: string, toBase?: string }>}
 */
export async function completeLeafTargetMerge(input) {
  const complete = typeof input.deps?.completeWorktreeTargetMerge === 'function'
    ? input.deps.completeWorktreeTargetMerge
    : completeWorktreeTargetMerge;
  const outcome = await complete({ todoId: input.todoId, registryOptions: worktreeRegistryOptions(input.dataDir) });
  if (outcome?.action === 'completed') {
    logDelegationEvent('workspace-watcher-worktree-target-merge-completed', {}, { todoId: input.todoId, fromBase: outcome.fromBase, toBase: outcome.toBase });
    await rebaseLeafMaterialAfterRefresh({ dataDir: input.dataDir, workspaceFolder: input.workspaceFolder, todoId: input.todoId, fromBase: outcome.fromBase, toBase: outcome.toBase });
  }
  return outcome || { action: 'none', reason: 'none' };
}

/**
 * Prompt block for an implement/fix run in a worktree where the server started
 * a merge of the target; '' when none is pending. Agents keep the no-Git rule:
 * they resolve by editing, the server concludes the merge.
 *
 * @param {{ conflicts?: string[] } | null | undefined} merge
 * @param {'implement' | 'review'} [audience]
 * @returns {string}
 */
export function buildTargetMergePromptBlock(merge, audience = 'implement') {
  if (!merge) return '';
  const files = (Array.isArray(merge.conflicts) ? merge.conflicts : []).map(String).filter(Boolean);
  const list = files.length ? files.slice(0, 30).join(', ') : 'the conflicting files';
  if (audience === 'review') {
    return `[TARGET MERGE]\nA merge of the target is still in progress in this worktree and conflict markers remain in ${list}. That is a blocking finding: VERDICT must be FAIL until a fix removes them.`;
  }
  return `[TARGET MERGE]\nA merge of the target is in progress in this worktree; resolve the conflict markers in ${list} by editing, keep both sides' intent, run the tests; do not run git commands — the server completes the merge.`;
}

/**
 * The dirtyPolicy the user saved for this workspace (execution settings), or
 * '' when none was saved. Never throws.
 *
 * @param {string} workspaceFolder
 * @param {unknown} dataDir
 * @returns {string}
 */
function readSavedDirtyPolicy(workspaceFolder, dataDir) {
  try {
    const saved = getExecutionSettings(workspaceFolder, worktreeRegistryOptions(dataDir));
    return String(saved?.worktree?.dirtyPolicy ?? '');
  } catch {
    return '';
  }
}

/**
 * dirtyPolicy `block` for a project-mode Watcher start (6e9820f2). A project
 * leaf writes straight into the user's checkout, so uncommitted changes there
 * would mix with the agent's. The start is refused when the logical tree is
 * dirty and the dirt cannot be the Watcher's own: no leaf of the claimed
 * leaf's tree has started yet (no leaf material baseline, nothing done). Later
 * leaves and retries of a started tree keep running, because a project tree
 * legitimately stays dirty between its leaves until the user commits it.
 *
 * Only Watcher cycle starts (`cycleId`) are gated; a manual start is the user
 * acting in their own checkout. A folder that is not a Git repository has no
 * dirty state to read and is never refused.
 *
 * @param {Record<string, any>} input
 * @returns {Promise<void>}
 */
async function refuseDirtyProjectStart(input) {
  if (!String(input.cycleId ?? '').trim() || input.dirtyPolicy !== 'block') return;
  const workspaceFolder = String(input.workspaceFolder ?? '').trim();
  const listDirty = typeof input.deps?.listDirtyProjectPaths === 'function'
    ? input.deps.listDirtyProjectPaths
    : async (folder) => (await isGitRepositoryAsync(folder) ? listDirtyWorktreePathsAsync(folder) : []);
  let dirtyPaths;
  try {
    dirtyPaths = await listDirty(workspaceFolder);
  } catch {
    // An unreadable status is not evidence of dirt; the start keeps today's behaviour.
    return;
  }
  if (!Array.isArray(dirtyPaths) || dirtyPaths.length === 0) return;
  if (await hasProjectTreeStarted(input)) return;
  const count = dirtyPaths.length;
  throw new WorktreeError(
    WORKTREE_ERROR_CODES.DIRTY,
    `needs_human: the project folder ${workspaceFolder} has ${count} uncommitted file${count === 1 ? '' : 's'} and worktree.dirtyPolicy is block, so a project-mode leaf would mix its changes with them. Commit or stash them, switch the leaf to worktree mode, or set dirtyPolicy to head/snapshot.`,
    { details: { reason: 'needs_human', mode: 'project', dirtyCount: count, dirtyPaths: dirtyPaths.slice(0, 20) } },
  );
}

/**
 * True when the leaf's tree already ran in project mode: the leaf or any todo
 * of its tree has a leaf material baseline or a done leaf. Unknown state (no
 * data dir, unreadable store) counts as started so the gate never blocks a
 * tree it cannot reason about.
 *
 * @param {Record<string, any>} input
 * @returns {Promise<boolean>}
 */
async function hasProjectTreeStarted(input) {
  if (input.todo?.leafMaterial) return true;
  const dataDir = String(input.dataDir ?? '').trim();
  if (!dataDir) return true;
  try {
    // Light repository rows instead of the whole todo document: climb to the
    // root, then walk the tree; only open leaves need the full row (leafMaterial).
    const repo = getTodoRepository(dataDir);
    const ws = input.workspaceFolder;
    let current = await repo.getRow(ws, input.todoId);
    if (!current) return true;
    for (let guard = 0; guard < 64 && current?.parentId; guard += 1) {
      const parent = await repo.getRow(ws, String(current.parentId));
      if (!parent) break;
      current = parent;
    }
    const queue = [current];
    while (queue.length) {
      const row = /** @type {Record<string, any>} */ (queue.shift());
      if (Number(row.childCount) > 0) {
        let cursor;
        do {
          const page = await repo.listChildren(ws, String(row.id), { cursor, limit: 200 });
          queue.push(...page.rows);
          cursor = page.nextCursor || undefined;
        } while (cursor);
        continue;
      }
      if (row.status === 'done') return true;
      const detail = await repo.getDetail(ws, String(row.id));
      if (detail?.leafMaterial) return true;
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * True when this start reuses a per-leaf worktree that an EARLIER Watcher cycle
 * already ran in (a reject, a rerun, a parked leaf set ready again). The shared
 * tree worktree (`reuseActivePrepare`) and per-leaf tree worktrees have their
 * own refresh paths; a re-prepare inside the same cycle is not a retry.
 *
 * @param {Record<string, any>} record
 * @param {Record<string, any>} input
 * @returns {boolean}
 */
function isRetriedLeafWorktree(record, input) {
  if (input.skipFreshness === true || input.reuseActivePrepare === true) return false;
  if (record.creationState !== 'ready' || record.treeTodoId) return false;
  const cycleId = String(input.cycleId ?? '').trim();
  const cycles = Array.isArray(record.cycles) ? record.cycles : [];
  return Boolean(cycleId) && cycles.length > 0 && !cycles.includes(cycleId);
}

/**
 * After a target refresh moved the frozen base, a leaf material baseline still
 * pointing at the old base would make the review diff include every commit
 * that landed on HEAD meanwhile. Move such a baseline to the new base; any
 * other baseline (a previous sibling checkpoint) is left alone. Best-effort.
 *
 * @param {{ dataDir?: string, workspaceFolder: string, todoId: string, fromBase?: string, toBase?: string }} input
 * @returns {Promise<void>}
 */
async function rebaseLeafMaterialAfterRefresh(input) {
  const dataDir = String(input.dataDir ?? '').trim();
  if (!dataDir || !input.fromBase || !input.toBase) return;
  try {
    const todo = await getTodo(dataDir, input.workspaceFolder, input.todoId);
    const material = todo?.leafMaterial;
    if (!material || typeof material !== 'object' || material.mode !== 'worktree') return;
    const next = { ...material };
    let changed = false;
    for (const key of ['baseCommit', 'reviewRulesCommit']) {
      if (next[key] === input.fromBase) {
        next[key] = input.toBase;
        changed = true;
      }
    }
    if (!changed) return;
    await updateTodo(dataDir, input.workspaceFolder, input.todoId, { leafMaterial: next, expectedUpdatedAt: todo.updatedAt });
  } catch (error) {
    logDelegationEvent('workspace-watcher-worktree-leaf-material-rebase-failed', {}, { todoId: input.todoId, message: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * Re-verify a frozen record against Git without needing the layout config.
 *
 * @param {Record<string, any>} record
 * @returns {Record<string, any>}
 */
function verifyFrozenWorktreeRecord(record) {
  if (record.creationState !== 'ready') {
    throw new WorktreeError(
      WORKTREE_ERROR_CODES.CONFIG_INVALID,
      `Worktree for ${record.todoId} is still a creation reservation and no layout is configured; resume requires policy.worktree.`,
    );
  }
  const verification = verifyWorktreeRecord(record);
  if (verification.ok) return record;
  const code = verification.status === 'missing'
    ? WORKTREE_ERROR_CODES.MISSING
    : verification.status === 'owner_mismatch'
      ? WORKTREE_ERROR_CODES.OWNER_MISMATCH
      : verification.status === 'external_change'
        ? WORKTREE_ERROR_CODES.EXTERNAL_CHANGE
        : WORKTREE_ERROR_CODES.FOREIGN;
  throw new WorktreeError(code, verification.message, { details: { todoId: record.todoId, status: verification.status } });
}

/**
 * Mark a record `preparing`, run prepare, then `active`. On failure the record
 * falls back to `none`; the worktree itself is preserved for inspection.
 *
 * @param {Record<string, any>} record
 * @param {Record<string, any>} input
 * @param {{ dataDir?: string }} registryOptions
 * @returns {Promise<{ mode: 'worktree', executionFolder: string, record: Record<string, any> }>}
 */
async function materializeWorktree(record, input, registryOptions) {
  const updateState = typeof input?.deps?.updateWorktreeState === 'function'
    ? input.deps.updateWorktreeState
    : updateWorktreeState;
  updateState({
    todoId: record.todoId,
    registryOptions,
    executionState: 'preparing',
    cycleId: input.cycleId,
    chatId: input.chatId,
  });
  try {
    const layout = input.policy?.worktree || {};
    const shared = isSharedDepsEnabled(layout) && layout.root;
    // A store hit replaces the prepare command (usually `npm ci`); a miss runs
    // it and publishes the result for the next worktree with the same lock.
    const hit = shared
      ? await provisionSharedDeps({ worktreePath: record.worktreePath, config: layout, deps: input.deps })
      : { provisioned: false, reason: '' };
    // A reused worktree whose node_modules already matches its lockfile keeps
    // it: rerunning `npm ci` would replace the hardlinked tree with a full copy.
    const upToDate = shared && hit.reason === 'already_present' && hasCurrentInstalledDeps(record.worktreePath);
    if (!hit.provisioned && !upToDate) {
      await runWorktreePrepare({ record, config: layout, deps: input.deps || {} });
      if (shared) {
        writeInstalledDepsHash(record.worktreePath, hashLockfile(path.join(record.worktreePath, 'package-lock.json')));
        if (hit.reason !== 'already_present') {
          await publishSharedDeps({ worktreePath: record.worktreePath, config: layout, deps: input.deps });
        }
      }
    }
  } catch (error) {
    updateState({ todoId: record.todoId, registryOptions, executionState: 'none' });
    throw error;
  }
  const active = updateState({
    todoId: record.todoId,
    registryOptions,
    executionState: 'active',
    cycleId: input.cycleId,
    chatId: input.chatId,
  });
  return { mode: 'worktree', executionFolder: active.worktreePath, record: active };
}

/**
 * Readable one-line reason for a failed worktree preparation.
 *
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
export function describeWorktreePreparationError(error) {
  if (error instanceof WorktreeError) {
    return { code: error.code, message: error.message };
  }
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code || '') : '';
  return {
    code: code || 'WORKTREE_PREPARE_FAILED',
    message: error instanceof Error ? error.message : String(error),
  };
}
