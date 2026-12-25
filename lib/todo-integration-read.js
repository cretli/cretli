import { fingerprintTodoMaterial, fingerprintIndexedTodoTree } from './todo-integration-proof.js';
import { todoIntegrationSummaryMatchesFilter } from './todo-integration-state.js';

/**
 * Server-computed TODO integration summaries shared by REST and MCP reads.
 * Stored integration states remain the lifecycle source; summaries never write
 * back or infer integration from TODO status or review state alone. The only
 * read-time derivations are the parent aggregate, an ancestor tree proof and
 * the integrated follow-ups of a done todo (`integratedVia`).
 */

const PROOF_STRING_FIELDS = Object.freeze([
  'targetBranch', 'targetCommit', 'sourceCommit', 'materialRevision',
  'source', 'confirmedAt', 'changeRef', 'todoMaterialFingerprint',
]);

function readText(/** @type {any} */ value) {
  return String(value ?? '').trim();
}

/**
 * A proof must carry the task-to-change link and server verification result.
 * @param {Record<string, any>|null|undefined} integration
 * @param {Record<string, any>|null} [todo]
 * @returns {Record<string, any>|null}
 */
export function readCurrentTodoIntegrationEvidence(integration, todo = null) {
  return currentEvidence(integration, todo, fingerprintTodoMaterial);
}

/**
 * @param {Record<string, any>|null|undefined} integration
 * @param {Record<string, any>|null} todo
 * @param {typeof fingerprintTodoMaterial} materialOf
 */
function currentEvidence(integration, todo, materialOf) {
  const evidence = integration?.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return null;
  if (PROOF_STRING_FIELDS.some((field) => !readText(evidence[field]))) return null;
  if (evidence.branchVerified !== true || evidence.changeAttested !== true) return null;
  if (readText(evidence.scope) === 'tree' && !readText(evidence.treeMaterialFingerprint)) return null;
  if (readText(evidence.cycleId) !== readText(integration.cycleId)
    && readText(integration.cycleId)) return null;
  if (readText(evidence.materialRevision) !== readText(integration.materialRevision)
    && readText(integration.materialRevision)) return null;
  if (todo && readText(evidence.todoMaterialFingerprint) !== materialOf(todo)) return null;
  // A repository-scoped proof is only current when every repository entry
  // carries its identity and its own verified target.
  if (evidence.repositories !== undefined && !readEvidenceRepositories(evidence)) return null;
  return evidence;
}

/**
 * Repository entries of a repository-scoped proof (`repo_folder` / `proofs[]`),
 * or null for a legacy proof verified in the storage folder or a malformed list.
 * @param {Record<string, any>|null|undefined} evidence
 * @returns {Array<{ folder: string, path: string, name: string, id: string, targetBranch: string, targetCommit: string }>|null}
 */
export function readEvidenceRepositories(evidence) {
  const rows = evidence?.repositories;
  if (!Array.isArray(rows) || !rows.length) return null;
  const out = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') return null;
    const entry = {
      folder: readText(row.folder),
      path: readText(row.path),
      name: readText(row.name),
      id: readText(row.id),
      targetBranch: readText(row.targetBranch),
      targetCommit: readText(row.targetCommit),
    };
    if (!entry.id || !entry.targetBranch || !entry.targetCommit || row.branchVerified !== true) return null;
    out.push(entry);
  }
  return out;
}

/**
 * Target identity used to compare proofs of different todos: the branch for a
 * legacy proof, the sorted (repository id, branch) set for a repository-scoped
 * one. `main` in two independent repositories is never the same target, and a
 * legacy proof never matches a repository-scoped one.
 * @param {Record<string, any>|null|undefined} summary
 * @returns {string}
 */
export function todoIntegrationTargetKey(summary) {
  const rows = Array.isArray(summary?.repositories) ? summary.repositories : [];
  if (rows.length) {
    return `repos:${rows.map((/** @type {any} */ row) => `${readText(row?.id)}@${readText(row?.targetBranch)}`).sort().join('|')}`;
  }
  return readText(summary?.targetBranch);
}

/**
 * Match one integration summary against a `todo_list integration=` filter.
 * Same rule as the Todo panel (app_front/features/todo/todoTreeView.js
 * matchesTodoIntegrationFilter); both delegate to
 * {@link todoIntegrationSummaryMatchesFilter}.
 *
 * @param {Record<string, any> | null | undefined} summary
 * @param {string} filter
 * @returns {boolean}
 */
export function todoIntegrationMatchesFilter(summary, filter) {
  return todoIntegrationSummaryMatchesFilter(summary, filter);
}

