import { isInfrastructureLockoutRow, lockoutAppliesToScope, normalizeProfileScope } from './profile-scope.js';
import { resolveStartupLockoutWorkspaceKey, startupLockoutAppliesToWorkspace } from '../startup-lockout-workspace.js';

const clean = (value) => String(value ?? '').trim();

/**
 * Filter quota evidence before its identity is collapsed into picker penalties.
 * @param {Record<string, any>} row
 * @param {Record<string, any> | undefined} profiles
 * @param {string | null} workspaceKey
 */
export function freshLimitApplies(row, profiles, workspaceKey) {
  if (!startupLockoutAppliesToWorkspace(row, workspaceKey)) return false;
  if (isInfrastructureLockoutRow(row)) return true;
  const selected = profiles?.[clean(row.harness).toLowerCase()];
  const query = normalizeProfileScope(selected);
  if (!query) return true;
  const account = clean(row.accountId);
  // Confirmed wallet ownership survives profile/token generations.
  if (account && query.accountId) return account === query.accountId;
  if (clean(row.credentialProfileId) === query.credentialProfileId && query.credentialProfileId) {
    const generation = row.credentialProfileGeneration ?? row.identityGeneration;
    const wanted = selected.credentialProfileGeneration ?? selected.identityGeneration;
    if (generation && wanted && Number(generation) !== Number(wanted)) return false;
    if (row.authMethod && selected.authMethod && row.authMethod !== selected.authMethod) return false;
  }
  return lockoutAppliesToScope(row, selected);
}

/**
 * Accept raw incidents or legacy injected aggregates; unowned aggregates remain conservative.
 * @param {any} raw
 * @param {Record<string, any>} [options]
 * @returns {Record<string, { whole: boolean, models: string[], pools?: string[] }>}
 */
export function scopedFreshLimitHits(raw, options = {}) {
  const workspaceKey = resolveStartupLockoutWorkspaceKey(options);
  const rows = Array.isArray(raw) ? raw.map((row) => ({ model: '', ...row })) : Object.entries(raw || {}).map(([harness, value]) => (
    value && typeof value === 'object' ? { ...value, harness } : { harness, whole: Number(value) > 0 }
  ));
  /** @type {Record<string, { whole: boolean, models: string[], pools?: string[] }>} */
  const hits = {};
  for (const row of rows) {
    const harness = clean(row?.harness).toLowerCase();
    if (!harness || !freshLimitApplies(row, options.profiles, workspaceKey)) continue;
    const model = clean(row.model).toLowerCase();
    const models = Array.isArray(row.models) ? row.models.map((id) => clean(id).toLowerCase()).filter(Boolean) : [];
    const pools = [row.quotaPool, ...(Array.isArray(row.pools) ? row.pools : [])].map(clean).filter(Boolean);
    const whole = row.whole === true || (!pools.length && 'model' in row && (!model || model === 'auto'));
    if (model && model !== 'auto') models.push(model);
    if (!whole && !models.length && !pools.length) continue;
    const hit = hits[harness] ||= { whole: false, models: [] };
    if (pools.length) hit.pools = [...new Set([...(hit.pools || []), ...pools])];
    hit.whole ||= whole;
    hit.models = [...new Set([...hit.models, ...models])];
  }
  return hits;
}
