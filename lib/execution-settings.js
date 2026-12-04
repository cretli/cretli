/**
 * Effective execution settings for one workspace.
 *
 * Precedence per field: saved record (`data/execution-settings.json`) > legacy
 * watcher policy (`policy.executionMode` / `policy.worktree`) > server proposal.
 * Both the Watcher cycle and the manual todo start read through
 * `applyExecutionSettingsToPolicy`, so they can never disagree.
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
  if (!saved) return { ...base };
  const next = { ...base };
  if (saved.executionMode) next.executionMode = saved.executionMode;
  if (saved.worktree) next.worktree = mergeWorktree(asObject(base.worktree), saved.worktree);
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
  let worktree = mergeWorktree({}, asObject(proposal.worktree));
  worktree = mergeWorktree(worktree, asObject(legacy.worktree));
  worktree = mergeWorktree(worktree, asObject(saved?.worktree));
  const savedMode = saved?.executionMode;
  const legacyMode = ['project', 'worktree'].includes(String(legacy.executionMode)) ? String(legacy.executionMode) : '';
  return {
    saved,
    effective: {
      executionMode: savedMode || legacyMode || proposal.executionMode,
      worktree,
      cleanup: { ...DEFAULT_WORKTREE_CLEANUP, ...(saved?.cleanup || {}) },
    },
    proposal,
    cleanupDefaults: { ...DEFAULT_WORKTREE_CLEANUP },
    cleanupLimits: WORKTREE_CLEANUP_LIMITS,
  };
}