/**
 * @param {Record<string, any>} item
 * @returns {Record<string, any>}
 */
export function summarizeTodoIntegration(item) {
  return summarizeItem(item, fingerprintTodoMaterial);
}

/**
 * @param {Record<string, any>} item
 * @param {typeof fingerprintTodoMaterial} materialOf
 */
function summarizeItem(item, materialOf) {
  const integration = item?.integration && typeof item.integration === 'object'
    ? item.integration
    : null;
  const state = readText(integration?.state);
  const evidence = currentEvidence(integration, item, materialOf);
  const isNoCode = integration?.changeScope === 'none'
    && readText(integration?.noCodeMaterialFingerprint) === materialOf(item || {});
  const isIntegrated = state === 'integrated' && Boolean(evidence);
  const isAwaiting = state === 'ready';
  const isRejected = state === 'rejected';
  const reason = readText(integration?.reason);
  const isConflict = reason.startsWith('integration_conflict') || reason.startsWith('patch_invalid')
    || reason.startsWith('smart_merge_conflict');
  const detail = isNoCode ? 'no_code_changes'
    : integration?.changeScope === 'none' ? 'stale_evidence'
    : isRejected ? 'rejected'
    : isConflict ? 'conflict'
      : state === 'integrated' && !evidence && integration?.evidence ? 'stale_evidence'
        : reason.startsWith('proof_invalidated:') ? 'proof_invalidated'
          : state === 'integrated' && !evidence ? 'legacy_confirmation'
            : readText(integration?.appliedAt) && isAwaiting ? 'working_directory_applied'
            : '';
  const repositories = readEvidenceRepositories(evidence);
  // Several repositories have no single branch/commit: the list is the target.
  const multiRepo = Boolean(repositories && repositories.length > 1);
  return {
    state: isIntegrated ? 'integrated' : isAwaiting ? 'awaiting' : 'unconfirmed',
    detail,
    storedState: state,
    hasCurrentEvidence: Boolean(evidence),
    targetBranch: multiRepo ? '' : readText(evidence?.targetBranch),
    targetCommit: multiRepo ? '' : readText(evidence?.targetCommit),
    sourceCommit: multiRepo ? '' : readText(evidence?.sourceCommit),
    confirmedAt: readText(evidence?.confirmedAt),
    source: readText(evidence?.source),
    appliedAt: readText(integration?.appliedAt),
    reason: isNoCode ? readText(integration?.noCodeReason) : reason,
    ...(repositories ? { repoFolder: repositories.map((row) => row.folder || row.name).join(', '), repositories } : {}),
  };
}

/**
 * Shared target of integrated summaries: branch and repositories when every
 * summary proves the same target key, else empty.
 * @param {Array<Record<string, any>|undefined>} summaries
 * @returns {{ same: boolean, target: { targetBranch: string, repositories?: any[], repoFolder?: string } }}
 */
function sharedIntegrationTarget(summaries) {
  const rows = summaries.filter(Boolean);
  const keys = new Set(rows.map((row) => todoIntegrationTargetKey(row)).filter(Boolean));
  if (keys.size !== 1) return { same: keys.size === 0, target: { targetBranch: '' } };
  const first = /** @type {Record<string, any>} */ (rows.find((row) => todoIntegrationTargetKey(row)));
  return {
    same: true,
    target: {
      targetBranch: readText(first.targetBranch),
      ...(Array.isArray(first.repositories) ? { repositories: first.repositories, repoFolder: readText(first.repoFolder) } : {}),
    },
  };
}

/**
 * Own summary without its repository target, before a derived target replaces it.
 * @param {Record<string, any>} summary
 */
function withoutRepositoryTarget(summary) {
  if (!('repositories' in summary) && !('repoFolder' in summary)) return summary;
  const { repositories: _repositories, repoFolder: _repoFolder, ...rest } = summary;
  return rest;
}

/**
 * Id of the nearest ancestor whose current evidence is a whole-tree proof.
 * The walk stops at a missing parent or a cycle.
 *
 * @param {Record<string, any>} item
 * @param {Map<string, Record<string, any>>} byId
 * @param {Set<string>} treeProvenIds
 * @returns {string}
 */
function treeProvenAncestorId(item, byId, treeProvenIds) {
  let parentId = readText(item?.parentId);
  const seen = new Set();
  while (parentId && !seen.has(parentId)) {
    if (treeProvenIds.has(parentId)) return parentId;
    seen.add(parentId);
    parentId = readText(byId.get(parentId)?.parentId);
  }
  return '';
}

