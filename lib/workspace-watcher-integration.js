import { readTodoOperation, requireCurrentOperation, operationDigest, operationConflict } from './persist/todo-operation.js';
import { integrateGitResult, verifyMaterialization } from './integration/git-integrator.js';
import { runAutomaticIntegration, authorizeAutomaticIntegration } from './integration/auto-integrator.js';
/**
 * Worktree integration for a Workspace Watcher cycle (contract §8.3, §8.4,
 * §8.10, §9.1, S11–S14).
 *
 * On review PASS in worktree mode this module:
 *   1. builds the manual-integration diff (tracked + untracked) and writes the
 *      patch outside the worktree;
 *   2. stores a result record under the worktree registry, keyed by cycle id;
 *   3. marks the todo `integration.state = ready` while keeping `status = doing`.
 *
 * Review evidence semantics (`docs/todo-review-contract.md` §8.1-§8.3):
 *   - The result's `review` block is an artifact of ONE cycle. The caller passes
 *     a derived `reviewEvidence` (the cycle's independent PASS + satisfied
 *     verify, pinned to the reviewer/implementer attempt ids); this module never
 *     copies the live `todo.review` into the result.
 *   - `integration.reviewOutcome` written on the todo pointer by
 *     `markTodoIntegrationPointer` is historical artifact metadata copied from
 *     `result.review.outcome`; it is NOT the server-owned `todo.review` state and
 *     never overwrites it.
 *
 * Human flow (contract §8.4): `prepare` writes the result and moves the todo to
 * `integration.state = ready` while `status` stays `doing`; `confirm` sets
 * `status = done` and `integration.state = integrated`; `reject` returns the
 * todo to `ready` with the worktree preserved. `confirm`/`merge` are not a review
 * acceptance — they neither create a review `passed` nor a `manual` state.
 *
 * A human then confirms (todo `done`, siblings unblocked) or rejects (todo back
 * to `ready`, worktree preserved). Nothing here commits, merges or removes a
 * worktree; cleanup goes through `removeWorktree` and its discard guard.
 */

import { createHash } from 'node:crypto';
import { recordOperatorEventSafe } from './persist/operator-journal-persist.js';
import { cleanupIntegratedTreeWorktree } from './worktree-tree-leaf.js';
import { logDelegationEvent } from './delegation-log.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writePatchScopeAsync, writePatchConflicts } from './worktree/patch-scope.ts';
import { getWorktreeRecord, mutateWorktreeRegistry, readWorktreeRegistryShared } from './persist/worktree-registry-persist.js';
import { addTodo, getTodo, listTodos, updateTodo } from './persist/todos-store.js';
import { writeTextAtomic } from './persist/atomic-write.js';
import { applyWorktreeExecutionPatchAsync, collectWorktreeExecutionDiffAsync } from './worktree/git-worktree.ts';
import { createWorktreeResult, worktreeResultPatchPath } from './worktree/worktree-result.ts';
import { readDelegationMaterialRevision, readDelegationMaterialRevisionAsync } from './delegation-material-revision.js';
import { isTodoAwaitingIntegration, TODO_INTEGRATION_MAX_REPO_PROOFS } from './todo-integration-state.js';
import { getWorkspaceWatcher, getWorkspaceWatcherActiveCycles, loadWorkspaceWatchers, mutateWorkspaceWatcherRow, appendWorkspaceWatcherDecision, appendWorkspaceWatcherDecisionEntries } from './persist/workspace-watchers-persist.js';
import { evaluateReviewGate, resolveReviewGateMode } from './workspace-watcher-review-gate.js';
import { isLiveWorktreeRecord } from './todo-worktree-manual.js';
import {
  buildAutoTreeIntegrationCycleId,
  buildTreeLeavesReviewEvidence,
  evaluateTreeLeafReviews,
  isAutoTreeIntegrationCycleId,
  isTreeLeavesDerivedResult,
} from './workspace-watcher-tree-integration.js';
import { getIntegrationLock, releaseSingleIntegrationLock } from './integration-lock.js';
import { resolveTodoChats } from './todo-source-chat.js';
import { collectTodoSubtreeIds } from './todo-tree.js';
import { NO_PUSH_DESTRUCTIVE_BLOCK } from './prompts/index.js';
import { createProofRepositoryLookup, deriveCommittedTodoIntegrationProof, deriveSimpleTodoIntegrationProof, findUnintegratedWorktreeChanges, fingerprintTodoMaterial, todoRepositoryMatches, verifyTodoIntegrationProof } from './todo-integration-proof.js';
import { describeWorkspaceRepository, listWorkspaceRepoFolders, resolveWorkspaceRepoFolder } from './todo-integration-repo.js';
import { loadSettings } from './persist/settings.js';
import { resolveCommitAsync, runGitAsync } from './worktree/git-worktree.ts';
import { createPostIntegrator } from './integration/post-integrate.js';
import { blockNewStarts, unblockNewStarts, getActiveCycleCount, releaseStalePostIntegrateBlock, setPostIntegrateRestartPending } from './workspace-watcher-runtime.js';
import { spawn } from 'node:child_process';
import { publishNotification } from './notifications/notification-store.ts';
import { msg } from './messages.js';
import { broadcastWorkspaceWatcherChanged } from './workspace-watcher-live.js';
import {
  GIT_BRANCH_MERGE_MODE,
  buildGitBranchMergePrompt,
  preflightGitBranchMerge,
  verifyGitBranchMerge,
} from './worktree-merge.js';

export const INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS = NO_PUSH_DESTRUCTIVE_BLOCK;
export const INTEGRATION_GUARD_CHANGE_IN_HEAD = 'Do not confirm when the change is not in HEAD.';

export { isTodoAwaitingIntegration };

/**
 * @param {unknown} value
 * @returns {string}
 */
function readString(value) {
  return String(value ?? '').trim();
}

/**
 * @param {string} dataDir
 * @param {string} todoId
 * @returns {Record<string, any> | null}
 */
export function getWorktreeIntegrationRecord(todoId, dataDir) {
  return getWorktreeRecord(todoId, dataDir ? { dataDir } : {});
}

/**
 * Detect a leaf that works inside a worktree shared by its tree (`t-<root>`)
 * instead of owning one. Such a leaf never gets its own integration result: its
 * work waits in the tree worktree until the root is integrated, so the cycle
 * close must treat a review PASS as done rather than `cycle_incomplete`.
 *
 * @param {{ workspaceFolder: string, dataDir?: string, todoId: string, items?: Record<string, any>[] }} input
 * @returns {Promise<{ rootId: string, record: Record<string, any> } | null>}
 */
