/**
 * Effective execution settings for one workspace.
 *
 * Precedence per field: saved record (`data/execution-settings.json`) > explicit
 * legacy watcher policy (`policy.executionMode` / `policy.worktree.dirtyPolicy`)
 * > server proposal. A legacy `project` / `block` that nobody chose (the old
 * stored default) is NOT explicit and never overrides the proposal, which is
 * `worktree` + `head` for a Git workspace. `resolveExecutionChoice` is the one
 * place that rule lives; both the settings view and
 * `applyExecutionSettingsToPolicy` (Watcher cycle, manual todo start) call it,
 * so they can never disagree.
 */

import { WORKTREE_CLEANUP_LIMITS, getExecutionSettings } from './persist/execution-settings-persist.js';
import { getWorkspaceWatcher } from './persist/workspace-watchers-persist.js';
import { suggestExecutionSettings } from './execution-settings-suggest.js';

const LAYOUT_KEYS = Object.freeze(['root', 'namespace', 'branchPrefix', 'directoryPrefix']);

/** Worktree janitor defaults for a workspace that never saved `cleanup`. */
export const DEFAULT_WORKTREE_CLEANUP = Object.freeze({ mode: 'apply', intervalMinutes: 30, maxRemovals: 20 });

/**
 * Effective worktree janitor settings of one workspace: saved fields over the
 * defaults. A failed read falls back to the defaults.
 *
 * @param {unknown} workspaceFolder
 * @param {string} [dataDir]
 * @returns {{ mode: 'off' | 'dry-run' | 'apply', intervalMinutes: number, maxRemovals: number }}
 */
export function resolveWorktreeCleanupSettings(workspaceFolder, dataDir) {
  let saved = null;
  try {
    saved = getExecutionSettings(String(workspaceFolder ?? ''), dataDir ? { dataDir } : {})?.cleanup || null;
  } catch {
    saved = null;
  }
  return /** @type {any} */ ({ ...DEFAULT_WORKTREE_CLEANUP, ...(saved || {}) });
}

/**
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, unknown>} */ (value) : {};
}

/**
 * Overlay one worktree layer onto another: non-empty strings and any argv
 * array (including an explicit empty one) from `top` win.
 *
 * @param {Record<string, unknown>} base
 * @param {Record<string, unknown>} top
 * @returns {Record<string, unknown>}
 */
function mergeWorktree(base, top) {
  const out = { ...base };
  for (const key of LAYOUT_KEYS) {
    if (typeof top[key] === 'string' && top[key].trim()) out[key] = top[key].trim();
  }
  if (Array.isArray(top.prepareCommand)) out.prepareCommand = top.prepareCommand;
  if (['block', 'head', 'snapshot'].includes(String(top.dirtyPolicy))) out.dirtyPolicy = top.dirtyPolicy;
  return out;
}

/**
 * Legacy watcher-policy values that count as an explicit operator choice.
 * Read-time migration (nothing is rewritten): a row carries a marker
 * (`executionModeExplicit` / `worktree.dirtyPolicyExplicit`) when one was
 * stored; without a marker `worktree`, `head` and `snapshot` were never
 * defaults, so they are explicit, while `project` / `block` are the old
 * persisted defaults and are not.
 *
 * @param {unknown} legacyPolicy
 * @returns {{ executionMode: string, dirtyPolicy: string }} empty string = not explicit
 */
export function explicitLegacyExecution(legacyPolicy) {
  const policy = asObject(legacyPolicy);
  const worktree = asObject(policy.worktree);
  const mode = String(policy.executionMode ?? '').trim();
  const dirty = String(worktree.dirtyPolicy ?? '').trim();
  const modeValid = mode === 'project' || mode === 'worktree';
  const dirtyValid = dirty === 'block' || dirty === 'head' || dirty === 'snapshot';
  return {
    executionMode: modeValid && (policy.executionModeExplicit === true || mode === 'worktree') ? mode : '',
    dirtyPolicy: dirtyValid && (worktree.dirtyPolicyExplicit === true || dirty !== 'block') ? dirty : '',
  };
}

/**
 * Shared resolver: saved > explicit legacy > proposal.
 *
 * @param {{ saved?: Record<string, any> | null, legacyPolicy?: unknown, proposal: Record<string, any> }} input
 * @returns {{ executionMode: string, dirtyPolicy: string }}
 */
export function resolveExecutionChoice(input) {
  const legacy = explicitLegacyExecution(input.legacyPolicy);
  const proposalWorktree = asObject(input.proposal?.worktree);
  return {
    executionMode: String(input.saved?.executionMode || legacy.executionMode || input.proposal?.executionMode || 'project'),
    dirtyPolicy: String(input.saved?.worktree?.dirtyPolicy || legacy.dirtyPolicy || proposalWorktree.dirtyPolicy || 'block'),
  };
}

/**
 * Short-lived proposal cache for the read-side overlay. `suggestExecutionSettings`
 * shells out to `git rev-parse` synchronously, and the overlay runs on every
 * Watcher tick and snapshot (a 20 ms slice budget), also for non-Git folders. A
 * repository does not appear or vanish between ticks, so a brief TTL is safe;
 * the settings view keeps calling the uncached function for fresh data.
 */
