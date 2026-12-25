import { createHash } from 'node:crypto';
import { lstat, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isGitOwnershipRefusal, resolveCommitAsync, resolveRepositoryIdentityAsync, resolveRepositoryRootAsync, runGitAsync } from './worktree/git-worktree.ts';
import { WORKTREE_ERROR_CODES } from './worktree/worktree-errors.ts';

/**
 * Name an ownership refusal explicitly; any other Git failure keeps the
 * caller's fallback reason.
 * @param {unknown} error
 * @param {string} fallback
 * @returns {string}
 */
function classifyGitFailure(error, fallback) {
  const source = /** @type {{ code?: unknown, message?: unknown }} */ (error);
  if (source?.code === WORKTREE_ERROR_CODES.GIT_OWNERSHIP || isGitOwnershipRefusal(source?.message)) return 'git_ownership';
  return fallback;
}

function readText(/** @type {any} */ value) {
  return String(value ?? '').trim();
}

/**
 * Fingerprint task material and execution generation, excluding cosmetic title
 * and unrelated metadata edits.
 * @param {any} todo
 * @returns {string}
 */
export function fingerprintTodoMaterial(todo) {
  return createHash('sha256').update(JSON.stringify({
    body: String(todo?.body || ''),
    plan: String(todo?.planStoredMarkdown ?? todo?.plan?.markdown ?? ''),
    chatId: readText(todo?.chatId),
    attemptId: readText(todo?.execution?.attemptId),
    cycleId: readText(todo?.execution?.cycleId),
  })).digest('hex');
}

/**
 * Fingerprint the identity and material of every TODO in a tree.
 * @param {any[]} items
 * @param {string} rootId
 * @returns {string}
 */
export function fingerprintTodoTree(items, rootId) {
  const rows = Array.isArray(items) ? items : [];
  const byId = new Map(rows.map((row) => [readText(row?.id), row]));
  const children = new Map();
  for (const row of rows) {
    const parentId = readText(row?.parentId);
    if (!parentId) continue;
    const group = children.get(parentId) || [];
    group.push(row);
    children.set(parentId, group);
  }
  return fingerprintIndexedTodoTree(byId, children, rootId);
}

/**
 * Use the same canonical ordering and material as a standalone proof, but
 * share the caller's indexes across all proofs in one list snapshot.
 * @param {Map<string, any>} byId
 * @param {Map<string, any[]>} children
 * @param {string} rootId
 * @param {typeof fingerprintTodoMaterial} [materialOf]
 */
export function fingerprintIndexedTodoTree(byId, children, rootId, materialOf = fingerprintTodoMaterial) {
  const root = readText(rootId);
  const included = new Set();
  const pending = [root];
  while (pending.length) {
    const id = pending.pop();
    if (!id || included.has(id) || !byId.has(id)) continue;
    included.add(id);
    for (const row of children.get(id) || []) pending.push(readText(row?.id));
  }
  const material = [...included].sort().map((id) => ({
    id,
    parentId: readText(byId.get(id)?.parentId),
    fingerprint: materialOf(byId.get(id)),
  }));
  return createHash('sha256').update(JSON.stringify(material)).digest('hex');
}

/**
 * Build a one-click proof from the workspace itself: the current local branch,
 * its HEAD commit, and the human's click as the attestation. This reads Git
 * only. A detached HEAD cannot name a target branch, so it is refused.
 * @param {{ workspaceFolder: string, executionFolder?: string, todoId: string, materialRevision?: string, scope?: string }} input
 * @returns {Promise<{ ok: true, proof: any } | { ok: false, reason: string }>}
 */
export async function deriveSimpleTodoIntegrationProof(input, repository = createProofRepositoryLookup()) {
  try {
    const repoRoot = await repository(input);
    if (!repoRoot) return { ok: false, reason: 'repository_mismatch' };
    // runGit scopes safe.directory to this checkout, so a repo owned by another
    // uid than the server ("dubious ownership") still resolves.
    const branch = (await runGitAsync(['symbolic-ref', '--short', '-q', 'HEAD'], repoRoot, { timeoutMs: 5000 })).stdout.trim();
    const head = await resolveCommitAsync('HEAD', repoRoot);
    if (!branch || !head) return { ok: false, reason: 'target_ref_missing' };
    return {
      ok: true,
      proof: {
        targetBranch: branch,
        targetCommit: head,
        sourceCommit: head,
        materialRevision: readText(input.materialRevision) || head,
        changeRef: `manual confirmation: TODO ${readText(input.todoId)} on ${branch}@${head.slice(0, 12)}`,
        changeAttested: true,
        scope: readText(input.scope) === 'tree' ? 'tree' : 'task',
      },
    };
  } catch (error) {
    return { ok: false, reason: classifyGitFailure(error, 'target_ref_missing') };
  }
}

