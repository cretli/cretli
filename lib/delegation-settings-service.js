/**
 * One validated service for per-workspace delegation settings, shared by the
 * HTTP routes (`GET/PUT/PATCH /api/delegation-settings`) and the builtin MCP
 * tools (`deleg_settings`, `deleg_settings_set`).
 *
 * Reads return the saved and effective values, their sources and scopes, the
 * reviewer policy view and a revision token. Writes go through the one
 * compare-and-set store write in `persist/delegation-settings-persist.js`, so
 * an HTTP save and an MCP patch cannot slip between each other's revision
 * check and write.
 *
 * Only the workspace layer is writable. Env (`CRETLI_DELEGATION_*`) and
 * `scope=server` fields stay read-only; there is no global settings store.
 */

import { resolveDelegationSettings, resolveDelegationSettingsView } from './delegation-settings.js';
import { REVIEWER_POLICY_SUBJECTS, REVIEWER_SELECTIONS, getDelegationSettingDef } from './delegation-settings-schema.js';
import {
  getDelegationSettingsRevision,
  saveDelegationSettingsWithRevision,
} from './persist/delegation-settings-persist.js';
import { buildReviewerPolicyView } from './reviewer-policy.js';

/** Top-level keys an agent patch may carry (everything else is refused). */
export const AGENT_DELEGATION_SETTINGS_PATCH_KEYS = Object.freeze(['review_fanout', 'reviewer_policy']);

/** Layers of the settings and whether a write may target them. */
export const DELEGATION_SETTINGS_SCOPES = Object.freeze({
  workspace: 'writable',
  env: 'read-only',
  server: 'read-only',
});

/**
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function validation(message) {
  return Object.assign(new Error(message), { code: 'VALIDATION' });
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Settings view of one workspace with its current revision token.
 *
 * @param {{ workspaceFolder: string, dataDir?: string, env?: Record<string, string | undefined> }} input
 * @returns {ReturnType<typeof resolveDelegationSettingsView> & { revision: string, scopes: typeof DELEGATION_SETTINGS_SCOPES }}
 */
export function readDelegationSettingsState(input) {
  const folder = String(input?.workspaceFolder ?? '').trim();
  if (!folder) throw validation('workspaceFolder is required');
  const options = input.dataDir ? { dataDir: input.dataDir } : {};
  // Revision first: a write landing between the two reads makes the token
  // older than the view, so a CAS write with it fails instead of overwriting.
  const revision = getDelegationSettingsRevision(folder, options);
  const view = resolveDelegationSettingsView({ workspaceFolder: folder, dataDir: input.dataDir, ...(input.env ? { env: input.env } : {}) });
  return { ...view, revision, scopes: DELEGATION_SETTINGS_SCOPES };
}

/**
 * Validated workspace write. `expectedRevision` (optional for the HTTP UI,
 * required by the MCP tool) turns it into a compare-and-set.
 *
 * @param {{
 *   workspaceFolder: string,
 *   dataDir?: string,
 *   env?: Record<string, string | undefined>,
 *   patch: Record<string, unknown>,
 *   expectedRevision?: string,
 *   actor?: Record<string, unknown>,
 *   source?: string,
 * }} input
 * @returns {ReturnType<typeof readDelegationSettingsState> & { previousRevision: string, changes: Record<string, { old: unknown, new: unknown }> }}
 */
export function writeDelegationSettings(input) {
  const folder = String(input?.workspaceFolder ?? '').trim();
  if (!folder) throw validation('workspaceFolder is required');
  const result = saveDelegationSettingsWithRevision(folder, input.patch, {
    ...(input.dataDir ? { dataDir: input.dataDir } : {}),
    ...(input.expectedRevision !== undefined ? { expectedRevision: String(input.expectedRevision) } : {}),
    ...(input.actor ? { audit: { actor: input.actor, source: input.source || '' } } : {}),
  });
  const view = resolveDelegationSettingsView({ workspaceFolder: folder, dataDir: input.dataDir, ...(input.env ? { env: input.env } : {}) });
  return {
    ...view,
    revision: result.revision,
    scopes: DELEGATION_SETTINGS_SCOPES,
    previousRevision: result.previousRevision,
    changes: result.changes,
  };
}

/**
 * Translate the narrow agent patch into a store patch.
 *
 * Allowed: `review_fanout` (1 | 2 | null = back to env/default) and
 * `reviewer_policy.<plan|code>.selection` (`auto` | `fixed_pair`). The nested
 * selection is merged into the subject's current effective entry (saved policy
 * or the legacy-derived one), so `session`, `members_source`, `members` and the
 * other subject stay as they are. `fixed_pair` needs a valid existing pair:
 * the subject's configured or learned pair, or the two stored legacy
 * `reviewer_pair_members`; a fictitious pair is never created.
 *
 * @param {{ workspaceFolder: string, dataDir?: string, env?: Record<string, string | undefined>, patch: unknown }} input
 * @returns {Record<string, unknown>}
 */
