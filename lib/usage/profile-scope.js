/**
 * Profile / account scope shared by usage attribution and lockout stores.
 *
 * Scope is carried by two stable identifiers only:
 *  - `credentialProfileId` — the Cretli profile the run was pinned to;
 *  - `accountId` — a billing account id confirmed by the billing-account
 *    registry (never guessed from an e-mail, label or token).
 *
 * Everything here is pure: callers hand in the frozen run snapshot (or a map of
 * frozen snapshots) and never the current registry defaults, so a late event or
 * a late lockout keeps pointing at the profile its run started with.
 */

import { isLegacyProfileId } from '../integration-profiles/contract.js';

const clean = (value) => String(value ?? '').trim();

/**
 * @typedef {{ credentialProfileId: string, accountId: string, credentialProfileGeneration?: number, authMethod?: string }} ProfileScope
 */

/**
 * Normalizes a frozen profile snapshot / reference into a scope. Accepts the
 * persisted run snapshot (`id`, `accountId`), a flat record
 * (`credentialProfileId`, `accountId`) or a bare profile id string.
 * Returns null when there is no profile selector at all.
 *
 * @param {unknown} source
 * @returns {ProfileScope | null}
 */
export function normalizeProfileScope(source) {
  if (typeof source === 'string') {
    const id = clean(source);
    return id ? { credentialProfileId: id, accountId: '' } : null;
  }
  if (!source || typeof source !== 'object') return null;
  const src = /** @type {Record<string, any>} */ (source);
  const nested = src.credentialProfile && typeof src.credentialProfile === 'object' ? src.credentialProfile : null;
  const id = clean(src.credentialProfileId || nested?.id || src.id);
  const accountId = clean(src.accountId || nested?.accountId).slice(0, 100);
  if (!id && !accountId) return null;
  return { credentialProfileId: id, accountId };
}

/**
 * Fields stamped on a lockout row. Empty for an unscoped (legacy) lockout.
 *
 * @param {unknown} source
 * @returns {{ credentialProfileId?: string, accountId?: string, credentialProfileGeneration?: number, authMethod?: string }}
 */
export function lockoutScopeFields(source) {
  const scope = normalizeProfileScope(source);
  if (!scope) return {};
  const src = source && typeof source === 'object' ? /** @type {Record<string, any>} */ (source) : {};
  const generation = src.credentialProfileGeneration || src.identityGeneration || src.credentialProfile?.identityGeneration;
  const authMethod = clean(src.authMethod || src.credentialProfile?.authMethod);
  return {
    ...(scope.credentialProfileId ? { credentialProfileId: scope.credentialProfileId } : {}),
    ...(scope.accountId ? { accountId: scope.accountId } : {}),
    ...(generation ? { credentialProfileGeneration: generation } : {}),
    ...(authMethod ? { authMethod } : {}),
  };
}

/**
 * Whether a lockout row is an infrastructure / workspace row. Those never
 * depend on the account: a missing binary or a broken startup hits every
 * profile of the workspace the same way.
 *
 * @param {Record<string, any>} row
 * @returns {boolean}
 */
export function isInfrastructureLockoutRow(row) {
  const code = clean(row?.code).toLowerCase();
  return Boolean(row?.workspaceKey)
    || code === 'startup_failure'
    || clean(row?.failureClass).toLowerCase() === 'startup_failure'
    || clean(row?.limitKind).toLowerCase() === 'infrastructure';
}

/**
 * Does an account/model lockout row apply to a query scope?
 *
 *  - no query scope  → applies (the caller made no profile selection);
 *  - infrastructure  → applies (profile independent);
 *  - unscoped row    → applies (legacy / ambiguous: conservative, a budget of
 *                      unknown ownership is never opened);
 *  - same profile    → applies;
 *  - same confirmed account on both sides → applies (shared wallet);
 *  - a row that names an account but no profile applies to a query without a
 *    confirmed account (cannot prove independence) and not to a query whose
 *    different account is confirmed;
 *  - otherwise (another profile, no proven shared account) → does not apply.
 *
 * @param {Record<string, any>} row
 * @param {unknown} queryScope
 * @returns {boolean}
 */
export function lockoutAppliesToScope(row, queryScope) {
  const query = normalizeProfileScope(queryScope);
  if (!query) return true;
  if (isInfrastructureLockoutRow(row)) return true;
  const rowProfile = clean(row?.credentialProfileId);
  const rowAccount = clean(row?.accountId);
  if (!rowProfile && !rowAccount) return true;
  if (rowProfile && query.credentialProfileId && rowProfile === query.credentialProfileId) return true;
  if (rowAccount && query.accountId) return rowAccount === query.accountId;
  // Same profile id handled above; a different profile with no confirmed
  // account on either side is an independent wallet only when the row names a
  // profile. A row that names only an account cannot be attributed.
  if (!rowProfile) return true;
  return false;
}

