/**
 * Per-leaf material baseline and checkpoints for scoped review diffs.
 *
 * Worktree execution: after an independent code review PASS the server commits
 * a leaf checkpoint on the prepared worktree branch only. Project execution:
 * no commits — a path→content-hash manifest at leaf start defines the diff.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isTodoMaterialRef, TodoMaterialError } from './todo-material-store.js';
import { shareString } from './persist/compact-json.js';
import { getTodo as getTodoById, listTodos as loadTodosData, updateTodo } from './persist/todos-store.js';
import { normalizeTodoReview } from './persist/todos-persist.js';
import { readTodoParentId } from './todo-tree.js';
import { readLiveWorktreeRecord, resolveManualTodoExecutionMode, resolveManualTodoRoot } from './todo-worktree-manual.js';
import { createWorktreeLeafCheckpointAsync, isGitRepositoryAsync, listDirtyWorktreePathsAsync, listWorktreeStatusEntriesAsync, resolveHeadCommitAsync, runGit, runGitAsync } from './worktree/git-worktree.ts';
import { runInSlices } from './job-queue/run-in-slices.js';
import { logDelegationEvent } from './delegation-log.js';
import { isTerminalDelegationStatus } from './delegation-status.js';
import { isImplementationWorkDelegationRow } from './delegation-work-role.js';
import { getWorkspaceWatcher as getWorkspaceWatcherTyped } from './persist/workspace-watchers-persist.js';
import { readLatestLeafVerifiedByTrailer } from './verified-by-trailer.js';

// The persist layer types its rows narrowly; widen them so leaf-material fields type-check.
const getWorkspaceWatcher = /** @type {(...args: any[]) => any} */ (getWorkspaceWatcherTyped);

const MANIFEST_HASH_BYTES = 16;
/** Worktree leaf checkpoints must target a prepared todo branch, never main/target. */
export const LEAF_CHECKPOINT_BRANCH_INFIX = '/todo/';

/**
 * @returns {number}
 */
function readManifestMaxPaths() {
  const raw = Number(process.env.CRETLI_LEAF_MATERIAL_MANIFEST_MAX_PATHS ?? 50_000);
  if (!Number.isFinite(raw) || raw <= 0) return 50_000;
  return Math.min(Math.floor(raw), 500_000);
}

/**
 * @param {Record<string, any> | null | undefined} rootTodo
 * @returns {boolean}
 */
function isExplicitProjectExecution(rootTodo) {
  return String(rootTodo?.executionMode ?? '').trim().toLowerCase() === 'project';
}

/**
 * @param {string} dataDir
 * @param {string} workspaceFolder
 * @param {Record<string, any> | null | undefined} policyOverride
 * @returns {Record<string, any> | null}
 */
function resolveWatcherPolicyForLeafMaterial(dataDir, workspaceFolder, policyOverride) {
  if (policyOverride && typeof policyOverride === 'object') return policyOverride;
  return getWorkspaceWatcher(workspaceFolder, { dataDir })?.policy ?? null;
}

/**
 * @returns {boolean}
 */
export function isLeafMaterialCheckpointEnabled() {
  const raw = String(process.env.CRETLI_LEAF_MATERIAL_CHECKPOINT ?? '1').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off';
}

/**
 * @param {unknown} raw
 * @param {{ resolveRef?: (ref: any) => unknown }} [options] hydrates `{ $ref, bytes }` references
 * @returns {Record<string, any> | null}
 */