const PROPOSAL_CACHE_TTL_MS = 30_000;
const PROPOSAL_CACHE_MAX = 200;
/** @type {Map<string, { at: number, proposal: Record<string, any> }>} */
const proposalCache = new Map();

/** Drop every cached proposal (tests, and callers that just created a repo). */
export function clearExecutionProposalCache() {
  proposalCache.clear();
}

/**
 * @param {string} workspaceFolder
 * @returns {Record<string, any>}
 */
function cachedExecutionProposal(workspaceFolder) {
  const now = Date.now();
  const hit = proposalCache.get(workspaceFolder);
  if (hit && now - hit.at < PROPOSAL_CACHE_TTL_MS) return hit.proposal;
  const proposal = suggestExecutionSettings(workspaceFolder);
  if (proposalCache.size >= PROPOSAL_CACHE_MAX) {
    proposalCache.delete(proposalCache.keys().next().value);
  }
  proposalCache.set(workspaceFolder, { at: now, proposal });
  return proposal;
}

/**
 * @param {unknown} policy watcher policy (legacy source)
 * @param {unknown} workspaceFolder
 * @param {string} [dataDir]
 * @returns {Record<string, any>} policy copy whose `executionMode` / `worktree` follow the saved settings
 */
export function applyExecutionSettingsToPolicy(policy, workspaceFolder, dataDir) {
  const base = asObject(policy);
  let saved = null;
  try {
    saved = getExecutionSettings(String(workspaceFolder ?? ''), dataDir ? { dataDir } : {});
  } catch {
    saved = null;
  }
  const next = { ...base };
  if (saved?.worktree) next.worktree = mergeWorktree(asObject(base.worktree), saved.worktree);
  // Mode and dirty policy go through the same resolver as the settings view. The
  // proposal is only computed when neither a saved nor an explicit legacy value
  // decides the field (it shells out to git, so it is cached briefly).
  const legacy = explicitLegacyExecution(base);
  const needsProposal = !(saved?.executionMode || legacy.executionMode)
    || !(saved?.worktree?.dirtyPolicy || legacy.dirtyPolicy);
  const proposal = needsProposal ? cachedExecutionProposal(String(workspaceFolder ?? '')) : {};
  const choice = resolveExecutionChoice({ saved, legacyPolicy: base, proposal });
  next.executionMode = choice.executionMode;
  next.worktree = { ...asObject(next.worktree), dirtyPolicy: choice.dirtyPolicy };
  return next;
}

/**
 * A watcher row whose policy follows the saved execution settings, so every
 * consumer (tick, snapshot, start gates, `watcher_show`) resolves the same
 * `executionMode` / `worktree` as the operator policy view. Read-side only:
 * never write the returned row back to the store.
 *
 * @param {Record<string, any> | null | undefined} row
 * @param {unknown} workspaceFolder
 * @param {string} [dataDir]
 * @returns {Record<string, any> | null | undefined}
 */
export function withEffectiveExecutionPolicy(row, workspaceFolder, dataDir) {
  if (!row || typeof row !== 'object') return row;
  return { ...row, policy: applyExecutionSettingsToPolicy(row.policy, workspaceFolder, dataDir) };
}

/**
 * Saved + effective + proposal view for the settings API.
 *
 * @param {{ workspaceFolder: string, dataDir?: string }} input
 * @returns {{ saved: Record<string, any> | null, effective: Record<string, any>, proposal: Record<string, any>, cleanupDefaults: Record<string, any>, cleanupLimits: Record<string, any> }}
 */
export function resolveExecutionSettingsView(input) {
  const options = input.dataDir ? { dataDir: input.dataDir } : {};
  const saved = getExecutionSettings(input.workspaceFolder, options);
  let legacy = {};
  try {
    legacy = asObject(getWorkspaceWatcher(input.workspaceFolder, options)?.policy);
  } catch {
    legacy = {};
  }
  const proposal = suggestExecutionSettings(input.workspaceFolder);
  const choice = resolveExecutionChoice({ saved, legacyPolicy: legacy, proposal });
  // Layout layers as before; the dirty policy is resolved separately so an
  // unchosen legacy `block` cannot override the proposal.
  const legacyLayout = { ...asObject(legacy.worktree) };
  delete legacyLayout.dirtyPolicy;
  let worktree = mergeWorktree({}, asObject(proposal.worktree));
  worktree = mergeWorktree(worktree, legacyLayout);
  worktree = mergeWorktree(worktree, asObject(saved?.worktree));
  worktree.dirtyPolicy = choice.dirtyPolicy;
  return {
    saved,
    effective: {
      executionMode: choice.executionMode,
      worktree,
      cleanup: { ...DEFAULT_WORKTREE_CLEANUP, ...(saved?.cleanup || {}) },
    },
    proposal,
    cleanupDefaults: { ...DEFAULT_WORKTREE_CLEANUP },
    cleanupLimits: WORKTREE_CLEANUP_LIMITS,
  };
}