/**
 * Resolve the per-harness scope used to filter a lockout list: `profiles` maps
 * harness → frozen snapshot / profile id / scope. A harness without an entry is
 * unscoped.
 *
 * @param {Record<string, any>[]} rows
 * @param {Record<string, unknown> | null | undefined} profiles
 * @returns {Record<string, any>[]}
 */
export function filterLockoutRowsForProfiles(rows, profiles) {
  const list = Array.isArray(rows) ? rows : [];
  if (!profiles || typeof profiles !== 'object' || Object.keys(profiles).length === 0) return list;
  return list.filter((row) => {
    const harness = clean(row?.harness).toLowerCase();
    return lockoutAppliesToScope(row, profiles[harness]);
  });
}

/**
 * Strict attribution filter for run telemetry (runs, tokens, errors, latency,
 * context samples). Unlike lockouts and plan windows, a shared account never
 * widens it, and nothing falls back to another profile:
 *  - no query profile → applies (the unscoped host view);
 *  - managed profile  → same profile id AND same identity generation, so rows
 *                       of an earlier sign-in of that profile stay out;
 *  - legacy profile   → its own id, or an unstamped (pre-profile) row. A run
 *                       whose profile could not be identified is excluded.
 *
 * @param {Record<string, any>} row
 * @param {unknown} queryProfile frozen snapshot / reference of the pinned profile
 * @returns {boolean}
 */
export function telemetryBelongsToProfile(row, queryProfile) {
  const query = normalizeProfileScope(queryProfile);
  if (!query?.credentialProfileId) return true;
  const rowProfile = clean(row?.credentialProfileId);
  if (isLegacyProfileId(query.credentialProfileId)) {
    if (rowProfile) return rowProfile === query.credentialProfileId;
    return row?.credentialProfileUnresolved !== true;
  }
  if (rowProfile !== query.credentialProfileId) return false;
  const src = queryProfile && typeof queryProfile === 'object' ? /** @type {Record<string, any>} */ (queryProfile) : {};
  const generation = Number(src.credentialProfileGeneration || src.identityGeneration) || 1;
  return Number(row?.credentialProfileGeneration) === generation;
}

/**
 * Per-harness lockout scopes of a chat or watcher cycle from its FROZEN pin:
 * the chat's own profile for its transport plus the frozen `credentialProfileMap`
 * for the other harnesses. The registry is consulted only to read the confirmed
 * `billingAccountId` of those exact profiles; defaults are never read, so a
 * later default switch cannot move a pinned chat onto another account.
 *
 * @param {{ credentialProfileId?: unknown, credentialProfileMap?: unknown, credentialProfileGeneration?: number, credentialProfileSnapshot?: Record<string, any> } | null | undefined} pin
 * @param {{ transport?: string, registry?: { profiles?: any[] } | null }} [options]
 * @returns {Record<string, ProfileScope>}
 */
export function resolvePinnedProfileScopes(pin, options = {}) {
  /** @type {Record<string, ProfileScope>} */
  const out = {};
  const profiles = Array.isArray(options.registry?.profiles) ? options.registry.profiles : [];
  const frozen = pin?.credentialProfileSnapshot && typeof pin.credentialProfileSnapshot === 'object' ? pin.credentialProfileSnapshot : null;
  const add = (harness, id, generation = undefined, own = false) => {
    const profileId = clean(id);
    const h = clean(harness).toLowerCase();
    if (!h || !profileId) return;
    // The pinned profile of the chat's own harness uses the snapshot frozen with
    // the pin (account + auth method). A snapshot of another generation fails
    // closed: the account is treated as unknown instead of re-read from a
    // possibly re-bound registry. Cross-harness entries are resolved when the
    // child is explicitly started (the registry read is that start's snapshot).
    if (own && frozen && clean(frozen.id) === profileId) {
      const sameGeneration = !generation || Number(frozen.identityGeneration) === Number(generation);
      out[h] = {
        credentialProfileId: profileId,
        accountId: sameGeneration ? clean(frozen.accountId) : '',
        credentialProfileGeneration: Number(frozen.identityGeneration) || generation || 1,
        ...(frozen.authMethod ? { authMethod: frozen.authMethod } : {}),
      };
      return;
    }
    const row = profiles.find((p) => clean(p?.id) === profileId);
    out[h] = { credentialProfileId: profileId, accountId: clean(row?.billingAccountId), ...((generation || row?.identityGeneration) ? { credentialProfileGeneration: generation || row.identityGeneration } : {}), ...(row?.authMethod ? { authMethod: row.authMethod } : {}) };
  };
  const map = pin?.credentialProfileMap && typeof pin.credentialProfileMap === 'object' ? pin.credentialProfileMap : {};
  for (const [harness, id] of Object.entries(map)) add(harness, id);
  if (options.transport) add(options.transport, pin?.credentialProfileId, pin?.credentialProfileGeneration, true);
  return out;
}
