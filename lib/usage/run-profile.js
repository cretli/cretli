/**
 * Immutable per-run credential-profile snapshot carried on a room.
 *
 * The snapshot is frozen when the run is accepted (it is the one persisted on
 * the run record) and is looked up by run id afterwards. Usage events, lockouts
 * and usage-limit pauses read it from here and never from the current default
 * profile or host credentials, so an event that arrives after the default was
 * switched from A to B is still attributed to A. Existing events are never
 * rewritten.
 */
import { normalizeCredentialProfileSnapshot } from '../integration-profiles/contract.js';
import { isLegacyProfileId } from '../integration-profiles/contract.js';

/**
 * Stage the snapshot of a run that is about to start. The room consumes it at
 * run start ({@link bindRunProfile}) once the run id is known.
 *
 * @param {Record<string, any>} room
 * @param {unknown} rawSnapshot
 */
export function stageRunProfile(room, rawSnapshot) {
  if (!room || typeof room !== 'object') return;
  room._pendingRunProfile = Object.freeze({ ...(normalizeCredentialProfileSnapshot(rawSnapshot) || {}) });
  if (!room._pendingRunProfile.id) room._pendingRunProfile = null;
}

/**
 * Stage the previous run's snapshot for a run the room starts by itself (a
 * queued prompt, an answer to a finished background task). Those runs do not
 * pass through the accept path, but a chat is pinned to one profile, so they use
 * the same login. A snapshot staged by the accept path always wins.
 *
 * @param {Record<string, any>} room
 */
export function inheritRunProfile(room) {
  if (!room || typeof room !== 'object' || room._pendingRunProfile) return;
  room._pendingRunProfile = room._activeRunProfile || null;
}

/**
 * Bind the staged snapshot to a run id (called when the run starts).
 *
 * @param {Record<string, any>} room
 * @param {string} runId
 */
export function bindRunProfile(room, runId) {
  if (!room || typeof room !== 'object') return;
  const id = String(runId || '').trim();
  const snapshot = room._pendingRunProfile || null;
  room._pendingRunProfile = null;
  if (!(room._runProfiles instanceof Map)) room._runProfiles = new Map();
  // A run with no staged snapshot (profiles off, legacy path) is remembered as
  // "none": a later current-default lookup must not fill the gap.
  // Kept for the lifetime of the room (late measurements of an old run may
  // arrive after any number of newer runs). Identical snapshots are shared, so
  // an entry costs one map slot, not one object per run.
  const shared = snapshot && room._activeRunProfile
    && JSON.stringify(room._activeRunProfile) === JSON.stringify(snapshot) ? room._activeRunProfile : snapshot;
  if (id) room._runProfiles.set(id, shared);
  if (shared) room._hasProfiledRuns = true;
  room._activeRunProfile = shared;
}

/**
 * True when an EXPLICIT run id is not known to a room that runs under profiles.
 * Such an event must not fall back to host billing or to the current run: it
 * stays unattributed (pending identity).
 *
 * @param {Record<string, any>} room
 * @param {string} [runId]
 * @returns {boolean}
 */
export function isUnresolvedProfiledRun(room, runId) {
  const id = String(runId || '').trim();
  if (!id || !room || typeof room !== 'object' || room._hasProfiledRuns !== true) return false;
  return !(room._runProfiles instanceof Map && room._runProfiles.has(id));
}

/**
 * Snapshot of the given run (default: the active run). Null when unknown.
 *
 * @param {Record<string, any>} room
 * @param {string} [runId]
 * @returns {Record<string, any> | null}
 */
export function resolveRunProfile(room, runId) {
  if (!room || typeof room !== 'object') return null;
  const id = String(runId || '').trim();
  if (id && room._runProfiles instanceof Map && room._runProfiles.has(id)) return room._runProfiles.get(id) || null;
  if (id) return null;
  return room._activeRunProfile || null;
}

/**
 * Usage-event fields derived from a frozen snapshot. A non-legacy profile also
 * becomes the billing binding key (`billingProfileKey`); the confirmed billing
 * account id comes from the snapshot, empty (pending identity) otherwise.
 *
 * @param {Record<string, any> | null} snapshot
 * @returns {Record<string, any>}
 */
export function profileUsageFields(snapshot) {
  if (!snapshot || !snapshot.id) return {};
  const fields = {
    credentialProfileId: snapshot.id,
    credentialProfileGeneration: snapshot.identityGeneration,
  };
  if (isLegacyProfileId(snapshot.id)) return fields;
  return {
    ...fields,
    billingProfileKey: snapshot.id,
    ...(snapshot.endpoint ? { billingEndpoint: snapshot.endpoint } : {}),
    ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
  };
}

/**
 * Lockout scope of a run (profile id + confirmed account id), or {}.
 *
 * @param {Record<string, any>} room
 * @param {string} [runId]
 */
export function runLimitScope(room, runId) {
  const snapshot = resolveRunProfile(room, runId);
  if (!snapshot?.id) return {};
  return {
    credentialProfileId: snapshot.id,
    ...(snapshot.accountId ? { accountId: snapshot.accountId } : {}),
    ...(snapshot.identityGeneration ? { credentialProfileGeneration: snapshot.identityGeneration } : {}),
    ...(snapshot.authMethod ? { authMethod: snapshot.authMethod } : {}),
  };
}