export function buildAgentDelegationSettingsPatch(input) {
  const patch = input?.patch;
  if (!isPlainObject(patch) || Object.keys(patch).length === 0) {
    throw validation('Pass at least one of: review_fanout, reviewer_policy.');
  }
  for (const key of Object.keys(patch)) {
    if (!AGENT_DELEGATION_SETTINGS_PATCH_KEYS.includes(key)) {
      throw validation(`${key} cannot be changed from chat; only review_fanout and reviewer_policy.<plan|code>.selection are writable here. Use Settings → Delegations for other options.`);
    }
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  if ('review_fanout' in patch) {
    const value = patch.review_fanout;
    if (value === null) out.review_fanout = null;
    else {
      const parsed = getDelegationSettingDef('review_fanout')?.parse(value);
      if (!parsed?.ok) throw validation('review_fanout must be 1, 2 or null (null = back to the env/default value).');
      out.review_fanout = parsed.value;
    }
  }
  if ('reviewer_policy' in patch) {
    const requested = patch.reviewer_policy;
    if (!isPlainObject(requested) || Object.keys(requested).length === 0) {
      throw validation('reviewer_policy must be an object like { code: { selection: "auto" } }.');
    }
    const { effective } = resolveDelegationSettings({
      workspaceFolder: input.workspaceFolder,
      dataDir: input.dataDir,
      ...(input.env ? { env: input.env } : {}),
    });
    const view = /** @type {Record<string, any>} */ (buildReviewerPolicyView(effective));
    const saved = isPlainObject(effective.reviewer_policy) ? effective.reviewer_policy : {};
    /** @type {Record<string, any>} */
    const merged = {};
    for (const subject of REVIEWER_POLICY_SUBJECTS) {
      if (saved[subject]) merged[subject] = { ...saved[subject] };
    }
    for (const [subject, entry] of Object.entries(requested)) {
      if (!REVIEWER_POLICY_SUBJECTS.includes(subject)) {
        throw validation(`reviewer_policy.${subject} is not writable; use plan or code.`);
      }
      if (!isPlainObject(entry)) throw validation(`reviewer_policy.${subject} must be an object like { selection: "auto" }.`);
      for (const key of Object.keys(entry)) {
        if (key !== 'selection') {
          throw validation(`reviewer_policy.${subject}.${key} cannot be changed from chat; only selection is writable here.`);
        }
      }
      const selection = String(entry.selection ?? '').trim().toLowerCase();
      if (!REVIEWER_SELECTIONS.includes(selection)) {
        throw validation(`reviewer_policy.${subject}.selection must be auto or fixed_pair.`);
      }
      const { source: _source, ...current } = view[subject] || {};
      const base = {
        selection: String(current.selection || 'auto'),
        members_source: String(current.members_source || 'learned'),
        members: Array.isArray(current.members) ? current.members : [],
        session: String(current.session || 'fresh'),
      };
      if (selection === 'auto') {
        merged[subject] = { ...base, selection: 'auto', members_source: 'learned', members: [] };
        continue;
      }
      if (base.selection === 'fixed_pair') {
        merged[subject] = base;
        continue;
      }
      const legacyMembers = Array.isArray(effective.reviewer_pair_members) ? effective.reviewer_pair_members : [];
      if (legacyMembers.length !== 2) {
        throw validation(`reviewer_policy.${subject}.selection=fixed_pair needs an existing reviewer pair; none is configured. Configure the pair in Settings → Delegations → Review first.`);
      }
      merged[subject] = {
        ...base,
        selection: 'fixed_pair',
        members_source: 'configured',
        members: legacyMembers.map((member) => ({ harness: member.harness, model: member.model })),
      };
    }
    const parsed = getDelegationSettingDef('reviewer_policy')?.parse(merged);
    if (!parsed?.ok) {
      throw validation('The resulting reviewer_policy is invalid (a fixed pair needs two distinct reviewers). Nothing was saved.');
    }
    out.reviewer_policy = parsed.value;
  }
  return out;
}

/**
 * Values an agent patch may touch, for the audit and the tool reply.
 *
 * @param {ReturnType<typeof readDelegationSettingsState>} state
 * @returns {{ review_fanout: unknown, reviewer_policy: { plan: Record<string, unknown>, code: Record<string, unknown> } }}
 */
export function summarizeAgentDelegationSettings(state) {
  const policy = /** @type {Record<string, any>} */ (state.reviewerPolicy || {});
  const subject = (name) => ({
    selection: policy[name]?.selection,
    members_source: policy[name]?.members_source,
    members: policy[name]?.members || [],
    session: policy[name]?.session,
    source: policy[name]?.source,
  });
  return {
    review_fanout: state.effective?.review_fanout,
    reviewer_policy: { plan: subject('plan'), code: subject('code') },
  };
}