export function normalizeTodoLeafMaterial(raw, options = {}) {
  if (isTodoMaterialRef(raw)) {
    // An externalized reference is hydrated by the caller's resolver; dropping it would lose the material.
    if (typeof options.resolveRef !== 'function') {
      throw new TodoMaterialError('TODO_MATERIAL_UNRESOLVED', 'leafMaterial is an external reference and no resolver was supplied');
    }
    raw = options.resolveRef(raw);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const mode = String(source.mode || '').trim();
  if (mode !== 'worktree' && mode !== 'project') return null;
  /** @type {Record<string, unknown>} */
  const out = { mode };
  const baseCommit = String(source.baseCommit || '').trim();
  if (baseCommit) out.baseCommit = baseCommit;
  if (source.baseManifest && typeof source.baseManifest === 'object' && !Array.isArray(source.baseManifest)) {
    /** @type {Record<string, string>} */
    const manifest = {};
    for (const [key, value] of Object.entries(source.baseManifest)) {
      const pathKey = String(key || '').trim();
      const hash = String(value || '').trim();
      if (pathKey && hash) manifest[pathKey] = shareString(hash);
    }
    if (Object.keys(manifest).length > 0) out.baseManifest = manifest;
  }
  const baseCapturedAt = String(source.baseCapturedAt || '').trim();
  if (baseCapturedAt) out.baseCapturedAt = baseCapturedAt;
  const reviewRulesCommit = String(source.reviewRulesCommit || '').trim();
  if (reviewRulesCommit) out.reviewRulesCommit = reviewRulesCommit;
  if (source.lastCheckpoint && typeof source.lastCheckpoint === 'object') {
    const ck = /** @type {Record<string, unknown>} */ (source.lastCheckpoint);
    /** @type {Record<string, unknown>} */
    const lastCheckpoint = {};
    const at = String(ck.at || '').trim();
    if (at) lastCheckpoint.at = at;
    const commit = String(ck.commit || '').trim();
    if (commit) lastCheckpoint.commit = commit;
    const error = String(ck.error || '').trim();
    if (error) lastCheckpoint.error = error;
    if (ck.manifest && typeof ck.manifest === 'object' && !Array.isArray(ck.manifest)) {
      /** @type {Record<string, string>} */
      const manifest = {};
      for (const [key, value] of Object.entries(ck.manifest)) {
        const pathKey = String(key || '').trim();
        const hash = String(value || '').trim();
        if (pathKey && hash) manifest[pathKey] = shareString(hash);
      }
      if (Object.keys(manifest).length > 0) lastCheckpoint.manifest = manifest;
    }
    const manifestCapture = normalizeLeafManifestCaptureMeta(ck.manifestCapture);
    if (manifestCapture) lastCheckpoint.manifestCapture = manifestCapture;
    if (Object.keys(lastCheckpoint).length > 0) out.lastCheckpoint = lastCheckpoint;
  }
  if (Array.isArray(source.partialPaths)) {
    const partialPaths = source.partialPaths
      .map((row) => String(row || '').trim())
      .filter(Boolean)
      .slice(0, 500);
    if (partialPaths.length > 0) out.partialPaths = partialPaths;
  }
  if (source.siblingCheckpointGap && typeof source.siblingCheckpointGap === 'object' && !Array.isArray(source.siblingCheckpointGap)) {
    const gap = /** @type {Record<string, unknown>} */ (source.siblingCheckpointGap);
    const reason = String(gap.reason || '').trim();
    const siblingId = String(gap.siblingId || '').trim();
    if (reason) {
      /** @type {Record<string, string>} */
      const siblingCheckpointGap = { reason };
      if (siblingId) siblingCheckpointGap.siblingId = siblingId;
      out.siblingCheckpointGap = siblingCheckpointGap;
    }
  }
  const baseManifestCapture = normalizeLeafManifestCaptureMeta(source.baseManifestCapture);
  if (baseManifestCapture) out.baseManifestCapture = baseManifestCapture;
  if (source.worktreeRecordMissing === true) out.worktreeRecordMissing = true;
  return out;
}

/**
 * @param {unknown} raw
 * @returns {{ incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number } | null}
 */
function normalizeLeafManifestCaptureMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = /** @type {Record<string, unknown>} */ (raw);
  const incomplete = source.incomplete === true;
  const totalPaths = Number(source.totalPaths);
  const maxPaths = Number(source.maxPaths);
  const capturedPaths = Number(source.capturedPaths);
  if (!incomplete && !Number.isFinite(totalPaths) && !Number.isFinite(maxPaths)) return null;
  /** @type {{ incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number }} */
  const out = {
    incomplete,
    totalPaths: Number.isFinite(totalPaths) && totalPaths >= 0 ? Math.floor(totalPaths) : 0,
    maxPaths: Number.isFinite(maxPaths) && maxPaths > 0 ? Math.floor(maxPaths) : readManifestMaxPaths(),
    capturedPaths: Number.isFinite(capturedPaths) && capturedPaths >= 0 ? Math.floor(capturedPaths) : 0,
  };
  if (!out.incomplete && out.capturedPaths >= out.totalPaths && out.totalPaths > 0) return null;
  return out;
}

/**
 * Deterministic content fingerprint without following symlinked directories.
 *
 * @param {string} absPath
 * @param {string} repoRoot
 * @param {string} relPath
 * @returns {string}
 */
function hashPathForLeafManifest(absPath, repoRoot, relPath) {
  if (!fs.existsSync(absPath)) return 'deleted';
  let st;
  try {
    st = fs.lstatSync(absPath);
  } catch (error) {
    const code = error instanceof Error ? /** @type {any} */ (error).code : 'lstat_failed';
    return `err:${String(code || 'lstat_failed').slice(0, 24)}`;
  }
  if (st.isSymbolicLink()) {
    try {
      const target = fs.readlinkSync(absPath);
      return createHash('sha256').update(`symlink:${target}`, 'utf8').digest('hex').slice(0, MANIFEST_HASH_BYTES);
    } catch (error) {
      const code = error instanceof Error ? /** @type {any} */ (error).code : 'readlink_failed';
      return `err:${String(code || 'readlink_failed').slice(0, 24)}`;
    }
  }
  if (st.isDirectory()) {
    return createHash('sha256').update(`dir:${st.mode}:${st.size}`, 'utf8').digest('hex').slice(0, MANIFEST_HASH_BYTES);
  }
  if (!st.isFile()) {
    return createHash('sha256').update(`node:${st.mode}:${st.size}`, 'utf8').digest('hex').slice(0, MANIFEST_HASH_BYTES);
  }
  try {
    const buf = fs.readFileSync(absPath);
    return createHash('sha256').update(buf).digest('hex').slice(0, MANIFEST_HASH_BYTES);
  } catch (error) {
    const gitHash = runGit(['hash-object', relPath], repoRoot, { allowFailure: true }).stdout.trim();
    if (gitHash) return gitHash.slice(0, MANIFEST_HASH_BYTES);
    const code = error instanceof Error ? /** @type {any} */ (error).code : 'read_failed';
    return `err:${String(code || 'read_failed').slice(0, 24)}`;
  }
}

/**
 * @param {string} root
 * @param {string[]} files
 * @returns {Generator<void, Record<string, string>, void>}
 */
function* hashLeafManifest(root, files) {
  /** @type {Record<string, string>} */
  const manifest = {};
  for (const rel of files) {
    manifest[rel] = hashPathForLeafManifest(path.join(root, rel), root, rel);
    yield;
  }
  return manifest;
}

/**
 * Hash every tracked and changed file of a project without holding the event loop.
 *
 * @param {string} cwd
 * @returns {Promise<{ manifest: Record<string, string>, capture: { incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number } }>}
 */
export async function captureProjectLeafManifestWithMeta(cwd) {
  const root = path.resolve(String(cwd || '').trim() || process.cwd());
  const [ls, status] = await Promise.all([
    runGitAsync(['ls-files', '-z'], root, { allowFailure: true }),
    listWorktreeStatusEntriesAsync(root),
  ]);
  const paths = new Set(ls.stdout.split('\0').filter(Boolean));
  for (const entry of status) paths.add(entry.path);
  const sorted = [...paths].sort();
  const maxPaths = readManifestMaxPaths();
  const capped = sorted.length > maxPaths;
  const selected = capped ? sorted.slice(0, maxPaths) : sorted;
  if (capped) {
    logDelegationEvent('leaf-material-manifest-truncated', {}, { workspaceFolder: root, pathCount: sorted.length, maxPaths });
  }
  return {
    manifest: await runInSlices(hashLeafManifest(root, selected)),
    capture: {
      incomplete: capped,
      totalPaths: sorted.length,
      maxPaths,
      capturedPaths: selected.length,
    },
  };
}