/**
 * A current ancestor tree proof covers this node. Own evidence stays on the
 * record; the read state becomes integrated so list filters do not treat the
 * descendant as unconfirmed and pull the integrated parent back in.
 *
 * @param {Record<string, any>} item
 * @param {Record<string, any>} summary
 * @param {Map<string, Record<string, any>>} byId
 * @param {Set<string>} treeProvenIds
 * @returns {Record<string, any>}
 */
function coverWithAncestorTreeProof(item, summary, byId, treeProvenIds) {
  const coveredBy = treeProvenAncestorId(item, byId, treeProvenIds);
  if (!coveredBy) return summary;
  return {
    ...summary,
    state: 'integrated',
    detail: '',
    coveredByTreeId: coveredBy,
  };
}

/** Own states a source todo may be in for its followers to settle it. */
const FOLLOWER_DERIVABLE_DETAILS = new Set(['', 'stale_evidence', 'proof_invalidated', 'legacy_confirmation']);

/** Upper bound on derivation passes (one pass per `source_todo_id` chain link). */
const MAX_FOLLOWER_PASSES = 16;

/**
 * Integration derived from follow-up todos (`sourceTodoId` = this todo). A done
 * todo (typically a feedback report whose change was implemented by a Watcher
 * leaf) counts as integrated "via" its followers when at least one follower is
 * integrated and every follower that carries code is integrated (no-code
 * followers do not count). Its own record is never rewritten; an awaiting,
 * rejected or conflicting own result is never hidden.
 *
 * @param {Record<string, any>} item
 * @param {Record<string, any>} summary current read summary of `item`
 * @param {Record<string, any>[]} followers
 * @param {Map<string, Record<string, any>>} finals current read summaries by id
 * @returns {Record<string, any> | null}
 */
function deriveIntegrationViaFollowers(item, summary, followers, finals) {
  if (readText(item?.status) !== 'done' || !followers.length) return null;
  if (summary?.state !== 'unconfirmed' || !FOLLOWER_DERIVABLE_DETAILS.has(readText(summary?.detail))) return null;
  const carrying = followers.filter((row) => finals.get(readText(row?.id))?.detail !== 'no_code_changes');
  const integrated = carrying.filter((row) => finals.get(readText(row?.id))?.state === 'integrated');
  if (!integrated.length || integrated.length !== carrying.length) return null;
  const { target } = sharedIntegrationTarget(integrated.map((row) => finals.get(readText(row?.id))));
  return {
    ...withoutRepositoryTarget(summary),
    state: 'integrated',
    detail: '',
    integratedVia: integrated.map((row) => readText(row?.id)),
    ...target,
  };
}

/**
 * Compute node summaries and parent aggregates for a complete TODO list.
 * A parent's own explicit whole-tree evidence takes precedence and covers its
 * descendants; otherwise all code-changing leaf descendants must prove the
 * same target. A done todo whose follow-ups (`sourceTodoId`) are integrated is
 * integrated via them ({@link deriveIntegrationViaFollowers}); a leaf settled
 * that way also counts for its ancestors' aggregate.
 *
 * @param {Record<string, any>[]} items
 * @returns {Record<string, any>[]}
 */