export async function resolveTreeWorktreeLeaf(input) {
  const todoId = readString(input.todoId);
  if (!todoId) return null;
  const isActive = (record) => Boolean(
    record
    && isLiveWorktreeRecord(record)
    && record.creationState === 'ready'
    && record.executionState === 'active',
  );
  // A tree record whose root was already prepared for integration (closed with
  // `integrationState: ready`) still holds the leaf's work: the leaf PASS must
  // close it as done instead of `cycle_incomplete`, or the Watcher reruns it.
  const isTreeHolder = (record) => isActive(record) || Boolean(
    record
    && isLiveWorktreeRecord(record)
    && record.creationState === 'ready'
    && record.executionState === 'execution_closed'
    && record.integrationState === 'ready',
  );
  try {
    // A leaf with a live worktree of its own is integrated per leaf.
    if (isActive(getWorktreeIntegrationRecord(todoId, input.dataDir))) return null;
    // Climb the ancestors row by row; a caller that already holds the items passes them.
    const byId = Array.isArray(input.items) ? new Map(input.items.map((row) => [readString(row?.id), row])) : null;
    const readRow = async (id) => (id ? (byId ? byId.get(id) || null : (await getTodo(input.dataDir, input.workspaceFolder, id)) || null) : null);
    const visited = new Set([todoId]);
    let current = await readRow(readString((await readRow(todoId))?.parentId));
    while (current && !visited.has(readString(current.id))) {
      const id = readString(current.id);
      visited.add(id);
      const record = getWorktreeIntegrationRecord(id, input.dataDir);
      if (isTreeHolder(record)) return { rootId: id, record };
      current = await readRow(readString(current.parentId));
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Close a tree-worktree leaf after a verified cycle: the leaf becomes `done`
 * (its work stays in the tree worktree for root-level integration) and the
 * claim is released. Idempotent for an already-done leaf.
 *
 * @param {{ workspaceFolder: string, dataDir?: string, todoId: string, rootId: string, cycleId?: string, now?: string }} input
 * @returns {Promise<boolean>}
 */
export async function markTreeWorktreeLeafDone(input) {
  const todoId = readString(input.todoId);
  try {
    const current = (await getTodo(input.dataDir, input.workspaceFolder, todoId)) || null;
    if (!current) return false;
    if (readString(current.status) === 'done') return true;
    await updateTodo(input.dataDir, input.workspaceFolder, todoId, {
      status: 'done',
      strictStatus: true,
      claimedByChatId: null,
      claimedAt: null,
      expectedUpdatedAt: current.updatedAt,
      appendChangelog: {
        kind: 'note',
        text: `Waiting for tree integration: work stays in the shared tree worktree of ${readString(input.rootId).slice(0, 8)} until the root is integrated.`,
      },
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the immutable result payload for one cycle. Read-only for the worktree;
 * the only side effect is writing the patch artifact.
 *
 * @param {{
 *   todoId: string,
 *   cycleId: string,
 *   workspaceFolder?: string,
 *   dataDir: string,
 *   record: Record<string, any>,
 *   outcome?: string,
 *   reportedOutcome?: string,
 *   reviewOutcome?: string,
 *   reviewVerified?: boolean,
 *   reviewEvidence?: Record<string, any>,
 *   testOutcome?: string,
 *   testEvidence?: string,
 *   now?: string,
 *   deps?: Record<string, any>,
 * }} input
 * @returns {Promise<Record<string, any>>}
 */
export async function prepareWorktreeIntegrationResult(input) {
  return buildWorktreeIntegrationResult(input, await collectWorktreeIntegrationDiff(input));
}

/**
 * Collect the worktree diff without blocking the event loop. Split from
 * {@link buildWorktreeIntegrationResult} so callers that must stay inside a
 * synchronous lock can collect first and build under the lock.
 *
 * @param {{ record: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<Record<string, any>>}
 */
export async function collectWorktreeIntegrationDiff(input) {
  const record = input.record;
  const collect = typeof input?.deps?.collectWorktreeExecutionDiff === 'function'
    ? input.deps.collectWorktreeExecutionDiff
    : collectWorktreeExecutionDiffAsync;
  const diff = await collect({ worktreePath: record.worktreePath, baseCommit: record.baseCommit });
  if (readString(record.materialRevision)) return diff;
  // Collect the fallback before entering the synchronous cycle-close lock.
  return { ...diff, fallbackRevision: await readDelegationMaterialRevisionAsync(record.worktreePath) };
}

/**
 * Persist the patch and build the integration result from a collected diff.
 *
 * @param {Record<string, any>} input same shape as {@link prepareWorktreeIntegrationResult}
 * @param {Record<string, any>} diff result of {@link collectWorktreeIntegrationDiff}
 * @returns {Record<string, any>}
 */
export function buildWorktreeIntegrationResult(input, diff) {
  const record = input.record;
  const patchPath = worktreeResultPatchPath(input.dataDir, input.todoId, input.cycleId);
  const patch = String(diff.patch ?? '');
  writeTextAtomic(patchPath, patch);
  const materialRevision = readString(record.materialRevision)
    || (diff.fallbackRevision ?? readDelegationMaterialRevision(record.worktreePath));
  // The review evidence is an artifact of THIS cycle (`docs/todo-review-contract.md`
  // §8.1-§8.2): the caller passes the derived `reviewEvidence`, and the result
  // records the concrete reviewer/implementer attempt ids. There is no default
  // PASS — a missing/unsatisfied review stays `unknown` and `verified:false`.
  const evidence = input.reviewEvidence && typeof input.reviewEvidence === 'object'
    ? input.reviewEvidence
    : null;
  const reviewOutcome = readString(input.reviewOutcome)
    || readString(evidence?.outcome)
    || readString(input.outcome)
    || 'unknown';
  return createWorktreeResult({
    cycleId: input.cycleId,
    todoId: input.todoId,
    baseCommit: record.baseCommit,
    headCommit: readString(record.headCommit) || record.baseCommit,
    branch: record.branch,
    worktreePath: record.worktreePath,
    materialRevision,
    patchPath,
    patchSha256: createHash('sha256').update(patch, 'utf8').digest('hex'),
    patchBytes: Buffer.byteLength(patch, 'utf8'),
    changedFiles: diff.changedFiles,
    diffStat: diff.diffStat,
    review: {
      outcome: reviewOutcome,
      reportedOutcome: readString(input.reportedOutcome)
        || readString(evidence?.reportedOutcome)
        || readString(input.outcome),
      // When a derived evidence Record<string, any> is present it owns `verified`; the flat
      // boolean remains the manual-integration input.
      verified: evidence ? evidence.verified === true : input.reviewVerified === true,
      delegationId: readString(evidence?.delegationId),
      attemptId: readString(evidence?.attemptId),
      implementerAttemptId: readString(evidence?.implementerAttemptId),
      reviewerCount: Number.isInteger(evidence?.reviewerCount) ? evidence.reviewerCount : 0,
      independence: readString(evidence?.independence),
      stateReason: readString(evidence?.stateReason),
      // Only a derived review (a shared-tree root built from its leaves) carries it.
      ...(evidence?.derivedFrom ? { derivedFrom: evidence.derivedFrom } : {}),
    },
    test: {
      outcome: readString(input.testOutcome) || 'unknown',
      evidence: readString(input.testEvidence),
    },
    outcome: readString(input.outcome) || 'unknown',
    recordedAt: input.now,
  });
}

/**
 * True when the todo carries an integration decision (`integrated` with a proof
 * or a no-code confirmation) that belongs to its CURRENT material and execution.
 * The material fingerprint includes the execution attempt, so a todo reopened
 * for a new Watcher claim no longer counts as decided and may record a new
 * result. Legacy evidence without a fingerprint counts as current.
 *
 * @param {Record<string, any> | null | undefined} todo
 * @returns {boolean}
 */
export function hasCurrentTodoIntegrationDecision(todo) {
  const integration = todo?.integration;
  if (!integration || readString(integration.state) !== 'integrated') return false;
  const fingerprint = fingerprintTodoMaterial(todo);
  const evidence = integration.evidence;
  if (evidence && typeof evidence === 'object') {
    const stored = readString(evidence.todoMaterialFingerprint);
    return !stored || stored === fingerprint;
  }
  return readString(integration.changeScope) === 'none'
    && readString(integration.noCodeMaterialFingerprint) === fingerprint;
}

/**
 * Store a result and mark the todo integration-ready in one locked registry
 * transaction. Idempotent by `(cycleId, resultHash)`: a repeated report writes
 * nothing and returns the stored record.
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   cycleId: string,
 *   result: Record<string, any>,
 *   dataDir?: string,
 *   registryOptions?: Record<string, any>,
 *   preserveStatus?: boolean,
 *   allowDone?: boolean,
 *   now?: string,
 * }} input
 * @returns {Promise<{ ok: boolean, changed: boolean, record?: Record<string, any>, result?: Record<string, any>, reason?: string }>}
 */
export async function markTodoIntegrationReady(input) {
  const now = readString(input.now) || new Date().toISOString();
  const registryOptions = input.registryOptions || (input.dataDir ? { dataDir: input.dataDir } : {});
  // Defensive review gate (contract §2.1b): the cycle close already refuses,
  // this keeps a direct caller from producing a result without a code review.
  if (input.workspaceFolder) {
    try {
      const watcher = getWorkspaceWatcher(input.workspaceFolder, input.dataDir ? { dataDir: input.dataDir } : {});
      if (resolveReviewGateMode(watcher?.policy) === 'enforce') {
        const doc = await listTodos(input.dataDir, input.workspaceFolder);
        const todo = (Array.isArray(doc?.items) ? doc.items : [])
          .find((row) => String(row?.id || '') === String(input.todoId)) || null;
        // A shared-tree root has no review of its own: its derived result is
        // gated on every leaf it was derived from instead.
        const gateTodos = todo && isTreeLeavesDerivedResult(input.result)
          ? (input.result.review.derivedFrom.leafIds || []).map((leafId) => (Array.isArray(doc?.items) ? doc.items : [])
            .find((row) => String(row?.id || '') === String(leafId)) || null)
          : [todo];
        if (todo && (!gateTodos.length || gateTodos.some((row) => !row || !evaluateReviewGate({ todo: row, policy: watcher.policy, items: Array.isArray(doc?.items) ? doc.items : undefined }).satisfied))) {
          return { ok: false, changed: false, reason: 'review_missing' };
        }
      }
    } catch {
      // A read failure must not turn an off/warn workspace into a refusal.
    }
  }
  if (input.preserveStatus) {
    const current = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
    if (!current) return { ok: false, changed: false, reason: 'not_found' };
    if ((current.status === 'done' && input.allowDone !== true)
      || current.integration?.evidence || current.integration?.state === 'integrated') {
      return { ok: false, changed: false, reason: 'already_integrated' };
    }
  } else {
    // The cycle-close path forces `doing` and replaces the pointer, which would
    // drop a confirmation recorded while the cycle was still running (a late
    // `cycle_success` after `confirm`). A decision on the current execution wins.
    const current = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
    if (current && hasCurrentTodoIntegrationDecision(current)) {
      return { ok: false, changed: false, reason: 'already_integrated' };
    }
  }
  let outcome = null;
  mutateWorktreeRegistry((doc) => {
    const record = doc.items[input.todoId];
    if (!record) {
      outcome = { ok: false, reason: 'record_missing' };
      return { changed: false };
    }
    const existing = record.results?.[input.cycleId] || null;
    const changed = !existing || existing.resultHash !== input.result.resultHash;
    if (changed) {
      record.results = { ...(record.results || {}), [input.cycleId]: input.result };
    }
    record.executionState = 'execution_closed';
    record.integrationState = 'ready';
    record.integration = {
      readyAt: record.integration?.readyAt || now,
      integratedAt: record.integration?.integratedAt || null,
      rejectedAt: record.integration?.rejectedAt || null,
      reason: '',
    };
    record.updatedAt = now;
    outcome = {
      ok: true,
      changed,
      record,
      result: record.results[input.cycleId],
    };
    return { result: outcome, changed: true };
  }, registryOptions);
  if (!outcome?.ok) return outcome || { ok: false, reason: 'record_missing' };
  await markTodoIntegrationPointer({
    preserveStatus: input.preserveStatus,
    todoId: input.todoId,
    workspaceFolder: input.workspaceFolder,
    dataDir: input.dataDir,
    integration: {
      state: 'ready',
      cycleId: input.cycleId,
      resultPath: input.result.patchPath,
      baseCommit: input.result.baseCommit,
      branch: input.result.branch,
      worktreePath: input.result.worktreePath,
      materialRevision: input.result.materialRevision,
      // Historical artifact metadata: copied from the result's own review block,
      // never from the server-owned `todo.review` (`docs/todo-review-contract.md`
      // §8.3). `reviewOutcome: 'manual'` on a manual integration is not a human
      // review acceptance.
      reviewOutcome: input.result.review?.outcome || '',
      testOutcome: input.result.test?.outcome || '',
      changedFiles: (input.result.changedFiles || []).map((entry) => entry.path),
      recordedAt: input.result.recordedAt,
      updatedAt: now,
    },
  });
  if (outcome.changed && input.workspaceFolder) {
    recordOperatorEventSafe(input.workspaceFolder, 'integration_ready', `integration_ready: leaf ${input.todoId}, result awaits integration`, input.dataDir ? { dataDir: input.dataDir } : {});
  }
  return outcome;
}

/**
 * Write the operator-facing integration pointer on the todo. The status is
 * forced back to `doing` on cycle close. Manual preparation preserves status,
 * except that a queued leaf (`ready`/`idea`) moves to `doing`.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, integration: Record<string, any>, preserveStatus?: boolean }} input
 * @returns {Promise<Record<string, any> | null>}
 */
export async function markTodoIntegrationPointer(input) {
  let forceDoing = !input.preserveStatus;
  if (input.preserveStatus) {
    // An awaiting result must never sit on a queued leaf (`ready`/`idea`): the
    // Watcher skips awaiting leaves and nothing else would ever pick it up.
    // `done` (and a container's derived status) is still preserved.
    try {
      const items = (await listTodos(input.dataDir, input.workspaceFolder)).items || [];
      const current = items.find((row) => String(row?.id || '') === String(input.todoId));
      const isLeaf = !items.some((row) => String(row?.parentId || '') === String(input.todoId));
      forceDoing = Boolean(current && isLeaf && ['ready', 'idea'].includes(String(current.status || '')));
    } catch {
      forceDoing = false;
    }
  }
  const doc = await updateTodo(input.dataDir, input.workspaceFolder, input.todoId, {
    ...(forceDoing ? { status: 'doing', strictStatus: true } : {}),
    integration: input.integration,
  });
  return doc.items.find((row) => String(row.id) === input.todoId) || null;
}

/**
 * Resolve the integration target of a request that may name any node of a tree.
 * The worktree record and the operator-facing `integration` pointer both live on
 * the todo that owns the record, and the keying differs by start path: a
 * Watcher cycle keys the claimed LEAF, a manual Todo start keys the tree ROOT.
 * Walking from the requested node up to the root finds either one without
 * guessing, so a subtask row or a `done` container address the same target.
 *
 * @param {string} dataDir
 * @param {string} workspaceFolder
 * @param {string} todoId
 * @param {{ items?: Record<string, any>[], registry?: Record<string, Record<string, any>> } | null} [preloaded] Already loaded todos / registry (list payloads resolve many nodes).
 * @returns {Promise<{ targetId: string, target: Record<string, any>, items: Record<string, any>[] } | null>}
 */
export async function readIntegrationTarget(dataDir, workspaceFolder, todoId, preloaded = null) {
  const id = readString(todoId);
  if (!id) return null;
  let items;
  if (Array.isArray(preloaded?.items)) {
    items = preloaded.items;
  } else {
    try {
      items = (await listTodos(dataDir, workspaceFolder)).items;
    } catch {
      return null;
    }
  }
  return resolveIntegrationTargetFromItems(dataDir, id, items, preloaded?.registry);
}

const integrationItemsIndexCache = new WeakMap();

/**
 * Pure part of {@link readIntegrationTarget}: the target of `todoId` inside an already loaded todo
 * list. Synchronous so list payloads and batch eligibility resolve many nodes without awaiting.
 *
 * @param {string | undefined} dataDir
 * @param {string} todoId
 * @param {Record<string, any>[]} items
 * @param {Record<string, Record<string, any>> | null} [preloadedRegistry]
 * @returns {{ targetId: string, target: Record<string, any>, items: Record<string, any>[] } | null}
 */
export function resolveIntegrationTargetFromItems(dataDir, todoId, items, preloadedRegistry = null) {
  const id = readString(todoId);
  if (!id) return null;
  const list = Array.isArray(items) ? items : [];
  // The index is cached per list object (list payloads resolve many nodes against one array). Every
  // lookup is re-validated against the live array, so in-place edits (replaced row, changed id, same
  // length) never serve a stale row; a failed validation or a miss rebuilds the index once.
  const buildIndex = () => {
    const index = new Map();
    list.forEach((row, i) => index.set(String(row?.id || ''), i));
    if (Array.isArray(items)) integrationItemsIndexCache.set(list, index);
    return index;
  };
  let index = Array.isArray(items) ? integrationItemsIndexCache.get(list) : null;
  let rebuilt = !index;
  if (!index) index = buildIndex();
  const lookup = (key) => {
    for (;;) {
      const at = index.get(key);
      if (at !== undefined && String(list[at]?.id || '') === key) return list[at];
      if (rebuilt) return undefined;
      index = buildIndex();
      rebuilt = true;
    }
  };
  const requested = lookup(id);
  if (!requested) return null;
  let registry = {};
  if (preloadedRegistry && typeof preloadedRegistry === 'object') {
    registry = preloadedRegistry;
  } else {
    try {
      registry = readWorktreeRegistryShared({ dataDir })?.items || {};
    } catch {
      registry = {};
    }
  }
  return resolveIndexedIntegrationTarget(requested, list, registry, lookup);
}

/**
 * Walk the same owner chain for mutable lists and immutable batch snapshots.
 * @param {Record<string, any>} requested
 * @param {Record<string, any>[]} list
 * @param {Record<string, Record<string, any>>} registry
 * @param {(id: string) => Record<string, any> | undefined} lookup
 */
export function resolveIndexedIntegrationTarget(requested, list, registry, lookup) {
  const seen = new Set();
  let current = requested;
  while (current && !seen.has(String(current.id))) {
    const currentId = String(current.id);
    seen.add(currentId);
    if (isLiveWorktreeRecord(registry[currentId])) return { targetId: currentId, target: current, items: list };
    const parentId = readString(current.parentId);
    current = parentId ? lookup(parentId) : null;
  }
  // No live record anywhere up the chain: answer for the requested node so the
  // caller reports the honest `no_worktree` refusal.
  return { targetId: readString(requested.id), target: requested, items: list };
}

/**
 * Conflicted paths reported by a failed guilty apply. Empty means "unknown".
 *
 * @param {unknown} error
 * @returns {string[]}
 */
function readErrorConflicts(error) {
  const list = error && typeof error === 'object' && 'details' in error ? error.details?.conflicts : null;
  return Array.isArray(list) ? list.map(readString).filter(Boolean) : [];
}

/** Synthetic cycle id prefix of a result recorded by {@link prepareManualTodoIntegration}. */
export const MANUAL_INTEGRATION_CYCLE_PREFIX = 'manual-';

/**
 * True for a `done` todo whose awaiting result was prepared by hand (manual
 * prepare of a tree closed without integration). Such a result carries no cycle
 * review and is meant for a human decision, so automatic integration leaves it
 * alone. A `done` leaf whose result came from a Watcher cycle close (the leaf
 * was closed by `todo_update` after PASS) stays eligible.
 *
 * @param {Record<string, any> | null | undefined} todo
 * @returns {boolean}
 */
export function isManuallyPreparedDoneTodo(todo) {
  return readString(todo?.status) === 'done'
    && readString(todo?.integration?.cycleId).startsWith(MANUAL_INTEGRATION_CYCLE_PREFIX);
}

/**
 * The first live (non plan-only) Watcher cycle whose claimed todo lies inside
 * the subtree of `rootId` (inclusive). Best-effort: a read failure is "none".
 *
 * @param {{ workspaceFolder: string, dataDir?: string, items: Record<string, any>[], rootId: string }} input
 * @returns {{ cycleId: string, todoId: string } | null}
 */
function findWatcherCycleInSubtree(input) {
  try {
    const row = getWorkspaceWatcher(input.workspaceFolder, input.dataDir ? { dataDir: input.dataDir } : {});
    const cycles = getWorkspaceWatcherActiveCycles(row);
    if (!cycles.length) return null;
    const subtree = new Set(collectTodoSubtreeIds(input.items, input.rootId));
    for (const cycle of cycles) {
      if (cycle?.planOnly === true) continue;
      const todoId = (Array.isArray(cycle?.todoIds) ? cycle.todoIds : []).map(readString).find((id) => subtree.has(id));
      if (todoId) return { cycleId: readString(cycle.cycleId), todoId };
    }
  } catch {
    // An unreadable watcher row must not block a human prepare.
  }
  return null;
}

/**
 * Prepare (build the diff and mark) a manually started ROOT worktree for human
 * integration. Unlike the Watcher path there is no review/report step, so the
 * recorded evidence is honest: `outcome:'manual'`, `review.verified:false`,
 * `test.outcome:'unknown'`. The synthetic cycle id is stable per root chat, so
 * a repeated prepare is idempotent; the diff accumulates every leaf sibling of
 * the tree.
 *
 * Any node of the tree may be named: the action resolves the ROOT itself, so a
 * subtask row or a `done` root (a tree closed without integration) works too.
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   dataDir?: string,
 *   now?: string,
 *   deps?: Record<string, any>,
 * }} input
 * @returns {Promise<{ ok: boolean, changed?: boolean, reason?: string, detail?: string, targetId?: string, result?: Record<string, any>, item?: Record<string, any> | null }>}
 */
export async function prepareManualTodoIntegration(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  const resolved = await readIntegrationTarget(dataDir, workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  const { targetId, target: targetTodo } = resolved;
  // Never overwrite an existing integration decision.
  const requested = resolved.items.find((row) => String(row.id) === readString(input.todoId));
  const rows = [requested, targetTodo];
  if (rows.some((row) => row?.integration?.evidence || row?.integration?.state === 'integrated')) {
    return { ok: false, reason: 'already_integrated', targetId };
  }
  const record = getWorktreeIntegrationRecord(targetId, dataDir);
  const liveWorktree = isLiveWorktreeRecord(record);
  // A tree already closed as `done` is reopened for integration only when its worktree still
  // holds unintegrated work (closed without integration). Status is preserved, so it never
  // re-enters the ready queue; without a live worktree a done task counts as finished.
  if (rows.some((row) => row?.status === 'done') && !liveWorktree) return { ok: false, reason: 'already_integrated', targetId };
  // Only the ROOT's status at the start decides: it is the row that gets marked, so a root that is
  // closed concurrently during the asynchronous diff below is still refused.
  const doneAtStart = targetTodo?.status === 'done';
  if (!liveWorktree) return { ok: false, reason: 'no_worktree' };
  if (record.executionState === 'preparing') return { ok: false, reason: 'busy' };
  // A live Watcher cycle still executes inside this worktree (its leaf is the
  // target or a descendant of it). Preparing now would close the execution
  // record under the running cycle, so its PASS could not close the leaf and
  // the Watcher would rerun it. The cycle close records the result itself.
  const runningCycle = findWatcherCycleInSubtree({ workspaceFolder, dataDir, items: resolved.items, rootId: targetId });
  if (runningCycle) {
    return {
      ok: false,
      reason: 'busy',
      targetId,
      detail: `watcher_cycle_active: cycle ${runningCycle.cycleId.slice(0, 8)} is still working on ${runningCycle.todoId.slice(0, 8)} in this worktree; the cycle close records the integration result.`,
    };
  }
  const chatId = readString(targetTodo.chatId) || readString(targetTodo.orchestratorChatId);
  const cycleId = `${MANUAL_INTEGRATION_CYCLE_PREFIX}${chatId || targetId}`;
  const result = await prepareWorktreeIntegrationResult({
    todoId: targetId,
    cycleId,
    workspaceFolder,
    dataDir,
    record,
    outcome: 'manual',
    reportedOutcome: '',
    reviewOutcome: 'manual',
    reviewVerified: false,
    testOutcome: 'unknown',
    testEvidence: '',
    now: input.now,
    deps: input.deps,
  });
  const marked = await markTodoIntegrationReady({
    preserveStatus: true,
    // Only a task that was done when the request started may be marked; one completed
    // concurrently during the asynchronous diff is still refused.
    allowDone: doneAtStart,
    todoId: targetId,
    workspaceFolder,
    cycleId,
    result,
    dataDir,
    now: input.now,
  });
  if (!marked.ok) return { ok: false, reason: marked.reason || 'record_missing' };
  return {
    ok: true,
    changed: marked.changed === true,
    targetId,
    result,
    item: await readTodo(dataDir, workspaceFolder, targetId),
  };
}

/** Decision kind recorded when the Watcher tick prepares a shared-tree root. */
export const TREE_INTEGRATION_PREPARED_DECISION = 'tree_integration_prepared';

/**
 * Watcher-tick preparation of shared-tree worktree roots (report c02f6a32:
 * "trees never integrate"). A root that owns a live tree worktree record, whose
 * leaves are all `done` with a passed, verified code review, is prepared like a
 * manual prepare (diff of the whole tree, `integration.state = ready`, status
 * preserved) but with review evidence DERIVED from the leaves
 * (`review.derivedFrom = { kind: 'tree_leaves', leafIds }`) and a non-manual
 * cycle id (`auto-tree-<rootId>-<ts>`), so the normal automatic integration
 * path of the same tick picks it up with all its gates.
 *
 * Nothing happens unless `policy.autoIntegrate` is true and the row is neither
 * paused nor stopped. A root is left alone when any leaf lacks a verified PASS
 * (the triage signal `tree_done_unintegrated` keeps the reason), when a Watcher
 * cycle still claims the root or a descendant, when the tree uses per-leaf
 * worktrees, or when the root already carries an integration pointer (awaiting,
 * integrated or rejected: a rejected root waits for a human).
 *
 * @param {{ workspaceFolder?: string, dataDir?: string, policy?: Record<string, any>, now?: string, deps?: Record<string, any> }} [input]
 * @returns {Promise<{ prepared: Array<{ rootId: string, cycleId: string, leafIds: string[] }>, skipped: Array<{ rootId: string, reason: string, blockers?: Array<{ todoId: string, reason: string }>, detail?: string }> }>}
 */
export async function prepareAutomaticTreeIntegrations(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  /** @type {{ prepared: Array<{ rootId: string, cycleId: string, leafIds: string[] }>, skipped: Array<Record<string, any>> }} */
  const out = { prepared: [], skipped: [] };
  if (input.policy?.autoIntegrate !== true || !workspaceFolder) return /** @type {any} */ (out);
  const options = dataDir ? { dataDir } : {};
  const row = getWorkspaceWatcher(workspaceFolder, options);
  if (row?.paused || readString(row?.stopReason)) return /** @type {any} */ (out);
  // One whole-document read per pass, reused for the post-diff re-check.
  const readTreeItems = async () => /** @type {Record<string, any>[]} */ ((await listTodos(dataDir, workspaceFolder))?.items || []);
  let items;
  let registry;
  try {
    items = await readTreeItems();
    registry = readWorktreeRegistryShared(options)?.items || {};
  } catch {
    return /** @type {any} */ (out);
  }
  const parents = new Set(items.map((item) => readString(item?.parentId)).filter(Boolean));
  // Trees whose leaves own per-leaf worktrees integrate leaf by leaf instead.
  const perLeafTrees = new Set(Object.values(registry).map((record) => readString(record?.treeTodoId)).filter(Boolean));
  for (const root of items) {
    const rootId = readString(root?.id);
    if (!rootId || !parents.has(rootId)) continue;
    const record = registry[rootId];
    if (!isLiveWorktreeRecord(record) || record.creationState !== 'ready') continue;
    // Already awaiting, integrated or rejected: the automatic path (or a human) owns it.
    if (readString(root.integration?.state) || root.integration?.evidence
      || ['ready', 'integrated', 'rejected'].includes(readString(record.integrationState))) continue;
    const skip = (reason, extra = {}) => { out.skipped.push({ rootId, reason, ...extra }); };
    if (perLeafTrees.has(rootId)) { skip('per_leaf_worktree_tree'); continue; }
    if (!['active', 'execution_closed'].includes(readString(record.executionState))) { skip('busy'); continue; }
    const evaluation = evaluateTreeLeafReviews(items, rootId);
    if (!evaluation.eligible) { skip(evaluation.reason, { blockers: evaluation.blockers.slice(0, 20) }); continue; }
    const ownWorktreeLeaf = evaluation.leafIds.find((leafId) => isLiveWorktreeRecord(registry[leafId]));
    if (ownWorktreeLeaf) { skip('leaf_owns_worktree', { detail: ownWorktreeLeaf }); continue; }
    // Same rule as the manual prepare: never close the tree record under a running cycle.
    const runningCycle = findWatcherCycleInSubtree({ workspaceFolder, dataDir, items, rootId });
    if (runningCycle) { skip('watcher_cycle_active', { detail: `${runningCycle.cycleId}:${runningCycle.todoId}` }); continue; }
    let diff;
    try {
      diff = await collectWorktreeIntegrationDiff({ record, deps: input.deps });
    } catch (error) {
      skip('diff_failed', { detail: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!String(diff?.patch ?? '')) { skip('empty_patch'); continue; }
    // The diff yielded: re-check the tree and the cycles against the live state.
    let fresh;
    try {
      fresh = await readTreeItems();
    } catch {
      continue;
    }
    const freshRoot = fresh.find((item) => readString(item?.id) === rootId);
    const freshEvaluation = evaluateTreeLeafReviews(fresh, rootId);
    if (!freshRoot || readString(freshRoot.integration?.state) || !freshEvaluation.eligible
      || freshEvaluation.leafIds.join(',') !== evaluation.leafIds.join(',')) { skip('tree_changed'); continue; }
    const lateCycle = findWatcherCycleInSubtree({ workspaceFolder, dataDir, items: fresh, rootId });
    if (lateCycle) { skip('watcher_cycle_active', { detail: `${lateCycle.cycleId}:${lateCycle.todoId}` }); continue; }
    const now = readString(input.now) || new Date().toISOString();
    const cycleId = buildAutoTreeIntegrationCycleId(rootId, now);
    const reviewEvidence = buildTreeLeavesReviewEvidence(freshEvaluation);
    const result = buildWorktreeIntegrationResult({
      todoId: rootId,
      cycleId,
      workspaceFolder,
      dataDir,
      record,
      outcome: 'success',
      reportedOutcome: '',
      reviewEvidence,
      testOutcome: 'unknown',
      testEvidence: `Workspace Watcher tree preparation; review derived from ${freshEvaluation.leafIds.length} leaf review(s)`,
      now,
      deps: input.deps,
    }, diff);
    const marked = await markTodoIntegrationReady({
      preserveStatus: true,
      allowDone: readString(freshRoot.status) === 'done',
      todoId: rootId,
      workspaceFolder,
      cycleId,
      result,
      dataDir,
      now,
    });
    if (!marked.ok) { skip(marked.reason || 'record_missing'); continue; }
    const leafList = freshEvaluation.leafIds.map((id) => id.slice(0, 8)).join(', ');
    try {
      const current = await readTodo(dataDir, workspaceFolder, rootId);
      if (current) {
        await updateTodo(dataDir, workspaceFolder, rootId, {
          expectedUpdatedAt: current.updatedAt,
          appendChangelog: {
            kind: 'note',
            text: `Tree integration prepared by the Workspace Watcher (${cycleId}): every leaf is done with a passed, verified code review. The root review is derived from leaves ${leafList}; automatic integration follows.`,
          },
        });
      }
    } catch {
      // The changelog note is informational; the prepared result stands.
    }
    if (row) {
      appendWorkspaceWatcherDecision(workspaceFolder, {
        kind: TREE_INTEGRATION_PREPARED_DECISION,
        reason: `tree root ${rootId.slice(0, 8)} prepared for automatic integration; review derived from leaves ${leafList}`,
        at: now,
        nextTodoId: rootId,
      }, options);
    }
    out.prepared.push({ rootId, cycleId, leafIds: freshEvaluation.leafIds });
  }
  return /** @type {any} */ (out);
}

/** Targets with an apply in flight; the async apply yields, so a second request must not start. */
const applyInFlight = new Set();

/** Apply the prepared patch to the logical workspace after a human request. */
export async function applyWorkspaceTodoIntegration(input = {}) {
  const key = `${readString(input.workspaceFolder)}\0${readString(input.todoId)}`;
  if (applyInFlight.has(key)) return { ok: false, reason: 'busy' };
  applyInFlight.add(key);
  try {
    return await applyWorkspaceTodoIntegrationUnlocked(input);
  } finally {
    applyInFlight.delete(key);
  }
}

async function applyWorkspaceTodoIntegrationUnlocked(input = {}) {
  const workspaceFolder = readString(input.workspaceFolder);
  const dataDir = input.dataDir;
  const resolved = await readIntegrationTarget(dataDir, workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  const targetId = resolved.targetId;
  const todo = resolved.target;
  if (!isTodoAwaitingIntegration(todo)) return { ok: false, reason: 'not_ready' };
  if (readString(todo.integration?.appliedAt)) return { ok: false, reason: 'already_applied' };
  if (readString(todo.integration?.reason) === SMART_MERGE_RUNNING) return { ok: false, reason: 'busy' };
  const cycleId = readString(todo.integration?.cycleId);
  const record = getWorktreeIntegrationRecord(targetId, dataDir);
  const result = record?.results?.[cycleId] || null;
  if (!isLiveWorktreeRecord(record) || !result) return { ok: false, reason: 'no_worktree' };
  const expectedPatchPath = worktreeResultPatchPath(dataDir, targetId, cycleId);
  if (path.resolve(result.patchPath) !== path.resolve(expectedPatchPath) || !fs.existsSync(expectedPatchPath)) {
    await recordTodoIntegrationIssue({ dataDir, workspaceFolder, todoId: targetId, todo, reason: 'patch_invalid' });
    return { ok: false, reason: 'patch_missing' };
  }
  const patch = fs.readFileSync(expectedPatchPath);
  const patchSha256 = createHash('sha256').update(patch).digest('hex');
  if (patchSha256 !== result.patchSha256 || result.baseCommit !== record.baseCommit) {
    await recordTodoIntegrationIssue({ dataDir, workspaceFolder, todoId: targetId, todo, reason: 'patch_invalid' });
    return { ok: false, reason: 'patch_invalid' };
  }
  const apply = typeof input?.deps?.applyWorktreeExecutionPatch === 'function'
    ? input.deps.applyWorktreeExecutionPatch
    : applyWorktreeExecutionPatchAsync;
  try {
    const applied = await apply({ workspaceFolder, baseCommit: record.baseCommit, patchPath: expectedPatchPath });
    const updatedAt = new Date().toISOString();
    const updated = await updateTodo(dataDir, workspaceFolder, targetId, {
      status: 'doing',
      strictStatus: true,
      integration: { ...todo.integration, appliedAt: updatedAt, reason: '', updatedAt },
    });
    return {
      ok: true,
      applied: applied.applied === true,
      targetId,
      item: updated.items.find((row) => row.id === targetId) || null,
    };
  } catch (error) {
    const reason = error?.code === 'WORKTREE_INTEGRATION_CONFLICT' ? 'integration_conflict' : 'apply_failed';
    await recordTodoIntegrationIssue({
      dataDir,
      workspaceFolder,
      todoId: targetId,
      todo,
      reason: reason === 'integration_conflict'
        ? `${reason}: ${readErrorConflicts(error).join(', ')}`
        : reason,
    });
    return {
      ok: false,
      reason,
      conflicts: readErrorConflicts(error),
    };
  }
}

async function recordTodoIntegrationIssue(input) {
  try {
    await updateTodo(input.dataDir, input.workspaceFolder, input.todoId, {
      status: input.todo.status,
      strictStatus: true,
      integration: { ...input.todo.integration, reason: readString(input.reason), updatedAt: new Date().toISOString() },
      expectedUpdatedAt: input.todo.updatedAt,
    });
  } catch {
    // Keep the original apply error even if the task changed concurrently.
  }
}

/**
 * Explicit human "integrate with workspace": prepare the worktree diff when it
 * is not ready yet, then apply it to the logical working tree through the
 * guarded three-way merge. Deterministic and idempotent; it commits nothing and
 * a conflict leaves every file in the workspace untouched.
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   dataDir?: string,
 *   now?: string,
 *   deps?: Record<string, any>,
 * }} input
 * @returns {Promise<{ ok: boolean, reason?: string, applied?: boolean, alreadyApplied?: boolean, prepared?: boolean, targetId?: string, conflicts?: string[], item?: Record<string, any> | null }>}
 */
export async function mergeWorkspaceTodoIntegration(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  const resolved = await readIntegrationTarget(dataDir, workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  const targetId = resolved.targetId;
  let prepared = false;
  if (!isTodoAwaitingIntegration(resolved.target)) {
    const preparedResult = await prepareManualTodoIntegration({
      todoId: targetId,
      workspaceFolder,
      dataDir,
      now: input.now,
      deps: input.deps,
    });
    if (!preparedResult.ok) return { ...preparedResult, targetId };
    prepared = preparedResult.changed === true;
  }
  const applied = await applyWorkspaceTodoIntegration({
    todoId: targetId,
    workspaceFolder,
    dataDir,
    deps: input.deps,
  });
  if (!applied.ok && applied.reason === 'already_applied') {
    return { ok: true, applied: false, alreadyApplied: true, prepared, targetId, item: resolved.target };
  }
  return { ...applied, prepared, targetId };
}

/** `integration.reason` marker while a smart-merge agent is working. */
export const SMART_MERGE_RUNNING = 'smart_merge_running';

/**
 * @param {{ baseUrl?: string, insecureTls?: boolean, todoId: string, workspaceFolder: string, context?: { batchId: string, entryId: string, attempt: number, epoch: number, token: string } }} input
 * `context` is only set for a bulk-integrate entry: the report then also carries
 * the batch fencing fields. The single-todo prompt stays unchanged.
 * @returns {string}
 */
export function buildSmartMergeCallback(input) {
  const url = `${readString(input.baseUrl).replace(/\/$/, '')}/api/smart-merge-report-from-agent`;
  const context = input.context && typeof input.context === 'object' ? input.context : null;
  const payload = JSON.stringify({
    todoId: input.todoId,
    workspaceFolder: input.workspaceFolder,
    outcome: 'merged',
    summary: '<one line>',
    ...(context ? {
      batchId: context.batchId,
      entryId: context.entryId,
      attempt: context.attempt,
      epoch: context.epoch,
      token: context.token,
    } : {}),
  });
  const mcpArgs = JSON.stringify({
    todo_id: input.todoId,
    outcome: 'merged',
    summary: '<one line>',
    ...(context ? { batch: { batchId: context.batchId, entryId: context.entryId, attempt: context.attempt, epoch: context.epoch, token: context.token } } : {}),
  });
  return `Preferred: call the Cretli MCP tool smart_merge_report with ${mcpArgs} ("failed" instead of "merged" when the merge failed). Fallback when MCP is unavailable: curl -sS -X POST ${url}${input.insecureTls ? ' -k' : ''} -H "Content-Type: application/json" -d '${payload}'`;
}

/**
 * Record the outcome a smart-merge agent reported. `merged` marks the result as
 * applied (the human still confirms); `failed` clears the running marker so the
 * merge can be retried either way.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, outcome: string, summary?: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string, item?: Record<string, any> | null }>}
 */
export async function reportSmartMergeOutcome(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  const resolved = await readIntegrationTarget(dataDir, workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  if (!isTodoAwaitingIntegration(resolved.target)) return { ok: false, reason: 'not_ready' };
  const outcome = readString(input.outcome).toLowerCase();
  if (outcome !== 'merged' && outcome !== 'failed') return { ok: false, reason: 'invalid_outcome' };
  const now = new Date().toISOString();
  const summary = readString(input.summary).slice(0, 200);
  const integration = { ...resolved.target.integration, updatedAt: now };
  if (outcome === 'merged' && integration.mergeMode === GIT_BRANCH_MERGE_MODE) {
    return confirmGitBranchMerge({ ...input, dataDir, workspaceFolder, resolved, integration, now });
  }
  if (outcome === 'merged') {
    integration.appliedAt = now;
    integration.reason = '';
  } else {
    integration.reason = summary ? `smart_merge_failed: ${summary}` : 'smart_merge_failed';
  }
  const doc = await updateTodo(dataDir, workspaceFolder, resolved.targetId, { status: 'doing', strictStatus: true, integration });
  // A failed report ends the flow, so the `single` lock can go back at once. A
  // `merged` report is not the end: the lock survives until the confirm, which
  // releases it, so no other flow (e.g. a batch) can start in the window between
  // the report and the attestation. The lazy idle release still frees a lock
  // whose chat dies before confirming.
  if (outcome !== 'merged') {
    releaseSingleIntegrationLock({ dataDir, workspaceFolder, todoIds: [resolved.targetId, input.todoId] });
  }
  return { ok: true, item: doc.items.find((row) => String(row.id) === resolved.targetId) || null };
}

/**
 * A git-level merge agent reported `merged`: never trust the report alone.
 * Git must prove the branch tip is reachable from the target branch; only then
 * the integration proof is recorded and the todo is confirmed. A refused proof
 * keeps the todo awaiting integration with the reason on the pointer.
 *
 * @param {{ dataDir?: string, workspaceFolder: string, resolved: { targetId: string, target: Record<string, any>, items: Record<string, any>[] }, integration: Record<string, any>, now: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, confirmed?: boolean, item?: Record<string, any> | null }>}
 */
async function confirmGitBranchMerge(input) {
  const { dataDir, workspaceFolder, resolved, now } = input;
  const targetId = resolved.targetId;
  const integration = { ...input.integration };
  const record = getWorktreeIntegrationRecord(targetId, dataDir);
  const verified = verifyGitBranchMerge({
    workspaceFolder,
    record: record || {},
    targetBranch: readString(integration.targetBranch),
  });
  if (!verified.ok) {
    integration.reason = `git_merge_unverified: ${verified.reason}`;
    await updateTodo(dataDir, workspaceFolder, targetId, { status: 'doing', strictStatus: true, integration });
    return { ok: false, reason: 'merge_unverified', detail: verified.reason };
  }
  integration.appliedAt = now;
  integration.reason = '';
  const doc = await updateTodo(dataDir, workspaceFolder, targetId, { status: 'doing', strictStatus: true, integration });
  const current = doc.items.find((row) => String(row.id) === targetId);
  const hasChildren = resolved.items.some((row) => String(row.parentId || '') === targetId);
  const confirmed = await confirmWorkspaceTodoIntegration({
    todoId: targetId,
    workspaceFolder,
    dataDir,
    expectedUpdatedAt: readString(current?.updatedAt),
    proof: {
      targetBranch: verified.targetBranch,
      targetCommit: verified.targetCommit,
      sourceCommit: verified.sourceCommit,
      materialRevision: readString(integration.materialRevision) || verified.sourceCommit,
      changeRef: `git merge ${readString(record?.branch)} into ${verified.targetBranch}@${verified.targetCommit.slice(0, 12)}`,
      changeAttested: true,
      scope: hasChildren ? 'tree' : 'task',
    },
  });
  if (!confirmed.ok) return { ok: false, reason: confirmed.reason || 'confirm_failed' };
  return { ok: true, confirmed: true, item: confirmed.item };
}

/**
 * Prepare the worktree diff (when needed) and describe it for an agent that
 * merges the result into the logical workspace by hand ("smart merge"). The
 * server applies nothing. The agent commits only the listed task paths and
 * records the integration proof, because starting this action is the user's
 * attestation. It never pushes.
 *
 * `mode: 'git-branch'` switches to the git-level merge: the preflight must pass
 * and the agent merges the worktree branch into the checked-out target branch.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, conflicts?: string[], mode?: string, instructions?: string, baseUrl?: string, insecureTls?: boolean, callbackContext?: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<{ ok: boolean, reason?: string, targetId?: string, prompt?: string, title?: string, blockers?: Record<string, any>[] }>}
 */
export async function buildSmartMergeRequest(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  const resolved = await readIntegrationTarget(dataDir, workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  const targetId = resolved.targetId;
  const gitBranchMode = input.mode === GIT_BRANCH_MERGE_MODE;
  /** @type {Awaited<ReturnType<typeof preflightGitBranchMerge>> | null} */
  let preflight = null;
  if (gitBranchMode) {
    // Refuse before anything is prepared or marked: a blocked merge must leave
    // the todo exactly as it was.
    const liveRecord = getWorktreeIntegrationRecord(targetId, dataDir);
    if (!isLiveWorktreeRecord(liveRecord)) return { ok: false, reason: 'no_worktree', targetId };
    preflight = await preflightGitBranchMerge({ workspaceFolder, record: liveRecord, dataDir });
    if (!preflight.ok) {
      return { ok: false, reason: preflight.blockers[0].code, targetId, blockers: preflight.blockers };
    }
  }
  if (!isTodoAwaitingIntegration(resolved.target)) {
    const prepared = await prepareManualTodoIntegration({ todoId: targetId, workspaceFolder, dataDir, deps: input.deps });
    if (!prepared.ok) return { ...prepared, targetId };
  }
  const todo = await readTodo(dataDir, workspaceFolder, targetId) || resolved.target;
  const record = getWorktreeIntegrationRecord(targetId, dataDir);
  const cycleId = readString(todo.integration?.cycleId);
  const result = record?.results?.[cycleId] || null;
  if (!isLiveWorktreeRecord(record) || !result) return { ok: false, reason: 'no_worktree' };
  const conflicts = (Array.isArray(input.conflicts) ? input.conflicts : []).map((value) => String(value ?? '')).filter(Boolean);
  const scopePath = gitBranchMode ? null : await writePatchScopeAsync(result, conflicts);
  const conflictsPath = scopePath || (!gitBranchMode && conflicts.length > 50 ? writePatchConflicts(result, conflicts) : null);
  const scope = scopePath
    ? `Authorization scope file: ${scopePath} (JSON files[].path and files[].oldPath; patchSha256 identifies the prepared patch).`
    : 'Patch missing, unreadable or hash mismatch: derive the scope in the worktree with git diff --name-status -z -M <base> plus git ls-files --others --exclude-standard (best effort). If the worktree is gone, stop and report failure.';
  const conflictLines = conflicts.length
    ? ['', `A plain three-way apply conflicted on: ${JSON.stringify(conflicts.slice(0, 50))}`]
    : [];
  if (conflicts.length > 50) {
    conflictLines.push(conflictsPath
      ? `All conflicts are in ${conflictsPath} under conflicts${scopePath ? '' : '; scopeUnavailable=true: this file does not authorize paths; use the fallback above'}.`
      : 'Remaining conflicts must be inspected in the worktree (scope artifact unavailable).');
  }
  const prompt = gitBranchMode ? buildGitBranchMergePrompt({
    workspaceFolder,
    record,
    preflight,
    changedFiles: (result.changedFiles || []).map((entry) => entry.path),
    instructions: input.instructions,
    callback: buildSmartMergeCallback({ baseUrl: input.baseUrl, insecureTls: input.insecureTls, todoId: targetId, workspaceFolder, context: input.callbackContext }),
  }) : [
    'Smart merge: integrate the result of a git worktree into the main workspace.',
    'Run the skill @cretli-integrate in mode smart-merge (read its listed SKILL.md if the text is not included).',
    '',
    `Workspace (merge target, your working directory): ${workspaceFolder}`,
    `Worktree path: ${result.worktreePath || record.worktreePath || ''}`,
    `Worktree branch: ${result.branch || record.branch || ''}`,
    `Base commit the worktree started from: ${result.baseCommit || record.baseCommit || ''}`,
    `Prepared patch (worktree changes vs. base): ${result.patchPath || ''}`,
    '',
    scope,
    ...conflictLines,
    '',
    `Commit only paths from the scope that you changed; do not stage any other path. ${INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS} ${INTEGRATION_GUARD_CHANGE_IN_HEAD}`,
    'Finish in this order (report while the task is still awaiting integration; confirm only on "merged", with the change in HEAD, via todo_integration action confirm, proof.simple true):',
    '1. Commit the listed task paths, unless already in HEAD.',
    '2. Report the outcome ("merged" or "failed", one short line) with this callback:',
    buildSmartMergeCallback({ baseUrl: input.baseUrl, insecureTls: input.insecureTls, todoId: targetId, workspaceFolder, context: input.callbackContext }),
    '3. On "merged" only: todo_show for expected_updated_at, then todo_integration action confirm. Do not push.',
  ].join('\n');
  // The agent merges by hand: mark the run so the deterministic "apply" is not
  // offered meanwhile. The agent reports back through the callback below.
  const startedAt = new Date().toISOString();
  await updateTodo(dataDir, workspaceFolder, targetId, {
    status: 'doing',
    strictStatus: true,
    integration: {
      ...todo.integration,
      reason: SMART_MERGE_RUNNING,
      updatedAt: startedAt,
      ...(gitBranchMode
        ? { mergeMode: GIT_BRANCH_MERGE_MODE, targetBranch: preflight.targetBranch }
        : { mergeMode: '', targetBranch: '' }),
    },
  });
  return { ok: true, targetId, prompt, title: `[Merge] ${readString(todo.title) || 'worktree'}`.slice(0, 120) };
}

/**
 * Describe an agent run that verifies a finished todo without a live worktree
 * ("verify integration"): the agent checks the task change is in the checked-out
 * branch, then records the proof (or the no-code decision) so the todo ends up
 * integrated. The server changes nothing here. The agent never pushes.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string, targetId?: string, prompt?: string, title?: string }>}
 */
/**
 * Descendants of `rootId` that own a live, not yet integrated worktree. A parent
 * whose subtree still has such results cannot be verified against HEAD: the
 * code is in those worktrees, not in the workspace branch.
 *
 * @param {Record<string, any>[]} items
 * @param {string} rootId
 * @param {Record<string, Record<string, any>>} registry
 * @returns {string[]}
 */
export function findAwaitingDescendantWorktrees(items, rootId, registry) {
  const root = readString(rootId);
  return collectTodoSubtreeIds(items, root).filter((id) => {
    if (id === root) return false;
    const record = registry?.[id];
    return isLiveWorktreeRecord(record) && readString(record?.integrationState) !== 'integrated';
  });
}

export async function buildVerifyIntegrationRequest(input = {}) {
  const dataDir = input.dataDir;
  const workspaceFolder = readString(input.workspaceFolder);
  const todo = await readTodo(dataDir, workspaceFolder, readString(input.todoId));
  if (!todo) return { ok: false, reason: 'not_found' };
  if (readString(todo.status) !== 'done') return { ok: false, reason: 'not_done' };
  const targetId = readString(todo.id);
  const record = getWorktreeIntegrationRecord(targetId, dataDir);
  if (isLiveWorktreeRecord(record)) return { ok: false, reason: 'worktree_live', targetId };
  let registry = {};
  try {
    registry = readWorktreeRegistryShared({ dataDir })?.items || {};
  } catch {
    registry = {};
  }
  const pending = findAwaitingDescendantWorktrees((await listTodos(dataDir, workspaceFolder)).items, targetId, registry);
  if (pending.length) return { ok: false, reason: 'descendants_awaiting', targetId, pendingTodoIds: pending };
  const hints = buildVerifyIntegrationHints(todo, record);
  const prompt = [
    'Verify and close integration of a finished todo in the main workspace.',
    'Run the skill @cretli-integrate in mode verify (read its listed SKILL.md if the text is not included).',
    '',
    `Workspace (your working directory): ${workspaceFolder}`,
    `Todo: ${targetId} — ${readString(todo.title)}`,
    '',
    `${INTEGRATION_GUARD_NO_LOCAL_CHANGE_DESTRUCTIVE_ACTIONS} Unrelated uncommitted files are not yours: leave them untouched. ${INTEGRATION_GUARD_CHANGE_IN_HEAD}`,
    ...(hints ? ['', hints] : []),
  ].join('\n');
  return { ok: true, targetId, prompt, title: `[Integrate] ${readString(todo.title) || 'todo'}`.slice(0, 120) };
}

const VERIFY_HINTS_HEADER = 'Hints from the server, unverified; check HEAD and behaviour yourself.';
const VERIFY_HINTS_MAX_BYTES = 600;
const VERIFY_CHAT_ROLE_PRIORITY = ['executor', 'orchestrator', 'planner', 'creator', 'linked'];

// Hint block assembly: the header is always kept; candidate lines are appended in
// order (chats by role priority, then checkpoint, then patch path) and a line that
// would push the block over VERIFY_HINTS_MAX_BYTES is skipped whole, so an id or a
// path is never cut. Size is counted in UTF-8 bytes. The guard sentences shared with
// the smart-merge prompt stay as literal constants on purpose: a shared core would
// couple two prompts that are tested separately.

function buildVerifyIntegrationHints(todo, record) {
  const lines = [VERIFY_HINTS_HEADER];
  const linkedOrder = Array.isArray(todo.linkedChatIds) ? todo.linkedChatIds.map((id) => readString(id)) : [];
  const chats = resolveTodoChats(todo, [])
    .map((chat) => ({ ...chat, roles: chat.roles.slice().sort((a, b) => VERIFY_CHAT_ROLE_PRIORITY.indexOf(a) - VERIFY_CHAT_ROLE_PRIORITY.indexOf(b)) }))
    .sort((a, b) => {
      const roleA = Math.min(...a.roles.map((role) => VERIFY_CHAT_ROLE_PRIORITY.indexOf(role)).filter((index) => index >= 0));
      const roleB = Math.min(...b.roles.map((role) => VERIFY_CHAT_ROLE_PRIORITY.indexOf(role)).filter((index) => index >= 0));
      // Ties: the newest linkedChatIds entry first; the sort is stable, so equal ranks keep the recency order.
      return roleA - roleB || linkedOrder.lastIndexOf(b.id) - linkedOrder.lastIndexOf(a.id);
    }).slice(0, 5);
  const candidates = chats.map((chat) => `- Chat ${chat.id}: ${chat.roles.join(', ')} (may no longer exist)`);
  const checkpoint = readString(todo.leafMaterial?.lastCheckpoint?.commit);
  if (checkpoint) candidates.push(`- Checkpoint commit ${checkpoint} is on the worktree branch, NOT proof of presence in HEAD; use only to diff against the working tree.`);
  const patchPath = readString(todo.integration?.resultPath) || readString(record?.results?.[readString(todo.integration?.cycleId)]?.patchPath);
  if (patchPath) candidates.push(`- Result patch (may be gone; verify runs without a live worktree): ${patchPath}`);
  let block = VERIFY_HINTS_HEADER;
  for (const candidate of candidates) {
    const next = `${block}\n${candidate}`;
    if (Buffer.byteLength(next, 'utf8') > VERIFY_HINTS_MAX_BYTES) continue;
    block = next;
  }
  return block === VERIFY_HINTS_HEADER && candidates.length === 0 ? '' : block;
}

/**
 * @param {string} dataDir
 * @param {string} workspaceFolder
 * @param {string} todoId
 * @returns {Promise<Record<string, any> | null>}
 */
export async function readTodo(dataDir, workspaceFolder, todoId) {
  try {
    // By-id read: listing would clone the whole workspace document to find one row.
    return (await getTodo(dataDir, workspaceFolder, String(todoId ?? ''))) || null;
  } catch {
    return null;
  }
}

/**
 * Touch the registry integration state after a human decision. Best-effort: a
 * missing registry record (for example a hand-made todo) must not fail the
 * todo transition.
 *
 * @param {{ todoId: string, dataDir?: string, registryOptions?: Record<string, any>, integrationState: string, closeExecution?: boolean, reason?: string, now: string }} input
 * @returns {Record<string, any> | null}
 */
function updateRegistryIntegrationState(input) {
  const registryOptions = input.registryOptions || (input.dataDir ? { dataDir: input.dataDir } : {});
  let record = null;
  try {
    mutateWorktreeRegistry((doc) => {
      const row = doc.items[input.todoId];
      if (!row) return { changed: false };
      row.integrationState = input.integrationState;
      // An integrated result ends the execution: a cycle still reporting later
      // must not see an `active` record and treat the leaf as a new candidate.
      // A tree record with open descendants stays active for the remaining leaves.
      if (input.closeExecution === true && input.integrationState === 'integrated' && row.executionState === 'active') {
        row.executionState = 'execution_closed';
      }
      row.integration = {
        readyAt: row.integration?.readyAt || null,
        integratedAt: input.integrationState === 'integrated' ? input.now : (row.integration?.integratedAt || null),
        rejectedAt: input.integrationState === 'rejected' ? input.now : (row.integration?.rejectedAt || null),
        reason: readString(input.reason) || (input.integrationState === 'integrated' ? '' : (row.integration?.reason || '')),
      };
      row.updatedAt = input.now;
      record = row;
      return { result: row, changed: true };
    }, registryOptions);
  } catch {
    return null;
  }
  return record;
}

/**
 * The branch commit a human can attest after a merge was applied without carrying the worktree commits over,
 * with the task files that are still uncommitted in the workspace. Read-only; null when there is nothing to offer.
 *
 * @param {{ workspaceFolder: string, todo: Record<string, any> }} input
 * @returns {Promise<{ commit: string, branch: string, dirty: string[] } | null>}
 */
export async function readMergedCommitCandidate(input) {
  const integration = input.todo?.integration;
  if (!integration?.appliedAt || readString(integration.reason)) return null;
  const derived = await deriveSimpleTodoIntegrationProof({ workspaceFolder: input.workspaceFolder, todoId: input.todo.id });
  if (!derived.ok) return null;
  const files = (integration.changedFiles || [])
    .map((entry) => readString(typeof entry === 'string' ? entry : entry?.path)).filter(Boolean);
  let dirty = [];
  if (files.length) {
    try {
      dirty = (await runGitAsync(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--', ...files.map((file) => `:(literal)${file}`)],
        input.workspaceFolder, { timeoutMs: 15000 })).stdout.split('\0').filter(Boolean).map((line) => line.slice(3));
    } catch {
      return null;
    }
  }
  return { commit: derived.proof.targetCommit, branch: derived.proof.targetBranch, dirty };
}

/**
 * Why a one-click confirm would be refused because of the todo's live worktree, or '' when it would not.
 * Read-only: runs the same checks as the confirmation, so a decision card never recommends a refused action.
 *
 * @param {{ todoId: string, workspaceFolder: string, dataDir?: string, items?: Record<string, any>[] }} input
 * @returns {Promise<string>}
 */
export async function readOneClickConfirmBlocker(input) {
  // Only the advisory check shares the list snapshot. Confirmation reads current state.
  const located = await readIntegrationTarget(input.dataDir, input.workspaceFolder, input.todoId, { items: input.items });
  if (!located) return '';
  const record = getWorktreeIntegrationRecord(located.targetId, input.dataDir);
  if (!isLiveWorktreeRecord(record)) return '';
  const result = await verifyConfirmRepoEntry({
    entry: { gitFolder: input.workspaceFolder, proof: { simple: true } },
    executionFolder: readString(record.worktreePath),
    liveWorktree: true,
    todoId: located.targetId,
    hasChildren: located.items.some((row) => String(row.parentId || '') === located.targetId),
    current: located.target,
    storedMaterialRevision: '',
    items: located.items,
    cycleId: '',
    source: '',
    now: new Date().toISOString(),
  });
  return result.ok === false && result.ownerFailure ? result.reason : '';
}

/**
 * Human confirmation: the result is integrated, so the todo becomes `done` and
 * the next sequential sibling may start. CAS on the live todo revision.
 *
 * Like reject / invalidate, a competing writer is refused by the workspace
 * integration lock. The only exemption is `humanAttested: true`, which the REST
 * route sets for the operator's own confirm in the UI; the MCP path never sets
 * it, so a non-owning agent is refused while a batch or another single flow owns
 * the lock.
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   dataDir?: string,
 *   expectedUpdatedAt?: string,
 *   callerChatId?: string,
 *   humanAttested?: boolean,
 *   proof?: Record<string, any>,
 *   proofs?: Record<string, any>[],
 *   workspaceFile?: string,
 *   workspaceId?: string,
 *   workspaceFolders?: Array<{ path: string, name: string }>,
 *   workspaceBaseDir?: string,
 *   now?: number,
 * }} input `proof.repoFolder` or `proofs[]` (each with `repoFolder`) target
 *   other repositories of the caller's workspace (workspaceFile / workspaceId
 *   name it; `workspaceFolders` overrides the member list in tests).
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, item?: Record<string, any> | null, currentUpdatedAt?: string, targetTodoId?: string, repoFolder?: string }>}
 */
export async function confirmWorkspaceTodoIntegration(input) {
  const refused = await refuseWhenIntegrationLockedForWriter(input);
  if (refused) return refused;
  const now = readString(input.now ? new Date(input.now).toISOString() : '') || new Date().toISOString();
  const dataDir = input.dataDir;
  const located = await readIntegrationTarget(dataDir, input.workspaceFolder, input.todoId);
  if (!located) return { ok: false, reason: 'not_found' };
  const targets = resolveConfirmRepoTargets(input);
  if (targets.ok === false) return { ok: false, reason: targets.reason, detail: targets.detail };
  const entries = targets.entries;
  const allSimple = entries.every((entry) => entry.proof?.simple === true);
  const commitAssertion = entries.some((entry) => Boolean(readString(entry.proof?.commit)));
  // An explicit proof (full SHAs + attestation) for a done todo under a still
  // open worktree-owning ancestor attests the todo itself, like proof.commit.
  // The one-click simple proof keeps the ancestor target: it derives HEAD and
  // must not attest a tree whose result still sits in its worktree.
  const resolved = allSimple ? located : resolveDoneTodoUnderOpenOwner(located, input.todoId);
  const todoId = commitAssertion ? readString(input.todoId) : resolved.targetId;
  const current = commitAssertion ? resolved.items.find((row) => String(row.id) === todoId) : resolved.target;
  if (!current) return { ok: false, reason: 'not_found' };
  const ownerDetail = todoId !== readString(input.todoId)
    ? `resolved to ancestor ${todoId} that owns a live worktree (status ${readString(current.status) || 'idea'})`
    : '';
  const worktreeRecord = getWorktreeIntegrationRecord(todoId, dataDir);
  const liveWorktree = isLiveWorktreeRecord(worktreeRecord) ? readString(worktreeRecord.worktreePath) : '';
  // With an explicit repo selection the live worktree is bound to the entry of
  // its own repository; the other repositories are separate attestations
  // verified in their own checkout. No entry of that repository: refused.
  let worktreeEntry = 0;
  if (targets.explicit && liveWorktree) {
    worktreeEntry = -1;
    for (const [index, entry] of entries.entries()) {
      if (await todoRepositoryMatches(entry.gitFolder, liveWorktree)) {
        worktreeEntry = index;
        break;
      }
    }
    if (worktreeEntry < 0) {
      return {
        ok: false,
        reason: 'repository_mismatch',
        detail: `the live worktree of this TODO belongs to another repository than ${entries.map((entry) => `"${entry.label}"`).join(', ')}`,
        ...(ownerDetail ? { targetTodoId: todoId } : {}),
      };
    }
  }
  const hasChildren = resolved.items.some((row) => String(row.parentId || '') === todoId);
  const storedMaterialRevision = readString(current.integration?.materialRevision);
  /** @type {Array<{ entry: any, evidence: Record<string, any> }>} */
  const verified = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const executionFolder = liveWorktree && index === worktreeEntry ? liveWorktree : entry.gitFolder;
    const result = await verifyConfirmRepoEntry({
      entry,
      executionFolder,
      liveWorktree: Boolean(liveWorktree && index === worktreeEntry),
      todoId,
      hasChildren,
      current,
      storedMaterialRevision,
      items: resolved.items,
      cycleId: input.proof?.cycleId || current.integration?.cycleId || current.execution?.cycleId,
      source: input.proof?.source || (current.executionMode === 'worktree' ? 'human_worktree' : 'human_project'),
      now,
    });
    if (result.ok === false) {
      const repoDetail = targets.explicit
        ? `repo "${entry.label}"${entries.length > 1 ? ` (proofs[${index}])` : ''}`
        : '';
      const detail = [repoDetail, result.ownerFailure ? ownerDetail : '', result.detail || ''].filter(Boolean).join('; ');
      return {
        ok: false,
        reason: result.reason,
        ...(detail ? { detail } : {}),
        ...(targets.explicit ? { repoFolder: entry.label } : {}),
        ...(result.ownerFailure && ownerDetail ? { targetTodoId: todoId } : {}),
      };
    }
    verified.push({ entry, evidence: result.evidence });
  }
  // Git can take seconds. Another request may have acquired the lock or
  // replaced the worktree while its files were being checked.
  if (liveWorktree && entries[worktreeEntry].proof?.simple === true) {
    const locked = await refuseWhenIntegrationLockedForWriter(input);
    if (locked) return locked;
    const latest = getWorktreeIntegrationRecord(todoId, dataDir);
    if (!isLiveWorktreeRecord(latest) || latest.worktreePath !== liveWorktree
      || latest.operationGeneration !== worktreeRecord.operationGeneration) {
      return { ok: false, reason: 'conflict' };
    }
  }
  const primary = verified[0].evidence;
  const proofResult = {
    evidence: targets.explicit
      ? {
        ...primary,
        repositories: verified.map(({ entry, evidence }) => ({
          ...entry.repository,
          targetBranch: evidence.targetBranch,
          targetCommit: evidence.targetCommit,
          sourceCommit: evidence.sourceCommit,
          changeRef: evidence.changeRef,
          verification: evidence.verification,
          branchVerified: evidence.branchVerified === true,
        })),
      }
      : primary,
  };
  const expectedUpdatedAt = readString(input.expectedUpdatedAt);
  if (!expectedUpdatedAt) return { ok: false, reason: 'expected_revision_required' };
  // A container's status is derived from its children: a mid-tree result
  // (one finished stage of a root-keyed manual tree) is integrated without
  // closing the parent while later stages are still open.
  const hasOpenDescendant = collectOpenDescendantIds(resolved.items, todoId).length > 0;
  if (commitAssertion && hasOpenDescendant) return { ok: false, reason: 'descendants_open' };
  const nextStatus = (commitAssertion || isTodoAwaitingIntegration(current)) && !hasOpenDescendant ? 'done' : current.status;
  try {
    const doc = await updateTodo(dataDir, input.workspaceFolder, todoId, {
      status: nextStatus,
      strictStatus: true,
      integration: {
        ...current.integration,
        state: 'integrated',
        evidence: { ...proofResult.evidence, todoMaterialFingerprint: fingerprintTodoMaterial(current) },
        reason: '',
        updatedAt: now,
      },
      expectedUpdatedAt,
      ...(nextStatus === 'done' ? { claimedByChatId: null, claimedAt: null } : {}),
    });
    const item = doc.items.find((row) => String(row.id) === todoId) || null;
    updateRegistryIntegrationState({
      todoId,
      dataDir,
      integrationState: 'integrated',
      closeExecution: !hasOpenDescendant,
      now,
    });
    releaseSingleIntegrationLock({ dataDir, workspaceFolder: input.workspaceFolder, todoIds: [todoId, input.todoId] });
    // Per-leaf-worktree trees drop their tree worktree once integrated; the
    // delete runs in the background and never blocks the confirmation.
    // A tree with open leaves keeps its worktree record: dropping it would leave the next leaf
    // with `worktree_record_missing` (it is refreshed to HEAD by the stale-tree preflight instead).
    void cleanupIntegratedTreeWorktree({ todoId, hasOpenDescendants: hasOpenDescendant, registryOptions: dataDir ? { dataDir } : {} })
      .then((cleaned) => cleaned.freed?.then((info) => logDelegationEvent('workspace-watcher-tree-worktree-removed', {}, { todoId, freedBytes: info.freedBytes })))
      .catch(() => {});
    return { ok: true, item };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    if (code === 'CONFLICT') {
      return { ok: false, reason: 'conflict', currentUpdatedAt: String(/** @type {any} */ (error).currentUpdatedAt || ''), targetTodoId: resolved.targetId };
    }
    // Surface the store's own message instead of a bare "error".
    const detail = error instanceof Error ? error.message : '';
    return code === 'VALIDATION'
      ? { ok: false, reason: 'validation', detail }
      : { ok: false, reason: 'error', detail };
  }
}

/** @param {Record<string, any> | null | undefined} proof */
function hasProofPayload(proof) {
  if (!proof || typeof proof !== 'object') return false;
  return proof.simple === true || Boolean(readString(proof.commit) || readString(proof.targetCommit) || readString(proof.targetBranch));
}

/**
 * Normalize the repositories a confirmation targets. Without a selector the
 * proof is verified in the storage folder exactly as before (`explicit:
 * false`). `proof.repoFolder` or `proofs[]` (each with its own `repoFolder`)
 * must resolve to folders of the caller's workspace; the identity is computed
 * by the server, never taken from the client.
 *
 * @param {Record<string, any>} input
 * @returns {{ ok: true, explicit: boolean, entries: Array<{ proof: Record<string, any>, gitFolder: string, label: string, repository: Record<string, any> | null }> } | { ok: false, reason: string, detail: string }}
 */
export function resolveConfirmRepoTargets(input) {
  const single = input.proof && typeof input.proof === 'object' ? input.proof : {};
  const list = Array.isArray(input.proofs) ? input.proofs : null;
  if (list) {
    if (hasProofPayload(single) || readString(single.repoFolder)) {
      return { ok: false, reason: 'proofs_invalid', detail: 'pass either proof or proofs, not both' };
    }
    if (!list.length || list.length > TODO_INTEGRATION_MAX_REPO_PROOFS) {
      return { ok: false, reason: 'proofs_invalid', detail: `proofs must hold 1 to ${TODO_INTEGRATION_MAX_REPO_PROOFS} entries` };
    }
    const missing = list.findIndex((row) => !row || typeof row !== 'object' || !readString(row.repoFolder));
    if (missing >= 0) return { ok: false, reason: 'repo_folder_required', detail: `proofs[${missing}] needs repo_folder` };
  } else if (!readString(single.repoFolder)) {
    return { ok: true, explicit: false, entries: [{ proof: single, gitFolder: input.workspaceFolder, label: '', repository: null }] };
  }
  const proofs = list || [single];
  const workspace = Array.isArray(input.workspaceFolders)
    ? { folders: input.workspaceFolders, baseDir: readString(input.workspaceBaseDir) || input.workspaceFolder }
    : listWorkspaceRepoFolders({
      workspaceFolder: input.workspaceFolder,
      workspaceFile: input.workspaceFile,
      workspaceId: input.workspaceId,
      settings: safeLoadSettings(),
    });
  const entries = [];
  const seen = new Map();
  for (let index = 0; index < proofs.length; index += 1) {
    const proof = proofs[index];
    const where = list ? ` (proofs[${index}])` : '';
    const selected = resolveWorkspaceRepoFolder(proof.repoFolder, workspace.folders);
    if (selected.ok === false) return { ok: false, reason: selected.reason, detail: `${selected.detail}${where}` };
    const described = describeWorkspaceRepository(selected.folder, workspace.baseDir);
    if (described.ok === false) return { ok: false, reason: described.reason, detail: `${described.detail}${where}` };
    const previous = seen.get(described.repository.id);
    if (previous !== undefined) {
      return { ok: false, reason: 'repo_proof_duplicate', detail: `repo "${selected.folder.name}" is named twice (proofs[${previous}] and proofs[${index}])` };
    }
    seen.set(described.repository.id, index);
    entries.push({ proof, gitFolder: selected.folder.path, label: selected.folder.name, repository: described.repository });
  }
  return { ok: true, explicit: true, entries };
}

function safeLoadSettings() {
  try {
    return loadSettings();
  } catch {
    return null;
  }
}

/**
 * Derive (simple / commit) and verify one proof inside its own repository.
 * `ownerFailure` marks a refusal raised by the live worktree of the ancestor.
 *
 * @param {{
 *   entry: { proof: Record<string, any>, gitFolder: string },
 *   executionFolder: string,
 *   liveWorktree: boolean,
 *   todoId: string,
 *   hasChildren: boolean,
 *   current: Record<string, any>,
 *   storedMaterialRevision: string,
 *   items: Record<string, any>[],
 *   cycleId: unknown,
 *   source: string,
 *   now: string,
 * }} input
 * @returns {Promise<{ ok: true, evidence: Record<string, any> } | { ok: false, reason: string, detail?: string, ownerFailure?: boolean }>}
 */
async function verifyConfirmRepoEntry(input) {
  const { entry, executionFolder, todoId } = input;
  const gitFolder = entry.gitFolder;
  const repository = createProofRepositoryLookup();
  const commitAssertion = readString(entry.proof?.commit);
  const requireHeadMatch = entry.proof?.simple === true;
  let proofInput = entry.proof || {};
  if (commitAssertion) {
    const derived = await deriveCommittedTodoIntegrationProof({
      workspaceFolder: gitFolder, executionFolder, todoId,
      commit: commitAssertion,
      materialRevision: readString(input.current.integration?.materialRevision),
      scope: input.hasChildren ? 'tree' : 'task',
    }, repository);
    if (derived.ok === false) return { ok: false, reason: derived.reason };
    proofInput = derived.proof;
  } else if (proofInput.simple === true) {
    const suppliedTargetCommit = readString(proofInput.targetCommit || proofInput.target_commit);
    // One-click confirmation: the server resolves branch and HEAD itself, so the
    // operator never has to type a SHA. The click is the attestation.
    const derived = await deriveSimpleTodoIntegrationProof({
      workspaceFolder: gitFolder,
      executionFolder,
      todoId,
      materialRevision: readString(input.current.integration?.materialRevision),
      scope: proofInput.scope || (input.hasChildren ? 'tree' : 'task'),
    }, repository);
    if (derived.ok === false) return { ok: false, reason: derived.reason };
    if (suppliedTargetCommit && suppliedTargetCommit !== derived.proof.targetCommit) {
      return { ok: false, reason: 'target_head_mismatch' };
    }
    if (input.liveWorktree) {
      const worktreeHead = await resolveCommitAsync('HEAD', executionFolder);
      if (worktreeHead) {
        const worktreeProof = await verifyTodoIntegrationProof({
          workspaceFolder: gitFolder,
          targetBranch: derived.proof.targetBranch,
          targetCommit: worktreeHead,
          sourceCommit: worktreeHead,
          materialRevision: derived.proof.materialRevision,
          changeRef: derived.proof.changeRef,
          changeAttested: true,
        });
        if (!worktreeProof.ok) return { ok: false, reason: worktreeProof.reason, ownerFailure: true };
      }
      // HEAD reachability alone passes a worktree whose result is still uncommitted
      // (HEAD == base); every dirty file must already match the target commit.
      const pending = await findUnintegratedWorktreeChanges({
        workspaceFolder: gitFolder,
        worktreeFolder: executionFolder,
        targetCommit: derived.proof.targetCommit,
      });
      if (pending.ok === false) return { ok: false, reason: pending.reason, ownerFailure: true };
      if (await resolveCommitAsync('HEAD', executionFolder) !== worktreeHead) {
        return { ok: false, reason: 'conflict', ownerFailure: true };
      }
      if (pending.paths.length) {
        const shown = pending.paths.slice(0, 5).join(', ');
        const more = pending.paths.length > 5 ? ` (+${pending.paths.length - 5} more)` : '';
        return {
          ok: false,
          reason: 'worktree_changes_not_integrated',
          detail: `the live worktree has changes not in ${derived.proof.targetBranch}@${derived.proof.targetCommit.slice(0, 12)}: ${shown}${more}; integrate the worktree first`,
          ownerFailure: true,
        };
      }
    }
    proofInput = derived.proof;
  }
  const suppliedMaterialRevision = readString(proofInput.materialRevision);
  if (input.storedMaterialRevision && suppliedMaterialRevision !== input.storedMaterialRevision) {
    return { ok: false, reason: 'material_revision_mismatch' };
  }
  const proofResult = await verifyTodoIntegrationProof({
    workspaceFolder: gitFolder,
    executionFolder,
    requireHeadMatch,
    ...proofInput,
    todoId,
    todoItems: input.items,
    cycleId: input.cycleId,
    source: input.source,
    now: input.now,
  }, repository);
  if (proofResult.ok === false) return { ok: false, reason: proofResult.reason };
  return { ok: true, evidence: proofResult.evidence };
}

/**
 * Integration target for a human attestation about one todo. The target walk
 * ({@link readIntegrationTarget}) answers for the nearest ancestor that owns a
 * live worktree; while that owner is still open (a tree in progress), a done
 * todo below it is attested on itself. Its own result is not the open tree's:
 * a report settled by a follow-up leaf elsewhere, or a leaf without code. An
 * owner that is done itself keeps the ancestor target (the tree result).
 *
 * @param {{ targetId: string, target: Record<string, any>, items: Record<string, any>[] } | null} resolved
 * @param {unknown} requestedId
 * @returns {{ targetId: string, target: Record<string, any>, items: Record<string, any>[] } | null}
 */
export function resolveDoneTodoUnderOpenOwner(resolved, requestedId) {
  const id = readString(requestedId);
  if (!resolved || !id || resolved.targetId === id) return resolved;
  if (readString(resolved.target?.status) === 'done') return resolved;
  const requested = resolved.items.find((row) => String(row?.id || '') === id);
  if (!requested || readString(requested.status) !== 'done') return resolved;
  return { ...resolved, targetId: id, target: requested };
}

/**
 * Ids of descendants of `rootId` that are not done yet.
 *
 * @param {any[]} items
 * @param {string} rootId
 * @returns {string[]}
 */
function collectOpenDescendantIds(items, rootId) {
  const list = Array.isArray(items) ? items : [];
  const open = [];
  const queue = [String(rootId)];
  const seen = new Set(queue);
  while (queue.length) {
    const parentId = queue.shift();
    for (const row of list) {
      const id = String(row?.id || '');
      if (!id || seen.has(id) || String(row?.parentId || '') !== parentId) continue;
      seen.add(id);
      queue.push(id);
      if (row.status !== 'done') open.push(id);
    }
  }
  return open;
}

/**
 * Library-level integration lock guard shared by REST routes and MCP. A lock
 * refuses every writer except its own: the todo owning a `single` lock (or its
 * resolved target), and the chat bound to a `batch` lock (the batch agent).
 *
 * `humanAttested: true` is the operator's own attestation from the REST confirm
 * / no-code route (the UI). It skips the guard so a human confirm keeps working
 * while a flow owns the lock. Only that route sets it; the MCP path never does,
 * so an agent that is not the lock owner is refused like any other writer.
 *
 * @param {{ dataDir?: string, workspaceFolder?: string, todoId?: string, callerChatId?: string, humanAttested?: boolean }} input
 * @returns {Promise<{ ok: false, reason: 'integration_locked', lock: Record<string, any> } | null>} a refusal, or null when allowed
 */
export async function refuseWhenIntegrationLockedForWriter(input = {}) {
  // The human operator is not a competing writer agent. The UI confirm / no-code
  // is the attestation the lock exists to serialise, so it always passes.
  if (input.humanAttested === true) return null;
  if (!input.dataDir || !input.workspaceFolder) return null;
  let lock = null;
  try {
    lock = getIntegrationLock({ dataDir: input.dataDir, workspaceFolder: input.workspaceFolder });
  } catch {
    return null;
  }
  if (!lock) return null;
  const todoId = readString(input.todoId);
  if (lock.owner === 'single') {
    const owned = readString(lock.todoId);
    const resolved = await readIntegrationTarget(input.dataDir, input.workspaceFolder, todoId);
    if (owned && (owned === todoId || owned === resolved?.targetId)) return null;
  } else {
    const chatId = readString(input.callerChatId);
    if (chatId && chatId === readString(lock.chatId)) return null;
  }
  return { ok: false, reason: 'integration_locked', lock };
}

/** Invalidate a previously recorded proof after a target branch revert. */
export async function invalidateTodoIntegrationProof(input = {}) {
  const refused = await refuseWhenIntegrationLockedForWriter(input);
  if (refused) return refused;
  const resolved = await readIntegrationTarget(input.dataDir, input.workspaceFolder, readString(input.todoId));
  if (!resolved) return { ok: false, reason: 'not_found' };
  const current = resolved.target;
  if (!current.integration?.evidence) return { ok: false, reason: 'no_evidence' };
  const expectedUpdatedAt = readString(input.expectedUpdatedAt);
  if (!expectedUpdatedAt) return { ok: false, reason: 'expected_revision_required' };
  const reason = readString(input.reason).slice(0, 300);
  if (!reason) return { ok: false, reason: 'reason_required' };
  const now = readString(input.now) || new Date().toISOString();
  try {
    const doc = await updateTodo(input.dataDir, input.workspaceFolder, resolved.targetId, {
      integration: { ...current.integration, evidence: null, reason: `proof_invalidated: ${reason}`, updatedAt: now },
      expectedUpdatedAt,
    });
    releaseSingleIntegrationLock({ dataDir: input.dataDir, workspaceFolder: input.workspaceFolder, todoIds: [resolved.targetId, input.todoId] });
    return { ok: true, item: doc.items.find((row) => String(row.id) === resolved.targetId) || null };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    return code === 'CONFLICT'
      ? { ok: false, reason: 'conflict', currentUpdatedAt: String(/** @type {any} */ (error).currentUpdatedAt || ''), targetTodoId: resolved.targetId }
      : { ok: false, reason: 'error' };
  }
}

/**
 * Undo a request builder whose chat could not be started: clear the
 * `smart_merge_running` marker the builder set and give a `single` lock back.
 *
 * @param {{ dataDir?: string, workspaceFolder: string, targetId: string, todoId?: string }} input
 */
export async function rollbackIntegrationRequest(input) {
  await clearSmartMergeRunningMarker(input.dataDir, input.workspaceFolder, readString(input.targetId));
  releaseSingleIntegrationLock({
    dataDir: input.dataDir,
    workspaceFolder: input.workspaceFolder,
    todoIds: [readString(input.targetId), readString(input.todoId)],
  });
}

/**
 * Clear the `smart_merge_running` marker a builder set on the target. The marker
 * is advisory; a concurrent edit keeps its own value.
 *
 * @param {string | undefined} dataDir
 * @param {string} workspaceFolder
 * @param {string} targetId
 */
export async function clearSmartMergeRunningMarker(dataDir, workspaceFolder, targetId) {
  try {
    const todo = (await listTodos(dataDir, workspaceFolder)).items.find((row) => readString(row.id) === targetId);
    const patch = buildClearSmartMergeMarkerPatch(todo);
    if (patch) await updateTodo(dataDir, workspaceFolder, targetId, patch);
  } catch {
    // Advisory marker only.
  }
}

/**
 * Todo patch that clears the `smart_merge_running` marker, or null when the todo does not carry it.
 * Shared with the batch store, which still writes through the synchronous API.
 *
 * @param {Record<string, any> | null | undefined} todo
 * @returns {Record<string, any> | null}
 */
export function buildClearSmartMergeMarkerPatch(todo) {
  if (!todo || readString(todo.integration?.reason) !== SMART_MERGE_RUNNING) return null;
  return {
    status: todo.status,
    strictStatus: true,
    integration: { ...todo.integration, reason: '', updatedAt: new Date().toISOString() },
  };
}

/** True when the stored worktree result patch has no content, so nothing is left to integrate. */
function isEmptyIntegrationResult(todo) {
  const patchPath = readString(todo?.integration?.resultPath);
  if (!patchPath) return false;
  try {
    return fs.statSync(patchPath).size === 0;
  } catch {
    return false;
  }
}

/**
 * Record a human review that a TODO produced no code changes. Guarded by the
 * workspace integration lock exactly like confirm; the REST human attestation
 * (`humanAttested: true`) is the only exemption.
 *
 * @param {{ todoId?: string, workspaceFolder?: string, dataDir?: string, expectedUpdatedAt?: string, reason?: string, callerChatId?: string, humanAttested?: boolean, now?: string }} input
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, item?: Record<string, any> | null, currentUpdatedAt?: string, targetTodoId?: string }>}
 */
export async function markTodoIntegrationNoCode(input = {}) {
  const refused = await refuseWhenIntegrationLockedForWriter(input);
  if (refused) return refused;
  // No-code is a statement about the requested todo: a done todo under a still
  // open worktree-owning ancestor is settled on itself, not on the open tree.
  const resolved = resolveDoneTodoUnderOpenOwner(
    await readIntegrationTarget(input.dataDir, input.workspaceFolder, readString(input.todoId)),
    input.todoId,
  );
  if (!resolved) return { ok: false, reason: 'not_found' };
  const current = resolved.target;
  if (current.status !== 'done') return { ok: false, reason: 'not_done' };
  const awaiting = isTodoAwaitingIntegration(current);
  if (awaiting && !isEmptyIntegrationResult(current)) return { ok: false, reason: 'integration_ready' };
  if (current.integration?.evidence) return { ok: false, reason: 'already_integrated' };
  const expectedUpdatedAt = readString(input.expectedUpdatedAt);
  if (!expectedUpdatedAt) return { ok: false, reason: 'expected_revision_required' };
  const reason = readString(input.reason).slice(0, 200);
  if (!reason) return { ok: false, reason: 'reason_required' };
  const now = readString(input.now) || new Date().toISOString();
  try {
    const doc = await updateTodo(input.dataDir, input.workspaceFolder, resolved.targetId, {
      integration: {
        ...current.integration,
        state: awaiting ? 'integrated' : current.integration?.state || 'integrated',
        changeScope: 'none',
        noCodeReason: reason,
        noCodeConfirmedAt: now,
        noCodeMaterialFingerprint: fingerprintTodoMaterial(current),
        evidence: null,
        reason: '',
        updatedAt: now,
      },
      expectedUpdatedAt,
    });
    releaseSingleIntegrationLock({ dataDir: input.dataDir, workspaceFolder: input.workspaceFolder, todoIds: [resolved.targetId, input.todoId] });
    return { ok: true, item: doc.items.find((row) => String(row.id) === resolved.targetId) || null };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    return code === 'CONFLICT'
      ? { ok: false, reason: 'conflict', currentUpdatedAt: String(/** @type {any} */ (error).currentUpdatedAt || ''), targetTodoId: resolved.targetId }
      : { ok: false, reason: 'error' };
  }
}

/**
 * Human rejection: the worktree and its diff are preserved, the todo returns to
 * `ready` with a readable reason so a retry can reuse the frozen worktree. A
 * todo that was already `done` keeps `done` (only the integration is rejected).
 *
 * @param {{
 *   todoId: string,
 *   workspaceFolder: string,
 *   dataDir?: string,
 *   expectedUpdatedAt?: string,
 *   reason?: string,
 *   now?: number,
 * }} input
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, item?: Record<string, any> | null, currentUpdatedAt?: string, targetTodoId?: string }>}
 */
/** Complete only the original registry/lock generations; replacements belong to later work. */
export function completeRejectedTodoOperation(input, receipt) {
  const state = receipt.result;
  if (state.registryDigest) {
    mutateWorktreeRegistry((doc) => {
      const row = doc.items[input.todoId];
      if (!row || operationDigest(row) !== state.registryDigest) return { result: null, changed: false };
      row.integrationState = 'rejected';
      row.integration = { readyAt: row.integration?.readyAt || null, integratedAt: row.integration?.integratedAt || null,
        rejectedAt: state.now, reason: state.reason };
      row.updatedAt = state.now;
      return { result: null, changed: true };
    }, { dataDir: input.dataDir });
  }
  if (state.lock) releaseSingleIntegrationLock({
    dataDir: input.dataDir, workspaceFolder: input.workspaceFolder, todoIds: [input.todoId],
    ...{ expectedLock: state.lock, strict: true },
  });
}

export async function rejectWorkspaceTodoIntegration(input) {
  const operation = input.operation;
  // Receipt lookup precedes readiness/lock checks: the todo is already rejected on replay.
  const resolved = await readIntegrationTarget(input.dataDir, input.workspaceFolder, input.todoId);
  if (!resolved) return { ok: false, reason: 'not_found' };
  const todoId = resolved.targetId;
  const current = resolved.target;
  const expectedUpdatedAt = readString(input.expectedUpdatedAt) || readString(current.updatedAt);
  const receipt = readTodoOperation(current, operation, expectedUpdatedAt);
  if (receipt) {
    requireCurrentOperation(current, receipt);
    completeRejectedTodoOperation({ ...input, todoId }, receipt);
    return { ok: true, item: current };
  }
  if (operation && current.updatedAt !== expectedUpdatedAt) throw operationConflict('Todo changed before rejection');
  const refused = await refuseWhenIntegrationLockedForWriter(input);
  if (refused) return refused;
  if (!isTodoAwaitingIntegration(current)) return { ok: false, reason: 'not_ready' };
  if (readString(current.integration?.appliedAt)) return { ok: false, reason: 'already_applied' };
  const now = readString(input.now ? new Date(input.now).toISOString() : '') || new Date().toISOString();
  const dataDir = input.dataDir;
  const reason = readString(input.reason) || 'Integration rejected; the worktree result is preserved for a retry.';
  // A finished todo remains done when its integration result is rejected.
  const keepDone = readString(current.status) === 'done';
  const registry = operation ? getWorktreeRecord(todoId, { dataDir }) : null;
  const result = operation ? { registryDigest: registry ? operationDigest(registry) : '',
    lock: getIntegrationLock({ dataDir, workspaceFolder: input.workspaceFolder }), now, reason } : null;
  try {
    const doc = await updateTodo(dataDir, input.workspaceFolder, todoId, {
      status: keepDone ? 'done' : 'ready', strictStatus: true,
      integration: { ...current.integration, state: 'rejected', reason, updatedAt: now },
      expectedUpdatedAt, claimedByChatId: null, claimedAt: null,
      ...(operation ? { operation: { ...operation, result } } : {}),
    });
    const item = doc.items.find((row) => String(row.id) === todoId) || null;
    if (operation) completeRejectedTodoOperation({ ...input, todoId }, readTodoOperation(item, operation, expectedUpdatedAt));
    else {
      updateRegistryIntegrationState({ todoId, dataDir, integrationState: 'rejected', reason, now });
      releaseSingleIntegrationLock({ dataDir, workspaceFolder: input.workspaceFolder, todoIds: [todoId, input.todoId] });
    }
    return { ok: true, item };
  } catch (error) {
    if (operation) throw error;
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERROR';
    return code === 'CONFLICT'
      ? { ok: false, reason: 'conflict', currentUpdatedAt: String(/** @type {any} */ (error).currentUpdatedAt || ''), targetTodoId: resolved.targetId }
      : { ok: false, reason: 'error' };
  }
}

const PROJECT_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const postIntegrators = new Map();

function execPostIntegrationCommand(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: PROJECT_ROOT, stdio: 'ignore' });
    child.on('error', () => resolve({ ok: false }));
    child.on('exit', (code) => resolve({ ok: code === 0 }));
  });
}

function readSupervisorChildPid(dataDir) {
  try {
    const configured = String(dataDir || process.env.CRETLI_DATA_DIR || 'data');
    const state = JSON.parse(fs.readFileSync(path.join(configured, 'supervisor-state.json'), 'utf8'));
    return Number.isSafeInteger(state?.childPid) ? state.childPid : null;
  } catch { return null; }
}

const postIntegrateWatchdogs = new Map();
export function startPostIntegrateBlockWatchdog(input = {}) {
  const key = input.dataDir || '';
  if (postIntegrateWatchdogs.has(key)) return postIntegrateWatchdogs.get(key);
  const timer = setInterval(() => {
    try { releaseStalePostIntegrateBlock({ dataDir: input.dataDir }); } catch { /* next tick retries */ }
  }, input.intervalMs || 60_000);
  timer.unref?.();
  postIntegrateWatchdogs.set(key, timer);
  return timer;
}

/** One integrator per data dir so a batch of commits coalesces into one restart. */
function getPostIntegrator(dataDir, policyRef) {
  const key = dataDir || '';
  let entry = postIntegrators.get(key);
  if (!entry) {
    entry = { policy: policyRef, integrator: createPostIntegrator({
      getPolicy: () => entry.policy,
      exec: execPostIntegrationCommand,
      supervisorChildPid: () => readSupervisorChildPid(dataDir),
      // Bounded-drain fallback: the existing `fast` restart (agents are steered
      // and resume after boot). Lazy import keeps the routes out of this graph.
      fastRestart: async () => {
        const { requestOperatorServerRestart } = await import('./routes/dev-actions-routes.js');
        const res = /** @type {any} */ (requestOperatorServerRestart({ mode: 'fast' }));
        return { ok: res?.ok === true, ...(res?.ok === true ? {} : { error: String(res?.error || 'restart_refused') }) };
      },
      notify: (result) => publishNotification({
        category: 'system', severity: 'warning',
        title: msg(null, 'workspaceWatcher.restartUnconfirmedTitle'),
        body: msg(null, 'workspaceWatcher.restartUnconfirmedBody'),
        actionUrl: '/?panel=todo&tab=watcher', fingerprint: 'post-integrate-restart-unconfirmed',
      }, { storePath: path.join(dataDir || 'data', 'notification-center.json') }),
      runtime: {
        block: () => blockNewStarts({ dataDir }),
        unblock: () => unblockNewStarts({ dataDir }),
        activeCycles: () => getActiveCycleCount({ dataDir }),
        setPending: (pending) => setPostIntegrateRestartPending({ dataDir, pending }),
        recordDecision: (decision) => {
          for (const row of loadWorkspaceWatchers({ dataDir })) {
            appendWorkspaceWatcherDecision(row.workspaceFolder, {
              kind: decision.kind, reason: decision.reason, at: new Date().toISOString(),
            }, { dataDir });
          }
        },
      },
    }) };
    postIntegrators.set(key, entry);
  }
  entry.policy = policyRef;
  return entry.integrator;
}

/**
 * After a committed auto-integration: record the changed files and flush in the
 * background (the restart waits for active cycles and must not stall the tick).
 * No-op unless policy `autoRestart` is on; failures never affect the outcome.
 */
function schedulePostIntegration(input, result) {
  try {
    if (input.policy?.autoRestart !== true) return;
    const integrator = input.deps?.postIntegrator || getPostIntegrator(input.dataDir, input.policy);
    const paths = (result?.changedFiles || []).map((entry) => (typeof entry === 'string' ? entry : entry?.path)).filter(Boolean);
    if (!integrator.record(paths)) return;
    Promise.resolve(integrator.flush()).catch((error) => {
      console.warn('[cretli] post-integration failed:', error?.message || error);
    });
  } catch (error) {
    console.warn('[cretli] post-integration scheduling failed:', error?.message || error);
  }
}

/** Resolve the immutable registry result, never a denormalized todo field. */
const automaticWorkspaces = new Set();

export const FRONTEND_SMOKE_STOP_REASON = 'frontend_smoke_failed';

function frontendSmokeEvidenceBody({ todo, result, reason, error }) {
  const artifacts = readString(error?.artifacts);
  const files = [];
  const visit = (folder, prefix = '') => {
    if (!folder || !fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const relative = path.posix.join(prefix, entry.name);
      if (entry.isDirectory()) visit(path.join(folder, entry.name), relative);
      else if (/\.(?:png|zip|json|log|md)$/i.test(entry.name)) files.push(relative);
    }
  };
  visit(artifacts);
  const evidence = files.slice(0, 50).map((file) => `- ${file}`).join('\n') || '- no artifact files found';
  return [
    `Automatic frontend smoke failed for todo ${readString(todo?.id)}.`,
    '',
    `Reason: ${reason}`,
    `Base commit: ${readString(result?.baseCommit) || 'unknown'}`,
    `Material revision: ${readString(result?.materialRevision) || 'unknown'}`,
    `Artifact directory: ${artifacts || 'unavailable'}`,
    '',
    'Evidence files (screenshots, console diagnostics, logs and trace):',
    evidence,
  ].join('\n');
}

/** Durably stop the workspace and record operator-visible smoke evidence. */
export async function suspendWorkspaceAfterFrontendSmokeFailure(input, deps = {}) {
  const mutate = deps.mutateWatcher || mutateWorkspaceWatcherRow;
  const notify = deps.notify || publishNotification;
  const createTodo = deps.createTodo || addTodo;
  const broadcast = deps.broadcast || broadcastWorkspaceWatcherChanged;
  let previousStopReason = '';
  const saved = mutate(input.workspaceFolder, (ctx) => {
    previousStopReason = readString(ctx?.row?.stopReason);
    return { stopReason: FRONTEND_SMOKE_STOP_REASON };
  }, { dataDir: input.dataDir });
  if (!saved?.ok) return { ok: false, reason: `smoke_pause_failed:${readString(saved?.reason) || 'unknown'}` };
  // Only a real change of the stop reason is a transition worth waking the operator for.
  if (previousStopReason !== FRONTEND_SMOKE_STOP_REASON) recordOperatorEventSafe(input.workspaceFolder, 'watcher_stopped', `watcher_stopped: automatic, reason ${FRONTEND_SMOKE_STOP_REASON}`, { dataDir: input.dataDir });
  broadcast({ workspaceFolder: input.workspaceFolder });
  const evidenceBody = frontendSmokeEvidenceBody(input);
  const fingerprint = `frontend-smoke:${readString(input.todo?.id)}:${readString(input.result?.cycleId) || readString(input.result?.patchSha256)}`;
  const notified = await notify({
    category: 'system', severity: 'error', title: 'Frontend smoke test failed',
    body: `Automatic integration was stopped. ${input.reason}`,
    actionUrl: '/?panel=todo&tab=watcher', fingerprint,
  }, { storePath: path.join(input.dataDir, 'notification-center.json') });
  if (!notified || (!notified.created && !notified.id)) throw Object.assign(new Error('smoke_notification_failed'), { code: 'smoke_notification_failed' });
  const created = await createTodo(input.dataDir, input.workspaceFolder, {
    title: 'Investigate frontend smoke test failure', body: evidenceBody, status: 'ready',
    idempotencyKey: fingerprint, sourceTodoId: readString(input.todo?.id) || null,
  });
  if (!created?.item?.id) throw Object.assign(new Error('smoke_evidence_todo_failed'), { code: 'smoke_evidence_todo_failed' });
  return { ok: true, todoId: created.item.id, notificationId: notified.id };
}

/** @param {Record<string, any>} input @returns {Promise<Record<string, any>>} */
export async function automaticallyIntegrateWorkspaceTodo(input) {
  const key = path.resolve(input.workspaceFolder);
  if (automaticWorkspaces.has(key)) return { ok: false, reason: 'busy' };
  automaticWorkspaces.add(key);
  try { return await automaticallyIntegrateWorkspaceTodoUnlocked(input); }
  finally { automaticWorkspaces.delete(key); }
}

async function confirmAutomaticCommit(input, result, integrated, changeRefSuffix = '') {
  const current = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
  return confirmWorkspaceTodoIntegration({ ...input, expectedUpdatedAt: current.updatedAt, proof: {
    targetBranch: integrated.branch, targetCommit: integrated.commit, sourceCommit: integrated.commit,
    materialRevision: result.materialRevision || integrated.commit,
    changeRef: `auto_integrator patch ${result.patchSha256}${changeRefSuffix}`, changeAttested: true,
    source: 'auto_integrator', cycleId: result.cycleId,
  } });
}

/**
 * The whole patch is already in HEAD (someone landed the change by hand): confirm
 * the todo with the current branch HEAD as the commit proof instead of skipping
 * it forever. Nothing is applied and no restart is scheduled. When the proof
 * cannot be derived or the confirmation is refused, the attempt stays the
 * previous deduped, non-failing skip.
 *
 * @param {Record<string, any>} input
 * @param {Record<string, any>} result
 * @param {Record<string, any> | null} row
 * @returns {Promise<Record<string, any>>}
 */
async function confirmPatchAlreadyInHead(input, result, row) {
  const derived = await deriveSimpleTodoIntegrationProof({
    workspaceFolder: input.workspaceFolder, todoId: input.todoId, materialRevision: result?.materialRevision,
  });
  if (derived.ok) {
    const head = { branch: derived.proof.targetBranch, commit: derived.proof.targetCommit };
    const confirmed = await confirmAutomaticCommit(input, result, head, ' already in HEAD');
    if (confirmed.ok) {
      if (row) {
        mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => ({
          automaticIntegrations: [...(current.automaticIntegrations || []), {
            todoId: input.todoId, at: new Date().toISOString(), ok: true, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED,
            commit: head.commit, branch: head.branch, cycleId: readString(result?.cycleId), patchSha256: result?.patchSha256 || '',
          }].slice(-100),
        }), { dataDir: input.dataDir });
      }
      return { ...confirmed, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED, alreadyInHead: true, applied: { commit: head.commit } };
    }
  }
  if (row) recordSkippedIntegration(input, result, AUTO_INTEGRATE_ALREADY_INTEGRATED);
  return { ok: false, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED, skipped: true };
}

/** Audit reason of a published commit whose files were not (yet) found in the working tree; resume re-verifies them. */
const MATERIALIZATION_PENDING = 'materialization_pending';

/** Failures older than this no longer count toward `autoIntegrateMaxFailures`. */
export const AUTO_INTEGRATE_FAILURE_WINDOW_MS = 6 * 3600000;

/**
 * Newest confirmed integration (manual `todo_integration confirm` or automatic)
 * of any todo in the workspace, read from the stored integration evidence.
 * This is the simplest way to let a manual confirmation break a failure streak
 * without touching the automatic audit.
 */
async function latestWorkspaceIntegrationConfirmationMs(input) {
  const { items } = await listTodos(input.dataDir, input.workspaceFolder);
  let latest = 0;
  for (const item of items) {
    const at = Date.parse(readString(item.integration?.evidence?.confirmedAt));
    if (Number.isFinite(at) && at > latest) latest = at;
  }
  return latest;
}

/**
 * Consecutive failures at the end of the audit that still count toward the
 * limit: the streak stops at a success, at a failure older than
 * `AUTO_INTEGRATE_FAILURE_WINDOW_MS`, and at any failure not newer than the
 * latest confirmed integration (a confirmation of any todo resets the series).
 *
 * @param {Array<{ ok?: boolean, at?: string, skipped?: boolean }>} audit
 * @param {number} now
 * @param {number} lastConfirmedAtMs
 * @returns {number}
 */
export function countRecentAutomaticIntegrationFailures(audit, now, lastConfirmedAtMs = 0) {
  return listRecentAutomaticIntegrationFailures(audit, now, lastConfirmedAtMs).length;
}

/**
 * The audit entries counted by {@link countRecentAutomaticIntegrationFailures},
 * oldest first.
 *
 * @param {Array<{ ok?: boolean, at?: string, skipped?: boolean, todoId?: string, reason?: string }>} audit
 * @param {number} now
 * @param {number} lastConfirmedAtMs
 * @returns {Array<{ ok?: boolean, at?: string, skipped?: boolean, todoId?: string, reason?: string }>}
 */
export function listRecentAutomaticIntegrationFailures(audit, now, lastConfirmedAtMs = 0) {
  const streak = [];
  for (const entry of [...audit].filter((item) => item?.skipped !== true).reverse()) {
    const at = Date.parse(entry.at || '');
    if (entry.ok || !(at > now - AUTO_INTEGRATE_FAILURE_WINDOW_MS) || at <= lastConfirmedAtMs) break;
    streak.unshift(entry);
  }
  return streak;
}

/**
 * Re-pin a stored result's review evidence to the leaf's live code review when
 * that review has since become an independent, current PASS. The result keeps
 * its cycle, patch and material (`patchSha256` is unchanged, so the audit dedupe
 * by `cycleId` + `patchSha256` still holds); only `review` is replaced and the
 * stored `resultHash` is recomputed. Returns null when nothing can be upgraded.
 *
 * @param {{ todo: Record<string, any>, result?: Record<string, any>, record?: Record<string, any>, dataDir?: string }} input
 * @returns {Record<string, any> | null}
 */
export function refreshResultReviewFromLiveTodo({ todo, result, record, dataDir }) {
  if (!result || !record || result.review?.verified === true) return null;
  // A manual prepare on a finished todo is not a cycle artifact: its review stays
  // the honest `manual`/unverified evidence and is never upgraded to a PASS.
  if (readString(todo?.status) === 'done'
    && (isManuallyPreparedDoneTodo(todo) || readString(result.cycleId).startsWith(MANUAL_INTEGRATION_CYCLE_PREFIX))) return null;
  const code = todo?.review?.code;
  if (!code || code.state !== 'passed' || code.independence?.independent !== true || code.material?.current !== true) return null;
  const reviewers = Array.isArray(code.reviewers) ? code.reviewers : [];
  const pass = reviewers.find((row) => row?.usable === true && row.verdict === 'PASS');
  if (!pass) return null;
  const upgraded = createWorktreeResult({
    ...result,
    review: {
      outcome: 'PASS',
      reportedOutcome: 'passed',
      verified: true,
      delegationId: readString(pass.delegationId),
      attemptId: readString(pass.attemptId),
      implementerAttemptId: readString(code.implementer?.attemptId),
      reviewerCount: Number.isInteger(code.reviewerCount) ? code.reviewerCount : reviewers.length,
      independence: readString(code.independence?.class) || 'unknown',
      stateReason: readString(code.stateReason),
    },
    resultHash: '',
  });
  let stored = null;
  mutateWorktreeRegistry((doc) => {
    const current = doc.items[todo.id]?.results?.[result.cycleId];
    // Only upgrade the exact result that was read: a concurrent re-report wins.
    if (!current || current.patchSha256 !== result.patchSha256 || current.review?.verified === true) {
      stored = current?.review?.verified === true ? current : null;
      return { result: stored, changed: false };
    }
    doc.items[todo.id].results[result.cycleId] = upgraded;
    stored = upgraded;
    return { result: stored, changed: true };
  }, { dataDir });
  return stored;
}

/** Skip reason that leaves the todo untouched and never counts toward `autoIntegrateMaxFailures`. */
export const AUTO_INTEGRATE_ALREADY_INTEGRATED = 'already_integrated';

/** Skip reason of a derived tree-root result whose leaves no longer all carry a verified PASS. */
export const AUTO_INTEGRATE_TREE_REVIEW = 'tree_leaf_review_not_passed';

/** Skip reason for a manually prepared result on a `done` todo (left for the human). */
export const AUTO_INTEGRATE_MANUAL_PREPARE = 'manual_prepare_done';

/**
 * True when the todo carries a current human/operator (or earlier automatic)
 * integration confirmation: the settled state, or stored evidence whose material
 * fingerprint still matches. A cleared proof (`evidence: null`) is not current.
 */
function hasCurrentIntegrationConfirmation(todo) {
  if (readString(todo?.integration?.state) === 'integrated') return true;
  const evidence = todo?.integration?.evidence;
  if (!evidence || !readString(evidence.confirmedAt)) return false;
  const fingerprint = readString(evidence.todoMaterialFingerprint);
  return !fingerprint || fingerprint === fingerprintTodoMaterial(todo);
}

/**
 * True when the whole patch is already present in HEAD (`git apply --reverse
 * --check` against a throwaway index of HEAD, so a dirty working tree cannot
 * change the answer). An empty or unreadable patch is never "present".
 */
async function isPatchAlreadyInHead({ workspaceFolder, patchPath }) {
  if (!patchPath || !fs.existsSync(patchPath) || !fs.statSync(patchPath).size) return false;
  const temporaryIndex = path.join(os.tmpdir(), `cretli-reverse-index-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const env = { GIT_INDEX_FILE: temporaryIndex };
  try {
    const head = await runGitAsync(['read-tree', 'HEAD'], workspaceFolder, { allowFailure: true, env });
    if (head.status !== 0) return false;
    const check = await runGitAsync(['apply', '--reverse', '--check', '--cached', patchPath], workspaceFolder, { allowFailure: true, env });
    return check.status === 0;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(temporaryIndex); } catch {}
    try { fs.unlinkSync(`${temporaryIndex}.lock`); } catch {}
  }
}

/** Record a deduped, non-failing audit entry explaining why an automatic attempt was skipped. */
function recordSkippedIntegration(input, result, reason) {
  mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => {
    const audit = current.automaticIntegrations || [];
    const latest = [...audit].reverse().find((entry) => entry.todoId === input.todoId);
    if (latest?.skipped === true && latest.reason === reason && latest.patchSha256 === (result?.patchSha256 || '')) return {};
    return { automaticIntegrations: [...audit, {
      todoId: input.todoId, at: new Date().toISOString(), ok: false, reason, skipped: true, commit: '', branch: '',
      cycleId: readString(result?.cycleId), patchSha256: result?.patchSha256 || '',
    }].slice(-100) };
  }, { dataDir: input.dataDir });
}

async function automaticallyIntegrateWorkspaceTodoUnlocked(input) {
  const todo = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
  const record = getWorktreeIntegrationRecord(input.todoId, input.dataDir);
  let result = record?.results?.[todo?.integration?.cycleId];
  const allItems = (await listTodos(input.dataDir, input.workspaceFolder)).items;
  if (allItems.some((item) => item.parentId === input.todoId)) {
    // A shared-tree root prepared by the Watcher tick is the one container that
    // integrates automatically: its result is derived from the leaves, which
    // must still all carry a passed, verified code review right now.
    if (!isAutoTreeIntegrationCycleId(todo?.integration?.cycleId) || !isTreeLeavesDerivedResult(result)) {
      return { ok: false, reason: 'integration_not_leaf' };
    }
    if (input.policy?.autoIntegrate !== true) return { ok: false, reason: 'auto_integrate_disabled' };
    if (hasCurrentIntegrationConfirmation(todo)) return { ok: false, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED, skipped: true };
    const leaves = evaluateTreeLeafReviews(allItems, input.todoId);
    if (!leaves.eligible || leaves.leafIds.join(',') !== (result.review.derivedFrom.leafIds || []).join(',')) {
      recordSkippedIntegration(input, result, AUTO_INTEGRATE_TREE_REVIEW);
      return { ok: false, reason: AUTO_INTEGRATE_TREE_REVIEW, skipped: true, blockers: leaves.blockers };
    }
  }
  if (input.policy?.autoIntegrate !== true) return { ok: false, reason: 'auto_integrate_disabled' };
  // A confirmed integration (manual, operator or earlier automatic) is final: never re-apply the old patch,
  // never touch the todo, never count it as a failure.
  if (hasCurrentIntegrationConfirmation(todo)) return { ok: false, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED, skipped: true };
  // A result a human prepared on a finished todo waits for that human, not for the auto path.
  if (isManuallyPreparedDoneTodo(todo)) return { ok: false, reason: AUTO_INTEGRATE_MANUAL_PREPARE, skipped: true };
  const row = getWorkspaceWatcher(input.workspaceFolder, { dataDir: input.dataDir });
  if (row?.paused) return { ok: false, reason: 'paused' };
  if (readString(row?.stopReason)) return { ok: false, reason: 'stopped' };
  let authorization = authorizeAutomaticIntegration({ policy: input.policy, todo, result });
  if (authorization.ok === false && authorization.reason === 'review_not_passed') {
    // The stored result froze the review evidence at cycle close, usually before
    // the code review reached `passed`. Re-pin it to the live review and retry.
    const refreshed = refreshResultReviewFromLiveTodo({ todo, result, record, dataDir: input.dataDir });
    if (refreshed) {
      result = refreshed;
      authorization = authorizeAutomaticIntegration({ policy: input.policy, todo, result });
    }
  }
  if (authorization.ok === false) {
    if (row && ['review_not_passed', 'integration_not_ready'].includes(authorization.reason)) {
      const cycleId = readString(result?.cycleId) || readString(todo?.integration?.cycleId);
      mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => {
        const audit = current.automaticIntegrations || [];
        const latest = [...audit].reverse().find((entry) => entry.todoId === input.todoId);
        if (latest?.skipped === true && latest.cycleId === cycleId && latest.reason === authorization.reason) return {};
        return { automaticIntegrations: [...audit, {
          todoId: input.todoId, at: new Date().toISOString(), ok: false,
          reason: authorization.reason, skipped: true, commit: '', branch: '', cycleId, patchSha256: result?.patchSha256 || '',
        }].slice(-100) };
      }, { dataDir: input.dataDir });
    }
    return authorization;
  }
  const audit = row?.automaticIntegrations || [];
  const pending = [...audit].reverse().find((entry) => entry.todoId === input.todoId
    && entry.cycleId === result?.cycleId && entry.patchSha256 === result?.patchSha256
    && ['publication_pending', 'confirmation_pending', MATERIALIZATION_PENDING].includes(entry.reason) && entry.commit);
  if (pending && todo?.integration?.state === 'ready') {
    {
      // Never confirm (or restart on) a recovered publication whose files may still be missing from the working tree:
      // the journal is written before update-ref and the copy happens afterwards, so every pending reason is checked
      // against the original scope (including unchanged generated baselines) persisted with the entry.
      const stale = await verifyMaterialization({
        workspaceFolder: input.workspaceFolder, commit: pending.commit,
        files: Array.isArray(pending.files) && pending.files.length ? pending.files : undefined,
      });
      if (stale.length) {
        const reason = `materialization_mismatch; artifacts: ${stale.join(',')}`;
        let wasStopped = false;
        const saved = mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => {
          wasStopped = readString(current.stopReason) === 'integration_materialization_mismatch';
          return {
          stopReason: 'integration_materialization_mismatch',
          decisions: appendWorkspaceWatcherDecisionEntries(current.decisions, {
            kind: 'integration_materialization_mismatch', reason, at: new Date().toISOString(), todoId: input.todoId, commit: pending.commit,
          }),
          };
        }, { dataDir: input.dataDir });
        // Only a stop that was really written is a transition (a CAS conflict or a repeat is not).
        if (saved?.ok && !wasStopped) recordOperatorEventSafe(input.workspaceFolder, 'watcher_stopped', 'watcher_stopped: automatic, reason integration_materialization_mismatch', { dataDir: input.dataDir });
        return { ok: false, reason, rejected: false };
      }
    }
    const recovered = await confirmAutomaticCommit(input, result, pending);
    if (recovered.ok) {
      mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => ({
        automaticIntegrations: current.automaticIntegrations.map((entry) => entry.commit === pending.commit
          ? { ...entry, ok: true, reason: '' } : entry),
      }), { dataDir: input.dataDir });
      schedulePostIntegration(input, result);
      return { ...recovered, applied: { commit: pending.commit } };
    }
  }
  if (todo?.integration?.reason === 'confirmation_pending') return { ok: false, reason: 'confirmation_pending' };
  if (await isPatchAlreadyInHead({ workspaceFolder: input.workspaceFolder, patchPath: result?.patchPath })) {
    return confirmPatchAlreadyInHead(input, result, row);
  }
  if (audit.filter((entry) => entry.skipped !== true && Date.parse(entry.at) > Date.now() - 3600000).length >= (input.policy.autoIntegrateMaxPerHour || 10)) return { ok: false, reason: 'integration_rate_limit' };
  const lastConfirmedAtMs = await latestWorkspaceIntegrationConfirmationMs(input);
  const streak = countRecentAutomaticIntegrationFailures(audit, Date.now(), lastConfirmedAtMs);
  if (streak >= (input.policy.autoIntegrateMaxFailures || 3)) {
    // Name the cause and the leaf so the Watcher decision is actionable, not just a counter.
    const failures = listRecentAutomaticIntegrationFailures(audit, Date.now(), lastConfirmedAtMs);
    const last = failures[failures.length - 1];
    return {
      ok: false,
      reason: 'integration_failure_limit',
      failure: {
        todoId: readString(last?.todoId),
        cause: readString(last?.reason),
        // Every distinct cause in the streak, so the operator sees what bumped the counter, not only the last one.
        causes: [...new Set(failures.map((entry) => readString(entry.reason)).filter(Boolean))].slice(-5),
        count: streak,
        todoIds: [...new Set(failures.map((entry) => readString(entry.todoId)).filter(Boolean))].slice(-5),
      },
    };
  }
  let published = false;
  let committed = '';
  let publishedBranch = '';
  let committedFiles = [];
  /** @type {string[]} Test files the integration gate passed only on retry. */
  let flakyTests = [];
  /** @type {string[]} Test files run under the workspace quarantine (never blocking). */
  let quarantinedTests = [];
  const outcome = await runAutomaticIntegration({ policy: input.policy, todo, result, deps: {
    apply: async () => {
      const refused = await refuseWhenIntegrationLockedForWriter(input);
      if (refused) return refused;
      if (!isLiveWorktreeRecord(record) || result.baseCommit !== record.baseCommit) return { ok: false, reason: 'patch_invalid' };
      const expected = worktreeResultPatchPath(input.dataDir, input.todoId, result.cycleId);
      if (path.resolve(result.patchPath) !== path.resolve(expected)
        || createHash('sha256').update(fs.readFileSync(expected)).digest('hex') !== result.patchSha256) return { ok: false, reason: 'patch_invalid' };
      const integrated = await integrateGitResult({ ...input, result, integration: input.policy?.integration, todoTitle: readString(todo?.title), gates: input.deps?.gates, quarantine: input.policy?.testQuarantine || [], afterMaterialize: input.deps?.afterMaterialize, beforePublish: async ({ commit, branch, files }) => {
        const latest = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
        const watcher = getWorkspaceWatcher(input.workspaceFolder, { dataDir: input.dataDir });
        if (latest.updatedAt !== todo.updatedAt || latest.integration?.cycleId !== result.cycleId
          || fingerprintTodoMaterial(latest) !== fingerprintTodoMaterial(todo)
          || (watcher && (watcher.paused || watcher.policy.autoIntegrate !== true))) {
          throw Object.assign(new Error('Integration authorization changed'), { code: 'authorization_changed' });
        }
        committed = commit;
        publishedBranch = branch;
        committedFiles = Array.isArray(files) ? files : [];
        if (row) {
          const saved = mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => ({
            automaticIntegrations: [...current.automaticIntegrations, {
              todoId: input.todoId, at: new Date().toISOString(), ok: false,
              reason: 'publication_pending', commit, branch, files: committedFiles, cycleId: result.cycleId, patchSha256: result.patchSha256,
            }].slice(-100),
          }), { dataDir: input.dataDir });
          if (!saved.ok) throw Object.assign(new Error('Audit not durable'), { code: 'audit_not_durable' });
        }
      } });
      published = true;
      committed = integrated.commit;
      flakyTests = Array.isArray(integrated.flakyTests) ? integrated.flakyTests : [];
      quarantinedTests = Array.isArray(integrated.quarantinedTests) ? integrated.quarantinedTests : [];
      const confirmed = await confirmAutomaticCommit(input, result, integrated);
      // A published commit must never be rejected back into the fix queue.
      if (!confirmed.ok) throw Object.assign(new Error(confirmed.reason), { code: 'confirmation_pending' });
      return { ...confirmed, commit: integrated.commit };
    },
    suspendAfterSmokeFailure: (failure) => suspendWorkspaceAfterFrontendSmokeFailure({ ...input, ...failure }, input.deps?.smokeFailure),
    reject: async ({ reason }) => {
      if (published || reason === 'confirmation_pending') {
        await recordTodoIntegrationIssue({ ...input, todo: await readTodo(input.dataDir, input.workspaceFolder, input.todoId), reason: 'confirmation_pending' });
        return { ok: false, reason: 'confirmation_pending' };
      }
      if (String(reason).startsWith('materialization_mismatch')) {
        // Persist the published commit as a pending publication even when no Watcher row existed on entry.
        let wasStopped = false;
        const saved = mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => {
          wasStopped = readString(current.stopReason) === 'integration_materialization_mismatch';
          return {
          stopReason: 'integration_materialization_mismatch',
          decisions: appendWorkspaceWatcherDecisionEntries(current.decisions, {
            kind: 'integration_materialization_mismatch', reason,
            at: new Date().toISOString(), todoId: input.todoId, commit: committed,
          }),
          automaticIntegrations: [...(current.automaticIntegrations || []).filter((entry) => entry.commit !== committed), {
            todoId: input.todoId, at: new Date().toISOString(), ok: false, reason: MATERIALIZATION_PENDING,
            commit: committed, branch: publishedBranch, files: committedFiles, cycleId: result.cycleId, patchSha256: result.patchSha256,
          }].slice(-100),
        };
        }, { dataDir: input.dataDir });
        // Only a stop that was really written is a transition (a CAS conflict or a repeat is not).
        if (saved?.ok && !wasStopped) recordOperatorEventSafe(input.workspaceFolder, 'watcher_stopped', 'watcher_stopped: automatic, reason integration_materialization_mismatch', { dataDir: input.dataDir });
        await (input.deps?.notify || publishNotification)({
          category: 'system', severity: 'error',
          title: 'Automatic integration did not materialize cleanly',
          body: `Commit ${committed || '(unknown)'} was published, but working-tree files differ: ${reason}. Automation has been stopped.`,
          actionUrl: '/?panel=todo&tab=watcher', fingerprint: `integration-materialization:${committed || input.todoId}`,
        }, { storePath: path.join(input.dataDir || 'data', 'notification-center.json') });
        // The commit is already in HEAD: keep the todo awaiting confirmation so a resumed cycle confirms it instead of re-applying the patch.
        await recordTodoIntegrationIssue({ ...input, todo: await readTodo(input.dataDir, input.workspaceFolder, input.todoId), reason: 'confirmation_pending' });
        return { ok: false, reason, rejected: false };
      }
      if (['confirmation_pending', 'authorization_changed', 'busy', 'integration_locked'].includes(reason)) return { ok: false, reason };
      // A conflict because the change already landed is not a failure and must not send the todo back to the fix queue.
      if (reason === 'integration_conflict' && await isPatchAlreadyInHead({ workspaceFolder: input.workspaceFolder, patchPath: result?.patchPath })) {
        return { ok: false, reason: AUTO_INTEGRATE_ALREADY_INTEGRATED, alreadyInHead: true };
      }
      const current = await readTodo(input.dataDir, input.workspaceFolder, input.todoId);
      await updateTodo(input.dataDir, input.workspaceFolder, input.todoId, {
        body: `${current.body || ''}\n\nAutomatic integration returned for correction: ${reason}. Patch: ${result.patchPath}`,
        expectedUpdatedAt: current.updatedAt,
      });
      return rejectWorkspaceTodoIntegration({ ...input, reason });
    },
  } });
  // A mismatch keeps the audit entry recoverable (confirmation_pending) so the recovery path above recognises the published commit.
  const auditReason = String(outcome.reason || '').startsWith('materialization_mismatch') ? MATERIALIZATION_PENDING : (outcome.reason || '');
  // The conflict path reports the landed change through the reject result
  // (`runAutomaticIntegration` keeps the apply reason and exposes it as `rejectError`).
  if (outcome.reason === AUTO_INTEGRATE_ALREADY_INTEGRATED || outcome.rejectError === AUTO_INTEGRATE_ALREADY_INTEGRATED) {
    return confirmPatchAlreadyInHead(input, result, row);
  }
  if (row && !['review_not_passed', 'integration_not_ready'].includes(outcome.reason)) {
    mutateWorkspaceWatcherRow(input.workspaceFolder, ({ row: current }) => {
      return { automaticIntegrations: [...(current.automaticIntegrations || []).filter((entry) => !committed || entry.commit !== committed), {
        todoId: input.todoId, at: new Date().toISOString(), ok: outcome.ok,
        reason: auditReason, commit: outcome.applied?.commit || committed,
        branch: current.automaticIntegrations.find((entry) => entry.commit === committed)?.branch || '',
        files: committedFiles,
        cycleId: result.cycleId, patchSha256: result.patchSha256,
        ...(flakyTests.length ? { flakyTests } : {}),
        ...(quarantinedTests.length ? { quarantinedTests } : {}),
      }].slice(-100) };
    }, { dataDir: input.dataDir });
  }
  if (outcome.ok && (outcome.applied?.commit || committed)) schedulePostIntegration(input, result);
  return outcome;
}