/**
 * @param {string} cwd
 * @returns {Promise<Record<string, string>>}
 */
export async function captureProjectLeafManifest(cwd) {
  return (await captureProjectLeafManifestWithMeta(cwd)).manifest;
}

/**
 * Guard leaf checkpoint git mutations to prepared todo worktree branches only.
 *
 * @param {string} worktreePath
 * @param {string} branch
 */
export function assertSafeLeafCheckpointWorktree(worktreePath, branch) {
  const branchName = String(branch ?? '').trim();
  if (!branchName.includes(LEAF_CHECKPOINT_BRANCH_INFIX)) {
    throw new Error('checkpoint_branch_prefix_rejected');
  }
  const cwd = path.resolve(String(worktreePath ?? '').trim());
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error('checkpoint_worktree_missing');
  }
  const headRef = runGit(['symbolic-ref', '--short', 'HEAD'], cwd, { allowFailure: true }).stdout.trim();
  if (!headRef || headRef !== branchName) {
    throw new Error('checkpoint_head_branch_mismatch');
  }
}

/**
 * @param {string} cwd
 * @param {Record<string, string>} baseManifest
 * @returns {Promise<{ changedPaths: string[], current: Record<string, string> }>}
 */
export async function diffProjectLeafManifest(cwd, baseManifest) {
  const current = await captureProjectLeafManifest(cwd);
  const base = baseManifest && typeof baseManifest === 'object' ? baseManifest : {};
  const allPaths = new Set([...Object.keys(base), ...Object.keys(current)]);
  const changedPaths = [];
  for (const filePath of allPaths) {
    if (base[filePath] !== current[filePath]) changedPaths.push(filePath);
  }
  changedPaths.sort();
  return { changedPaths, current };
}

/** Untracked files larger than this are listed as paths but never scanned for added lines. */
const LEAF_DIFF_UNTRACKED_MAX_BYTES = 256 * 1024;
const LEAF_DIFF_MAX_ADDED_LINES = 2000;
/** Lesson selection runs at delegation start: a stuck git must not hold it for the default 30 s. */
const LEAF_DIFF_GIT_TIMEOUT_MS = 5000;

/**
 * Added lines of a `git diff --unified=0` patch. File headers (`+++ `/`--- `)
 * are recognised only before the first hunk of each `diff --git` section, so a
 * real added line such as `++i;` (patch line `+++i;`) is kept.
 *
 * @param {string} patch
 * @param {number} limit
 * @returns {string[]}
 */
function parseAddedLines(patch, limit) {
  /** @type {string[]} */
  const added = [];
  let inHunk = false;
  for (const raw of patch.split('\n')) {
    if (added.length >= limit) break;
    if (raw.startsWith('diff --git ')) { inHunk = false; continue; }
    if (raw.startsWith('@@')) { inHunk = true; continue; }
    if (!inHunk) continue;
    if (raw.startsWith('+')) added.push(raw.slice(1).replace(/\r$/, ''));
  }
  return added;
}

/**
 * Read what the leaf changed, for lesson selection. Worktree mode returns the
 * changed paths plus (when `wantAddedLines`) the added lines of
 * `git diff <baseCommit>` (untracked files count as additions). Project mode
 * returns only the changed paths: the manifest stores hashes, so there is no
 * text to match `diffPatterns` against. Async git with a short timeout; any
 * error yields no diff info because lessons are additive and must never fail a
 * delegation start. A failed patch call keeps the paths and returns no lines.
 *
 * @param {Record<string, any> | null | undefined} material normalized leaf material
 * @param {string} executionFolder
 * @param {{ wantAddedLines?: boolean }} [options]
 * @returns {Promise<{ paths: string[], addedLines: string[] }>}
 */
export async function readLeafDiffForLessons(material, executionFolder, options = {}) {
  const empty = { paths: [], addedLines: [] };
  const folder = String(executionFolder || '').trim();
  if (!material || !folder) return empty;
  const wantAddedLines = options.wantAddedLines !== false;
  const git = { allowFailure: true, timeoutMs: LEAF_DIFF_GIT_TIMEOUT_MS };
  try {
    if (material.mode === 'worktree' && material.baseCommit) {
      const base = String(material.baseCommit);
      const [names, patch, untracked] = await Promise.all([
        runGitAsync(['-c', 'core.quotePath=false', 'diff', '--name-only', base], folder, git),
        wantAddedLines
          ? runGitAsync(['-c', 'core.quotePath=false', 'diff', '--no-color', '--unified=0', '--no-ext-diff', base], folder, git)
          : Promise.resolve(null),
        runGitAsync(['-c', 'core.quotePath=false', 'ls-files', '--others', '--exclude-standard'], folder, git),
      ]);
      if (names.status !== 0) return empty;
      const lines = (/** @type {{ stdout: string }} */ out) => out.stdout.split('\n').map((row) => row.trim()).filter(Boolean);
      const untrackedPaths = untracked.status === 0 ? lines(untracked) : [];
      const paths = [...new Set([...lines(names), ...untrackedPaths])].sort();
      if (!patch || patch.status !== 0) return { paths, addedLines: [] };
      const addedLines = parseAddedLines(patch.stdout, LEAF_DIFF_MAX_ADDED_LINES);
      for (const rel of untrackedPaths) {
        if (addedLines.length >= LEAF_DIFF_MAX_ADDED_LINES) break;
        try {
          const abs = path.join(folder, rel);
          const st = await fs.promises.stat(abs);
          if (!st.isFile() || st.size > LEAF_DIFF_UNTRACKED_MAX_BYTES) continue;
          const text = await fs.promises.readFile(abs, 'utf8');
          if (text.includes('\0')) continue;
          addedLines.push(...text.split('\n').map((row) => row.replace(/\r$/, '')).slice(0, LEAF_DIFF_MAX_ADDED_LINES - addedLines.length));
        } catch { /* unreadable untracked file: skip */ }
      }
      return { paths, addedLines };
    }
    if (material.mode === 'project' && material.baseManifest) {
      const { changedPaths } = await diffProjectLeafManifest(folder, /** @type {Record<string, string>} */ (material.baseManifest));
      return { paths: changedPaths, addedLines: [] };
    }
  } catch { /* fall through: no diff info */ }
  return empty;
}