export function todoIntegrationSummaries(items) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map(list.map((item) => [readText(item?.id), item]));
  const children = new Map();
  /** @type {Map<string, Record<string, any>[]>} */
  const followers = new Map();
  for (const item of list) {
    const parentId = readText(item?.parentId);
    if (parentId) {
      const rows = children.get(parentId) || [];
      rows.push(item);
      children.set(parentId, rows);
    }
    const sourceId = readText(item?.sourceTodoId);
    if (sourceId && sourceId !== readText(item?.id) && byId.has(sourceId)) {
      const rows = followers.get(sourceId) || [];
      rows.push(item);
      followers.set(sourceId, rows);
    }
  }
  // A row may contribute to its own proof and several ancestor proofs.
  // Never reuse a digest across reads: editors can mutate an item in place.
  const digests = new Map();
  const materialOf = (/** @type {any} */ item) => {
    if (!digests.has(item)) digests.set(item, fingerprintTodoMaterial(item));
    return digests.get(item);
  };
  let own = new Map();
  const treeProvenIds = new Set();
  for (const item of list) {
    const id = readText(item?.id);
    const summary = summarizeItem(item, materialOf);
    own.set(id, summary);
    const evidence = item?.integration?.evidence;
    if (summary.hasCurrentEvidence && evidence.scope === 'tree'
      && readText(evidence.treeMaterialFingerprint) === fingerprintIndexedTodoTree(byId, children, id, materialOf)) {
      treeProvenIds.add(id);
    }
  }
  const descendants = (/** @type {any} */ item, seen = new Set()) => {
    const id = readText(item?.id);
    if (!id || seen.has(id)) return [];
    seen.add(id);
    const direct = children.get(id) || [];
    if (!direct.length) return [item];
    return direct.flatMap((/** @type {any} */ child) => descendants(child, seen));
  };
  /**
   * @param {any} item
   * @param {Map<string, Record<string, any>>} own
   * @returns {Record<string, any>}
   */
  const summarize = (item, own) => {
    const summary = own.get(readText(item?.id)) || summarizeTodoIntegration(item);
    const direct = children.get(readText(item?.id)) || [];
    if (!direct.length) return coverWithAncestorTreeProof(item, summary, byId, treeProvenIds);
    if (treeProvenIds.has(readText(item?.id))) {
      return coverWithAncestorTreeProof(item, { ...summary, aggregate: { confirmed: 1, required: 1 } }, byId, treeProvenIds);
    }
    const leaves = descendants(item);
    const required = leaves.filter((/** @type {any} */ leaf) => own.get(readText(leaf.id))?.detail !== 'no_code_changes'
      && leaf.integration?.evidence?.changeScope !== 'none');
    const proven = required.filter((/** @type {any} */ leaf) => own.get(readText(leaf.id))?.state === 'integrated');
    const { same: allSameTarget, target } = sharedIntegrationTarget(proven.map((/** @type {any} */ leaf) => own.get(readText(leaf.id))));
    const state = required.length > 0 && proven.length === required.length && allSameTarget
      ? 'integrated'
      : proven.length > 0 ? 'partial'
        : leaves.some((/** @type {any} */ leaf) => own.get(readText(leaf.id))?.state === 'awaiting') ? 'awaiting'
          : 'unconfirmed';
    const details = leaves.map((/** @type {any} */ leaf) => own.get(readText(leaf.id))).filter((/** @type {any} */ row) => row?.detail);
    const counts = {
      confirmed: proven.length,
      required: required.length,
      rejected: leaves.filter((/** @type {any} */ leaf) => own.get(readText(leaf.id))?.detail === 'rejected').length,
      conflicts: leaves.filter((/** @type {any} */ leaf) => own.get(readText(leaf.id))?.detail === 'conflict').length,
      missing: Math.max(0, required.length - proven.length),
    };
    return coverWithAncestorTreeProof(item, {
      ...withoutRepositoryTarget(summary),
      state,
      detail: details.some((/** @type {any} */ row) => row.detail === 'conflict') ? 'conflict'
        : details.some((/** @type {any} */ row) => row.detail === 'rejected') ? 'rejected'
          // Every leaf is a no-code result: the container is settled like its leaves.
          : leaves.length > 0 && required.length === 0 ? 'no_code_changes' : '',
      aggregate: counts,
      ...target,
    }, byId, treeProvenIds);
  };
  const summarizeAll = (/** @type {Map<string, Record<string, any>>} */ own) => new Map(list.map((item) => [readText(item?.id), summarize(item, own)]));
  let finals = summarizeAll(own);
  // A leaf settled via its followers feeds its ancestors' aggregate and may in
  // turn settle its own source, so repeat until nothing changes.
  for (let pass = 0; pass < MAX_FOLLOWER_PASSES && followers.size; pass += 1) {
    /** @type {Map<string, Record<string, any>> | null} */
    let next = null;
    for (const [sourceId, rows] of followers) {
      if (children.has(sourceId)) continue;
      const derived = deriveIntegrationViaFollowers(byId.get(sourceId) || {}, finals.get(sourceId) || {}, rows, finals);
      if (!derived) continue;
      next = next || new Map(own);
      next.set(sourceId, derived);
    }
    if (!next) break;
    own = next;
    finals = summarizeAll(own);
  }
  return list.map((item) => {
    const id = readText(item?.id);
    const summary = finals.get(id) || summarize(item, own);
    const derived = children.has(id) && followers.has(id)
      ? deriveIntegrationViaFollowers(item, summary, followers.get(id) || [], finals)
      : null;
    return derived || summary;
  });
}

/**
 * @param {Record<string, any>[]} items
 * @returns {Record<string, any>[]}
 */
export function attachTodoIntegrationReadModels(items) {
  const list = Array.isArray(items) ? items : [];
  const summaries = todoIntegrationSummaries(list);
  return list.map((item, index) => ({ ...item, integrationSummary: summaries[index] }));
}