/**
 * Resolve an operator's commit assertion on the workspace target branch. Squash
 * commits attest to the task change, so the source worktree HEAD need not be an
 * ancestor. Git reachability verifies the assertion's destination only.
 * @param {{ workspaceFolder: string, executionFolder?: string, todoId: string, commit: string, materialRevision?: string, scope?: string }} input
 * @returns {Promise<{ ok: true, proof: any } | { ok: false, reason: string }>}
 */
export async function deriveCommittedTodoIntegrationProof(input, repository = createProofRepositoryLookup()) {
  const commit = readText(input.commit);
  if (!/^[a-f0-9]{4,64}$/i.test(commit)) return { ok: false, reason: 'invalid_commit' };
  const derived = await deriveSimpleTodoIntegrationProof(input, repository);
  if (!derived.ok) return derived;
  try {
    const repoRoot = await repository(input);
    if (!repoRoot) return { ok: false, reason: 'repository_mismatch' };
    const targetCommit = await resolveCommitAsync(commit, repoRoot);
    if (!targetCommit) return { ok: false, reason: 'target_ref_missing' };
    const branches = (await runGitAsync(['branch', '--contains', targetCommit, '--format=%(refname)'], repoRoot, { timeoutMs: 5000 })).stdout.split('\n').map(readText);
    if (!branches.includes(`refs/heads/${derived.proof.targetBranch}`)) {
      return { ok: false, reason: 'target_commit_not_on_branch' };
    }
    return { ok: true, proof: {
      ...derived.proof,
      targetCommit,
      sourceCommit: targetCommit,
      materialRevision: readText(input.materialRevision) || targetCommit,
      changeRef: `operator confirmation: TODO ${readText(input.todoId)} in ${targetCommit}`,
    } };
  } catch (error) {
    return { ok: false, reason: classifyGitFailure(error, 'target_ref_missing') };
  }
}

// Scope this lookup to one confirmation. Never cache HEAD, branches or commit checks.
export function createProofRepositoryLookup() {
  /** @type {Map<string, ReturnType<typeof resolveRepositoryIdentityAsync>>} */
  const identities = new Map();
  /** @param {string} folder */
  function identity(folder) {
    const existing = identities.get(folder);
    if (existing) return existing;
    const pending = resolveRepositoryIdentityAsync(folder);
    identities.set(folder, pending);
    return pending;
  }
  /** @param {{ workspaceFolder: string, executionFolder?: string }} input */
  return async ({ workspaceFolder, executionFolder }) => {
    if (!executionFolder) return resolveRepositoryRootAsync(workspaceFolder);
    const workspace = await identity(workspaceFolder);
    if (!workspace) return null;
    const execution = await identity(executionFolder);
    return workspace.commonDir === execution?.commonDir ? workspace.root : null;
  };
}

/** @param {string} workspaceFolder @param {string} executionFolder */
export async function todoRepositoryMatches(workspaceFolder, executionFolder = workspaceFolder) {
  if (!workspaceFolder || !executionFolder) return false;
  return !!(await createProofRepositoryLookup()({ workspaceFolder, executionFolder }));
}

/**
 * Validate a human supplied task-to-commit assertion against the named local
 * branch. This reads Git only; it never updates refs or the working tree.
 * @param {{ workspaceFolder: string, executionFolder?: string, requireHeadMatch?: boolean, targetBranch: unknown, targetCommit: unknown, sourceCommit: unknown, materialRevision: unknown, changeRef: unknown, changeAttested: unknown, scope?: unknown, todoId?: unknown, todoItems?: any[], cycleId?: unknown, source?: string, now?: string }} input
 * @returns {Promise<{ ok: true, evidence: any } | { ok: false, reason: string }>}
 */