/**
 * @param {string} worktreePath
 * @param {string} baseCommit
 * @returns {Promise<string>}
 */
export async function readWorktreeLeafMaterialRevision(worktreePath, baseCommit) {
  const base = String(baseCommit || '').trim();
  const folder = String(worktreePath || '').trim();
  if (!folder || !base) return '';
  try {
    const head = (await runGitAsync(['rev-parse', '--short=12', 'HEAD'], folder, { allowFailure: true })).stdout.trim();
    if (!head) return '';
    const diff = (await runGitAsync(['diff', '--name-only', base, 'HEAD'], folder, { allowFailure: true })).stdout;
    return formatWorktreeLeafMaterialRevision(head, base, diff, await listDirtyWorktreePathsAsync(folder));
  } catch {
    return '';
  }
}

/**
 * @param {string} head
 * @param {string} base
 * @param {string} diffNames `git diff --name-only` output
 * @param {string[]} dirty
 * @returns {string}
 */
function formatWorktreeLeafMaterialRevision(head, base, diffNames, dirty) {
  const committed = diffNames.split('\n').map((row) => row.trim()).filter(Boolean);
  const scope = [...new Set([...committed, ...dirty])].sort().join('\n');
  const stamp = createHash('sha256').update(scope, 'utf8').digest('hex').slice(0, 8);
  return `${head}~${base.slice(0, 7)}+${stamp}`;
}

/**
 * @param {string} cwd
 * @param {Record<string, string>} baseManifest
 * @returns {Promise<string>}
 */
export async function readProjectLeafMaterialRevision(cwd, baseManifest) {
  const { changedPaths } = await diffProjectLeafManifest(cwd, baseManifest || {});
  if (changedPaths.length === 0) return 'proj+clean';
  const stamp = createHash('sha256').update(changedPaths.join('\n'), 'utf8').digest('hex').slice(0, 12);
  return `proj+${stamp}`;
}

/**
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} leaf
 * @returns {string}
 */
/**
 * When a prior sibling is already `done` but its async checkpoint has not landed
 * yet, wait for it (or write it) so the next leaf inherits the correct base.
 *
 * @param {{ dataDir: string, workspaceFolder: string, items: Record<string, any>[], leaf: Record<string, any> }} input
 * @returns {Promise<Record<string, any>[]>}
 */
async function flushPreviousSiblingLeafCheckpoint(input) {
  const parentId = readTodoParentId(input.leaf) || '';
  const myIndex = Number.isInteger(input.leaf?.siblingIndex) ? Number(input.leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const previous = (Array.isArray(input.items) ? input.items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(input.leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .filter((row) => String(row?.status || '') === 'done')
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0))[0];
  if (!previous || isSiblingIntegrated(previous)) return input.items;
  const material = normalizeTodoLeafMaterial(previous.leafMaterial);
  const hasCheckpoint = Boolean(
    String(material?.lastCheckpoint?.commit || '').trim()
    || (material?.lastCheckpoint?.manifest && typeof material.lastCheckpoint.manifest === 'object'),
  );
  if (hasCheckpoint) return input.items;
  if (!isLeafEligibleForCheckpoint(previous)) return input.items;
  await writeLeafMaterialCheckpoint({
    dataDir: input.dataDir,
    workspaceFolder: input.workspaceFolder,
    leafId: String(previous.id || '').trim(),
  });
  return (await loadTodosData(input.dataDir, input.workspaceFolder)).items;
}

/**
 * A sibling whose integration an operator (or the auto-integrator) confirmed has its work in the
 * target branch: its leaf checkpoint is no longer a base, and the next leaf bases on the target HEAD.
 *
 * @param {Record<string, any> | null | undefined} row
 * @returns {boolean}
 */
function isSiblingIntegrated(row) {
  return String(row?.integration?.state || '') === 'integrated';
}

/**
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} leaf
 * @returns {{ reason: string, siblingId: string } | null}
 */
function readSiblingCheckpointHandoffGap(items, leaf) {
  const parentId = readTodoParentId(leaf) || '';
  const myIndex = Number.isInteger(leaf?.siblingIndex) ? Number(leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const previous = (Array.isArray(items) ? items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .filter((row) => String(row?.status || '') === 'done')
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0))[0];
  if (!previous || isSiblingIntegrated(previous)) return null;
  const material = normalizeTodoLeafMaterial(previous.leafMaterial);
  const hasCheckpoint = Boolean(
    String(material?.lastCheckpoint?.commit || '').trim()
    || (material?.lastCheckpoint?.manifest && typeof material.lastCheckpoint.manifest === 'object'),
  );
  if (hasCheckpoint) return null;
  if (!isLeafEligibleForCheckpoint(previous)) {
    return { reason: 'previous_sibling_done_without_verified_pass', siblingId: String(previous.id || '').trim() };
  }
  const err = String(material?.lastCheckpoint?.error || '').trim();
  if (err) {
    return { reason: 'previous_sibling_checkpoint_failed', siblingId: String(previous.id || '').trim() };
  }
  return { reason: 'previous_sibling_checkpoint_missing', siblingId: String(previous.id || '').trim() };
}

/** True when the nearest earlier done sibling has a confirmed integration. */
function readPreviousSiblingIntegrated(/** @type {any} */ items, /** @type {any} */ leaf) {
  const parentId = readTodoParentId(leaf) || '';
  const myIndex = Number.isInteger(leaf?.siblingIndex) ? Number(leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const previous = (Array.isArray(items) ? items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .filter((row) => String(row?.status || '') === 'done')
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0))[0];
  return Boolean(previous) && isSiblingIntegrated(previous);
}

function readPreviousSiblingCheckpointCommit(/** @type {any} */ items, /** @type {any} */ leaf) {
  const parentId = readTodoParentId(leaf) || '';
  const myIndex = Number.isInteger(leaf?.siblingIndex) ? Number(leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const candidates = (Array.isArray(items) ? items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0));
  for (const row of candidates) {
    if (String(row?.status || '') !== 'done') continue;
    if (isSiblingIntegrated(row)) return '';
    const material = normalizeTodoLeafMaterial(row?.leafMaterial);
    const commit = String(material?.lastCheckpoint?.commit || '').trim();
    if (commit) return commit;
  }
  return '';
}

/**
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} leaf
 * @returns {Record<string, string>}
 */
function readPreviousSiblingCheckpointManifest(items, leaf) {
  const parentId = readTodoParentId(leaf) || '';
  const myIndex = Number.isInteger(leaf?.siblingIndex) ? Number(leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const candidates = (Array.isArray(items) ? items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0));
  for (const row of candidates) {
    if (String(row?.status || '') !== 'done') continue;
    if (isSiblingIntegrated(row)) return {};
    const material = normalizeTodoLeafMaterial(row?.leafMaterial);
    const manifest = material?.lastCheckpoint?.manifest;
    if (manifest && typeof manifest === 'object') return /** @type {Record<string, string>} */ (manifest);
  }
  return {};
}

/**
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} leaf
 * @returns {{ incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number } | null}
 */
function readPreviousSiblingCheckpointManifestCapture(items, leaf) {
  const parentId = readTodoParentId(leaf) || '';
  const myIndex = Number.isInteger(leaf?.siblingIndex) ? Number(leaf.siblingIndex) : Number.MAX_SAFE_INTEGER;
  const candidates = (Array.isArray(items) ? items : [])
    .filter((row) => readTodoParentId(row) === parentId)
    .filter((row) => String(row?.id || '') !== String(leaf?.id || ''))
    .filter((row) => (Number.isInteger(row?.siblingIndex) ? Number(row.siblingIndex) : 0) < myIndex)
    .sort((a, b) => (Number(b.siblingIndex) || 0) - (Number(a.siblingIndex) || 0));
  for (const row of candidates) {
    if (String(row?.status || '') !== 'done') continue;
    if (isSiblingIntegrated(row)) return null;
    const material = normalizeTodoLeafMaterial(row?.leafMaterial);
    const capture = material?.lastCheckpoint?.manifestCapture;
    if (capture && typeof capture === 'object') {
      return /** @type {{ incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number }} */ (capture);
    }
    const baseCapture = material?.baseManifestCapture;
    if (baseCapture && typeof baseCapture === 'object' && baseCapture.incomplete) {
      return /** @type {{ incomplete: boolean, totalPaths: number, maxPaths: number, capturedPaths: number }} */ (baseCapture);
    }
  }
  return null;
}

/**
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, policy?: Record<string, any> | null }} input
 * @returns {Promise<{ mode: 'worktree' | 'project', executionFolder: string, worktreeRecord?: Record<string, any> | null, worktreeRecordMissing?: boolean }>}
 */
export async function resolveLeafMaterialExecutionContext(input) {
  const dataDir = String(input.dataDir || '').trim();
  const workspaceFolder = String(input.workspaceFolder || '').trim();
  const leafId = String(input.leafId || '').trim();
  const items = (await loadTodosData(dataDir, workspaceFolder)).items;
  const leaf = items.find((row) => String(row?.id || '') === leafId);
  if (!leaf) return { mode: 'project', executionFolder: workspaceFolder, worktreeRecord: null };
  const { rootId, root } = resolveManualTodoRoot(items, leafId);
  const policy = resolveWatcherPolicyForLeafMaterial(dataDir, workspaceFolder, input.policy);
  const record = readLiveWorktreeRecord(rootId, dataDir);
  let mode = resolveManualTodoExecutionMode({ rootTodo: root, policy }).mode;
  if (!isExplicitProjectExecution(root) && record) {
    mode = 'worktree';
  }
  if (mode !== 'worktree') {
    return { mode: 'project', executionFolder: workspaceFolder, worktreeRecord: null, worktreeRecordMissing: false };
  }
  const worktreeRecordMissing = !record;
  if (worktreeRecordMissing) {
    logDelegationEvent('leaf-material-worktree-record-missing', {}, { todoId: leafId, workspaceFolder });
  }
  return {
    mode: 'worktree',
    executionFolder: String(record?.worktreePath || workspaceFolder).trim() || workspaceFolder,
    worktreeRecord: record,
    worktreeRecordMissing,
  };
}

/**
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, policy?: Record<string, any> | null }} input
 * @returns {Promise<Record<string, any> | null>}
 */
export async function ensureLeafMaterialBase(input) {
  if (!isLeafMaterialCheckpointEnabled()) return null;
  const dataDir = String(input.dataDir || '').trim();
  const workspaceFolder = String(input.workspaceFolder || '').trim();
  const leafId = String(input.leafId || '').trim();
  if (!dataDir || !workspaceFolder || !leafId) return null;
  const todo = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!todo) return null;
  const existing = normalizeTodoLeafMaterial(todo.leafMaterial);
  if (existing?.baseCapturedAt) return todo;
  const ctx = await resolveLeafMaterialExecutionContext({ dataDir, workspaceFolder, leafId, policy: input.policy });
  // A project-mode leaf in a folder that is not a Git repository has no
  // material to track; skip the baseline instead of failing the start.
  if (ctx.mode === 'project' && !await isGitRepositoryAsync(workspaceFolder)) {
    logDelegationEvent('leaf-material-skipped-not-git', {}, { todoId: leafId, workspaceFolder });
    return null;
  }
  let items = (await loadTodosData(dataDir, workspaceFolder)).items;
  items = await flushPreviousSiblingLeafCheckpoint({ dataDir, workspaceFolder, items, leaf: todo });
  const handoffGap = readSiblingCheckpointHandoffGap(items, todo);
  /** @type {Record<string, unknown>} */
  const leafMaterial = { mode: ctx.mode, baseCapturedAt: new Date().toISOString() };
  if (handoffGap) {
    leafMaterial.siblingCheckpointGap = handoffGap;
    logDelegationEvent('leaf-material-sibling-checkpoint-gap', {}, { todoId: leafId, workspaceFolder, ...handoffGap });
  }
  if (ctx.worktreeRecordMissing) {
    leafMaterial.worktreeRecordMissing = true;
  }
  if (ctx.mode === 'worktree') {
    const previous = readPreviousSiblingCheckpointCommit(items, todo);
    // After a confirmed integration the stored worktree base predates the target branch: use its HEAD.
    const integrated = readPreviousSiblingIntegrated(items, todo);
    const fallback = integrated ? '' : String(ctx.worktreeRecord?.baseCommit || '').trim();
    const baseCommit = previous || fallback || await resolveHeadCommitAsync(ctx.executionFolder);
    leafMaterial.baseCommit = baseCommit;
    leafMaterial.reviewRulesCommit = integrated
      ? await resolveHeadCommitAsync(workspaceFolder)
      : String(ctx.worktreeRecord?.baseCommit || '').trim() || await resolveHeadCommitAsync(workspaceFolder);
  } else {
    leafMaterial.reviewRulesCommit = await resolveHeadCommitAsync(workspaceFolder);
    const inherited = readPreviousSiblingCheckpointManifest(items, todo);
    if (Object.keys(inherited).length > 0) {
      leafMaterial.baseManifest = inherited;
      const inheritedCapture = readPreviousSiblingCheckpointManifestCapture(items, todo);
      if (inheritedCapture?.incomplete) leafMaterial.baseManifestCapture = inheritedCapture;
    } else {
      const captured = await captureProjectLeafManifestWithMeta(workspaceFolder);
      leafMaterial.baseManifest = captured.manifest;
      if (captured.capture.incomplete) leafMaterial.baseManifestCapture = captured.capture;
    }
  }
  // The awaits above can outlive the first read, so re-read the CAS token. A
  // concurrent run that already captured the base wins.
  const fresh = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!fresh) return null;
  if (normalizeTodoLeafMaterial(fresh.leafMaterial)?.baseCapturedAt) return fresh;
  return (await updateTodo(dataDir, workspaceFolder, leafId, {
    leafMaterial,
    expectedUpdatedAt: fresh.updatedAt,
  })).items.find((/** @type {any} */ row) => row.id === leafId) || null;
}