export async function verifyTodoIntegrationProof(input, repository = createProofRepositoryLookup()) {
  const targetBranch = readText(input.targetBranch);
  const targetCommitInput = readText(input.targetCommit);
  const sourceCommitInput = readText(input.sourceCommit);
  const materialRevision = readText(input.materialRevision);
  const changeRef = readText(input.changeRef);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(targetBranch)
    || targetBranch.includes('..') || targetBranch.endsWith('/') || targetBranch.endsWith('.lock')) {
    return { ok: false, reason: 'invalid_target_branch' };
  }
  if (!/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(targetCommitInput)
    || !/^[a-f0-9]{40}([a-f0-9]{24})?$/i.test(sourceCommitInput)) {
    return { ok: false, reason: 'full_commit_required' };
  }
  if (!materialRevision || !changeRef || input.changeAttested !== true) {
    return { ok: false, reason: 'task_change_link_required' };
  }
  try {
    const repoRoot = await repository(input);
    if (!repoRoot) return { ok: false, reason: 'repository_mismatch' };
    const targetCommit = await resolveCommitAsync(targetCommitInput, repoRoot);
    const sourceCommit = sourceCommitInput === targetCommitInput ? targetCommit : await resolveCommitAsync(sourceCommitInput, repoRoot);
    const branchCommit = await resolveCommitAsync(`refs/heads/${targetBranch}`, repoRoot);
    if (!targetCommit || !sourceCommit || !branchCommit) return { ok: false, reason: 'target_ref_missing' };
    if (input.requireHeadMatch === true && await resolveCommitAsync('HEAD', repoRoot) !== targetCommit) {
      return { ok: false, reason: 'target_head_mismatch' };
    }
    // Exit 1 is git's "not an ancestor" answer; anything else (timeout, lock,
    // crash) says nothing about the branch and must not be reported as if it did.
    const ancestry = await runGitAsync(['merge-base', '--is-ancestor', targetCommit, branchCommit], repoRoot, { timeoutMs: 5000, allowFailure: true });
    if (ancestry.status !== 0) {
      if (ancestry.status === 1 && !ancestry.incomplete) return { ok: false, reason: 'target_commit_not_on_branch' };
      if (isGitOwnershipRefusal(ancestry.stderr)) return { ok: false, reason: 'git_ownership' };
      return { ok: false, reason: 'git_unavailable' };
    }
    return {
      ok: true,
      evidence: {
        targetBranch,
        targetCommit,
        sourceCommit,
        materialRevision,
        cycleId: readText(input.cycleId),
        source: readText(input.source) || 'human_project',
        confirmedAt: readText(input.now) || new Date().toISOString(),
        changeRef: changeRef.slice(0, 500),
        changeAttested: true,
        branchVerified: true,
        verification: 'target_commit_reachable_from_local_branch',
        ...(readText(input.scope) === 'tree' ? {
          scope: 'tree',
          treeMaterialFingerprint: fingerprintTodoTree(/** @type {any} */ (input.todoItems), /** @type {any} */ (input.todoId)),
        } : {}),
      },
    };
  } catch (error) {
    return { ok: false, reason: classifyGitFailure(error, 'git_unavailable') };
  }
}

/**
 * Regular-file blobs of the listed paths in one commit.
 * @param {string} root
 * @param {string} commit
 * @param {string[]} files
 * @returns {Promise<Map<string, string>>}
 */
async function readFileBlobs(root, commit, files) {
  const rows = (await runGitAsync(['ls-tree', '-z', '--full-tree', commit, '--', ...files.map((file) => `:(literal)${file}`)], root, { timeoutMs: 15000 })).stdout;
  const blobs = new Map();
  for (const row of rows.split('\0')) {
    const tab = row.indexOf('\t');
    const [mode, , id] = row.slice(0, tab).split(' ');
    if (tab > 0 && mode.startsWith('100')) blobs.set(row.slice(tab + 1), id);
  }
  return blobs;
}

/**
 * Three-way check per file: base is the worktree HEAD, one side the target
 * commit, the other the working file. The change is in the target only when
 * the merge is clean and equals the target version. A new file, a symlink, a
 * binary file, a line-ending-only change or a conflict stays pending.
 * Line endings are normalized first: with `core.autocrlf` the working file has
 * CRLF while the blobs have LF.
 *
 * @param {{ repoRoot: string, worktreeRoot: string, targetCommit: string, files: string[] }} input
 * @returns {Promise<string[]>} the files whose change is not proven to be in the target
 */