/**
 * @param {Record<string, any> | null | undefined} todo
 * @returns {boolean}
 */
function isLeafEligibleForCheckpoint(todo) {
  const review = /** @type {any} */ (normalizeTodoReview(todo?.review));
  return review?.code?.state === 'passed';
}

/** In-flight checkpoint writes keyed by workspace + leaf; a second request joins the first. */
const pendingLeafCheckpoints = new Map();

/** Resolves once every checkpoint started so far has finished (tests, shutdown). */
export async function settleLeafCheckpoints() {
  while (pendingLeafCheckpoints.size > 0) {
    await Promise.allSettled([...pendingLeafCheckpoints.values()]);
  }
}

/**
 * Write the leaf checkpoint. The Git work is asynchronous so a big worktree
 * never stalls the server loop; concurrent requests for one leaf share a single
 * write (two resets on one worktree would race).
 *
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, policy?: Record<string, any> | null }} input
 * @returns {Promise<Record<string, any> | null>}
 */
export function writeLeafMaterialCheckpoint(input) {
  const key = `${String(input.dataDir || '').trim()}\0${String(input.workspaceFolder || '').trim()}\0${String(input.leafId || '').trim()}`;
  const joined = pendingLeafCheckpoints.get(key);
  if (joined) return joined;
  const run = writeLeafMaterialCheckpointUnshared(input).finally(() => {
    if (pendingLeafCheckpoints.get(key) === run) pendingLeafCheckpoints.delete(key);
  });
  pendingLeafCheckpoints.set(key, run);
  return run;
}

/**
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, policy?: Record<string, any> | null }} input
 * @returns {Promise<Record<string, any> | null>}
 */
async function writeLeafMaterialCheckpointUnshared(input) {
  if (!isLeafMaterialCheckpointEnabled()) return null;
  const dataDir = String(input.dataDir || '').trim();
  const workspaceFolder = String(input.workspaceFolder || '').trim();
  const leafId = String(input.leafId || '').trim();
  if (!dataDir || !workspaceFolder || !leafId) return null;
  const todo = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!todo || String(todo.status || '') !== 'done') return null;
  if (!isLeafEligibleForCheckpoint(todo)) return null;
  const material = normalizeTodoLeafMaterial(todo.leafMaterial);
  if (!material?.baseCapturedAt) return null;
  const ctx = await resolveLeafMaterialExecutionContext({ dataDir, workspaceFolder, leafId, policy: input.policy });
  const now = new Date().toISOString();
  /** @type {Record<string, unknown>} */
  const lastCheckpoint = { at: now };
  try {
    if (ctx.mode === 'worktree') {
      let verifiedTrailer = 'Verified-by: none';
      try {
        verifiedTrailer = await readLatestLeafVerifiedByTrailer({ workspaceFolder, dataDir, leafId });
      } catch {}
      const record = ctx.worktreeRecord;
      if (!record?.worktreePath || !record?.branch) {
        throw new Error('missing_worktree_record');
      }
      const registeredPath = path.resolve(String(record.worktreePath || '').trim());
      const executionPath = path.resolve(String(ctx.executionFolder || '').trim());
      if (!registeredPath || registeredPath !== executionPath) {
        throw new Error('checkpoint_worktree_path_mismatch');
      }
      assertSafeLeafCheckpointWorktree(record.worktreePath, record.branch);
      const result = await createWorktreeLeafCheckpointAsync(record.worktreePath, leafId, record.branch, verifiedTrailer);
      lastCheckpoint.commit = result.commit;
      material.lastCheckpoint = lastCheckpoint;
      delete material.partialPaths;
    } else {
      const captured = await captureProjectLeafManifestWithMeta(workspaceFolder);
      lastCheckpoint.manifest = captured.manifest;
      if (captured.capture.incomplete) lastCheckpoint.manifestCapture = captured.capture;
      material.lastCheckpoint = lastCheckpoint;
      delete material.partialPaths;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error ?? 'checkpoint_failed');
    lastCheckpoint.error = message.slice(0, 500);
    material.lastCheckpoint = lastCheckpoint;
    logDelegationEvent('leaf-material-checkpoint-failed', {}, { todoId: leafId, workspaceFolder, message });
  }
  // The Git work above can outlive the first read; merge into the current row
  // so a concurrent edit does not turn the CAS token stale.
  const current = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!current || String(current.status || '') !== 'done') return null;
  const currentMaterial = normalizeTodoLeafMaterial(current.leafMaterial) || material;
  currentMaterial.lastCheckpoint = material.lastCheckpoint;
  if (!material.partialPaths) delete currentMaterial.partialPaths;
  return (await updateTodo(dataDir, workspaceFolder, leafId, {
    leafMaterial: currentMaterial,
    expectedUpdatedAt: current.updatedAt,
  })).items.find((/** @type {any} */ row) => row.id === leafId) || null;
}

/**
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, executionFolder: string, delegation: Record<string, any> }} input
 * @returns {Promise<void>}
 */
export async function updateLeafMaterialPartialPaths(input) {
  if (!isLeafMaterialCheckpointEnabled()) return;
  const delegation = input.delegation;
  if (!isImplementationWorkDelegationRow(delegation)) return;
  if (!isTerminalDelegationStatus(delegation?.status)) return;
  const status = String(delegation?.status || '').trim();
  const dataDir = String(input.dataDir || '').trim();
  const workspaceFolder = String(input.workspaceFolder || '').trim();
  const leafId = String(input.leafId || '').trim();
  if (!dataDir || !workspaceFolder || !leafId) return;
  const todo = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!todo) return;
  const material = normalizeTodoLeafMaterial(todo.leafMaterial) || { mode: 'project', baseCapturedAt: new Date().toISOString() };
  if (status === 'completed') {
    if (!Array.isArray(material.partialPaths) || material.partialPaths.length === 0) return;
    delete material.partialPaths;
    await updateTodo(dataDir, workspaceFolder, leafId, {
      leafMaterial: material,
      expectedUpdatedAt: todo.updatedAt,
    });
    return;
  }
  if (status !== 'failed' && status !== 'interrupted') return;
  const folder = String(input.executionFolder || workspaceFolder).trim() || workspaceFolder;
  /** @type {any[]} */
  let partialPaths = [];
  if (material.mode === 'worktree' && material.baseCommit) {
    const diffNames = (await runGitAsync(['diff', '--name-only', String(material.baseCommit), 'HEAD'], folder, { allowFailure: true })).stdout
      .split('\n')
      .map((row) => row.trim())
      .filter(Boolean);
    partialPaths = [...new Set([...diffNames, ...await listDirtyWorktreePathsAsync(folder)])].sort();
  } else if (material.baseManifest) {
    partialPaths = (await diffProjectLeafManifest(folder, /** @type {Record<string, string>} */ (material.baseManifest))).changedPaths;
  }
  if (partialPaths.length === 0) return;
  // Re-read after the Git awaits so the CAS token is current.
  const current = await getTodoById(dataDir, workspaceFolder, leafId);
  if (!current) return;
  const currentMaterial = normalizeTodoLeafMaterial(current.leafMaterial) || material;
  currentMaterial.partialPaths = partialPaths;
  await updateTodo(dataDir, workspaceFolder, leafId, {
    leafMaterial: currentMaterial,
    expectedUpdatedAt: current.updatedAt,
  });
}

/**
 * @param {Record<string, any> | null | undefined} todo
 * @param {string} executionFolder
 * @returns {Promise<string>}
 */
export async function readLeafScopedMaterialRevisionForTodo(todo, executionFolder) {
  const material = normalizeTodoLeafMaterial(todo?.leafMaterial);
  if (!material?.baseCapturedAt) return '';
  const folder = String(executionFolder || '').trim();
  if (!folder) return '';
  if (material.mode === 'worktree' && material.baseCommit) {
    return readWorktreeLeafMaterialRevision(folder, String(material.baseCommit));
  }
  if (material.mode === 'project' && material.baseManifest) {
    return readProjectLeafMaterialRevision(folder, /** @type {Record<string, string>} */ (material.baseManifest));
  }
  return '';
}

/**
 * @param {Record<string, any> | null | undefined} todo
 * @returns {string}
 */