async function findChangesMissingFromTarget({ repoRoot, worktreeRoot, targetCommit, files }) {
  if (!files.length) return [];
  const base = await readFileBlobs(worktreeRoot, 'HEAD', files);
  const target = await readFileBlobs(repoRoot, targetCommit, files);
  const scratch = await mkdtemp(join(tmpdir(), 'cretli-merge-check-'));
  try {
    /** @param {string} file */
    async function missing(file) {
      const baseId = base.get(file);
      const targetId = target.get(file);
      // The working hash differs. If the target still contains the base blob,
      // it cannot include this edit, so no three-way merge is necessary.
      if (!baseId || !targetId || baseId === targetId) return true;
      try {
        const workingFile = join(worktreeRoot, file);
        if (!(await lstat(workingFile)).isFile()) return true;
        const toLf = (/** @type {string} */ text) => text.replace(/\r\n/g, '\n');
        const readBlob = async (/** @type {string} */ id) => toLf((await runGitAsync(['cat-file', 'blob', id], repoRoot, { timeoutMs: 15000, encoding: 'latin1' })).stdout);
        const versions = { ours: await readBlob(targetId), base: await readBlob(baseId), theirs: toLf(await readFile(workingFile, 'latin1')) };
        if (versions.theirs === versions.base) return true;
        const copies = { ours: join(scratch, 'ours'), base: join(scratch, 'base'), theirs: join(scratch, 'theirs') };
        for (const name of /** @type {const} */ (['ours', 'base', 'theirs'])) await writeFile(copies[name], versions[name], 'latin1');
        // Exits non-zero on a conflict or a binary file; the result replaces `ours`.
        await runGitAsync(['merge-file', '-q', copies.ours, copies.base, copies.theirs], repoRoot, { timeoutMs: 15000 });
        return (await readFile(copies.ours, 'latin1')) !== versions.ours;
      } catch {
        return true;
      }
    }
    // Process one file at a time: the three merge inputs share a scratch directory.
    const pending = [];
    for (const file of files) if (await missing(file)) pending.push(file);
    return pending;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * List the paths a live task worktree changed (uncommitted or untracked) whose
 * content is not what `targetCommit` holds. A worktree whose HEAD is still its
 * base passes the reachability check while its whole result sits uncommitted,
 * so a one-click confirmation must also prove the dirty files already landed.
 * A file that differs from the target still counts as landed when merging the
 * task's change into the target version adds nothing, which is the case after
 * newer commits touched other parts of the same file.
 * Read-only for both checkouts: `git status`, `git hash-object` (no -w),
 * `git ls-tree`, `git cat-file` and `git merge-file` on temporary copies.
 * @param {{ workspaceFolder: string, worktreeFolder: string, targetCommit: string }} input
 * @returns {Promise<{ ok: true, paths: string[] } | { ok: false, reason: string }>}
 */
export async function findUnintegratedWorktreeChanges(input) {
  try {
    const worktreeRoot = await resolveRepositoryRootAsync(input.worktreeFolder);
    const status = (await runGitAsync(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'], worktreeRoot, { timeoutMs: 15000 })).stdout;
    const present = [];
    const deleted = [];
    for (const entry of status.split('\0')) {
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const file = entry.slice(3);
      if (code.includes('D')) deleted.push(file);
      else present.push(file);
    }
    if (!present.length && !deleted.length) return { ok: true, paths: [] };
    const repoRoot = await resolveRepositoryRootAsync(input.workspaceFolder);
    const all = [...present, ...deleted];
    /** @type {Map<string, string>} */
    const target = new Map();
    const tree = (await runGitAsync(['ls-tree', '-z', '--full-tree', input.targetCommit, '--', ...all.map((file) => `:(literal)${file}`)], repoRoot, { timeoutMs: 15000 })).stdout;
    for (const row of tree.split('\0')) {
      const tab = row.indexOf('\t');
      if (tab < 0) continue;
      target.set(row.slice(tab + 1), row.slice(0, tab).split(' ')[2]);
    }
    const hashes = present.length
      ? (await runGitAsync(['hash-object', '--', ...present], worktreeRoot, { timeoutMs: 15000 })).stdout.split('\n').map(readText)
      : [];
    const differing = present.filter((file, index) => target.get(file) !== hashes[index]);
    const paths = [
      ...await findChangesMissingFromTarget({ repoRoot, worktreeRoot, targetCommit: input.targetCommit, files: differing }),
      ...deleted.filter((file) => target.has(file)),
    ];
    return { ok: true, paths };
  } catch (error) {
    return { ok: false, reason: classifyGitFailure(error, 'git_unavailable') };
  }
}