export function buildLeafMaterialPromptBlock(todo) {
  const material = normalizeTodoLeafMaterial(todo?.leafMaterial);
  if (!material?.baseCapturedAt) return '';
  const lines = ['[LEAF MATERIAL BASE]', 'Scope review and fixes to material changed for this leaf only.'];
  const partial = Array.isArray(material.partialPaths) ? material.partialPaths : [];
  if (partial.length > 0) {
    lines.push('Partial leaf work from the last interrupted/failed run (verify before continuing):');
    for (const filePath of partial.slice(0, 80)) lines.push(`- ${filePath}`);
    if (partial.length > 80) lines.push(`… and ${partial.length - 80} more path(s).`);
  }
  if (material.mode === 'worktree' && material.baseCommit) {
    lines.push(`Diff base commit (previous successful leaf checkpoint or worktree prepare base): ${material.baseCommit}`);
    lines.push(`Run \`git diff ${material.baseCommit}\` (and include unstaged/untracked changes) for the leaf delta.`);
  } else   if (material.mode === 'project' && material.baseManifest) {
    if (partial.length === 0) {
      lines.push('Project execution: leaf diff is the set of paths whose content hash changed since the leaf base manifest captured at leaf start (includes pre-existing dirty files in the base, not in the delta).');
    }
    const capture = material.baseManifestCapture && typeof material.baseManifestCapture === 'object'
      ? /** @type {{ incomplete?: boolean, totalPaths?: number, maxPaths?: number, capturedPaths?: number }} */ (material.baseManifestCapture)
      : null;
    if (capture?.incomplete) {
      lines.push(
        `WARNING: Leaf base manifest is incomplete (captured ${capture.capturedPaths ?? '?'} of ${capture.totalPaths ?? '?'} repo paths; cap ${capture.maxPaths ?? '?'}). `
        + 'The leaf delta may omit changed paths outside the captured set — do not treat the diff as exhaustive.',
      );
    }
  }
  if (material.worktreeRecordMissing) {
    lines.push(
      'WARNING: Worktree execution is configured but no live worktree registry record exists for this todo root; '
      + 'leaf material runs against the project folder. Git leaf checkpoints are refused (checkpoint_error=missing_worktree_record) until a worktree is prepared.',
    );
  }
  const gap = material.siblingCheckpointGap && typeof material.siblingCheckpointGap === 'object'
    ? /** @type {{ reason?: string, siblingId?: string }} */ (material.siblingCheckpointGap)
    : null;
  if (gap?.reason) {
    lines.push(`Sibling checkpoint handoff: ${gap.reason}${gap.siblingId ? ` (sibling ${gap.siblingId.slice(0, 8)})` : ''}.`);
  }
  return lines.join('\n');
}

/**
 * @param {Record<string, any> | null | undefined} todo
 * @returns {string}
 */
export function formatTodoLeafMaterialDiagnostics(todo) {
  const material = normalizeTodoLeafMaterial(todo?.leafMaterial);
  if (!material) return 'leaf_material: -';
  const parts = [`mode=${material.mode}`];
  if (material.baseCommit) parts.push(`base=${String(material.baseCommit).slice(0, 12)}`);
  if (material.lastCheckpoint?.commit) parts.push(`checkpoint=${String(material.lastCheckpoint.commit).slice(0, 12)}`);
  if (material.lastCheckpoint?.error) parts.push(`checkpoint_error=${String(material.lastCheckpoint.error).slice(0, 80)}`);
  if (Array.isArray(material.partialPaths) && material.partialPaths.length > 0) {
    parts.push(`partial_files=${material.partialPaths.length}`);
  }
  const gap = material.siblingCheckpointGap && typeof material.siblingCheckpointGap === 'object'
    ? /** @type {{ reason?: string }} */ (material.siblingCheckpointGap)
    : null;
  if (gap?.reason) parts.push(`sibling_gap=${String(gap.reason).slice(0, 48)}`);
  const capture = material.baseManifestCapture && typeof material.baseManifestCapture === 'object'
    ? /** @type {{ incomplete?: boolean, capturedPaths?: number, totalPaths?: number }} */ (material.baseManifestCapture)
    : null;
  if (capture?.incomplete) {
    parts.push(`manifest_incomplete=${capture.capturedPaths ?? 0}/${capture.totalPaths ?? 0}`);
  }
  if (material.worktreeRecordMissing) parts.push('worktree_record_missing=true');
  return `leaf_material: ${parts.join(' ')}`;
}

/**
 * @param {{ dataDir: string, workspaceFolder: string, todo: Record<string, any>, previousStatus: string }} input
 * @returns {void}
 */
/**
 * @param {{ dataDir: string, workspaceFolder: string, leafId: string, clientRevision?: string }} input
 * @returns {Promise<string>}
 */
export async function resolveWorkflowMaterialRevisionForLeaf(input) {
  const leafId = String(input.leafId || '').trim();
  const workspaceFolder = String(input.workspaceFolder || '').trim();
  const clientRevision = String(input.clientRevision || '').trim();
  if (!leafId || !workspaceFolder) return clientRevision;
  const dataDir = String(input.dataDir || '').trim();
  const todo = await getTodoById(dataDir, workspaceFolder, leafId);
  const ctx = await resolveLeafMaterialExecutionContext({ dataDir, workspaceFolder, leafId });
  const scoped = await readLeafScopedMaterialRevisionForTodo(todo, ctx.executionFolder);
  return scoped || clientRevision;
}

export function handleTodoLeafMaterialOnStatusChange(/** @type {any} */ input) {
  const todo = input.todo;
  const previousStatus = String(input.previousStatus || '').trim();
  const nextStatus = String(todo?.status || '').trim();
  if (previousStatus === nextStatus) return;
  if (nextStatus !== 'done') return;
  // Fire-and-forget by design: this runs inside a synchronous todo write, and
  // callers that need the result await `settleLeafCheckpoints()` or the shared
  // write via `writeLeafMaterialCheckpoint`.
  writeLeafMaterialCheckpoint({
    dataDir: input.dataDir,
    workspaceFolder: input.workspaceFolder,
    leafId: String(todo.id || '').trim(),
  }).catch((error) => {
    logDelegationEvent('leaf-material-checkpoint-failed', {}, {
      todoId: String(todo.id || '').trim(),
      workspaceFolder: input.workspaceFolder,
      message: error instanceof Error ? error.message : String(error),
    });
  });
}
