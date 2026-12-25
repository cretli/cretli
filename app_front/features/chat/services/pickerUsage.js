/**
 * Stored plan limits of every account, shared by the harness/model pickers.
 * Opening a picker paints the stored values at once, then refreshes outdated logins in the
 * background one at a time, because a refresh can start a short-lived provider CLI.
 */
import { getUsagePlanLimits } from '../../../core/api/index.js';

const SNAPSHOT_TTL_MS = 30_000;
const REFRESH_INTERVAL_MS = 5 * 60_000;
/** Harnesses whose plan limits can be read without a chat. */
const REFRESHABLE = ['claude', 'codex', 'antigravity'];

/** @type {any} */
let snapshot = null;
let loadedAt = 0;
/** @type {Promise<void> | null} */
let inFlight = null;
/** @type {Promise<boolean> | null} */
let snapshotInFlight = null;
/** login key -> time of the last refresh attempt, successful or not */
const attemptedAt = new Map();

/** @param {any} value test seam */
export function setPickerUsageForTest(value) { snapshot = value; }

/**
 * Stored readings of one login. An unknown account reports nothing, never the host's numbers.
 *
 * @param {string} harness
 * @param {string} accountId '' or `legacy:<harness>` for the host login
 * @returns {{ planLimits: any[], lockouts: any[] }}
 */
export function readPickerUsage(harness, accountId = '') {
  const source = !accountId || accountId.startsWith('legacy:')
    ? snapshot
    : snapshot?.accounts?.find((row) => row.credentialProfileId === accountId);
  const own = (rows) => (Array.isArray(rows) ? rows.filter((row) => row.harness === harness) : []);
  return { planLimits: own(source?.planLimits), lockouts: own(source?.lockouts) };
}

/**
 * Load only the stored readings, without starting any provider CLI.
 * @returns {Promise<boolean>} whether new readings arrived; a failed read keeps the previous ones
 */
export function loadPickerUsage() {
  snapshotInFlight ??= loadSnapshot().catch(() => false).finally(() => { snapshotInFlight = null; });
  return snapshotInFlight;
}

async function loadSnapshot() {
  if (snapshot && Date.now() - loadedAt < SNAPSHOT_TTL_MS) return false;
  const data = await getUsagePlanLimits({ scope: 'accounts' });
  if (!data?.ok) return false;
  snapshot = data;
  loadedAt = Date.now();
  return true;
}

/**
 * @param {string[]} harnesses harnesses listed in the picker
 * @param {() => void} onChange called after every update
 */
export function refreshPickerUsage(harnesses, onChange) {
  inFlight ??= load(harnesses, onChange).catch(() => {}).finally(() => { inFlight = null; });
  return inFlight;
}

async function load(harnesses, onChange) {
  if (await loadPickerUsage()) onChange();
  if (!snapshot) return;
  const due = (key) => {
    if (Date.now() - (attemptedAt.get(key) || 0) < REFRESH_INTERVAL_MS) return false;
    attemptedAt.set(key, Date.now());
    return true;
  };
  const listed = REFRESHABLE.filter((id) => harnesses.includes(id));
  for (const account of snapshot.accounts || []) {
    if (!listed.includes(account.harness) || account.harness === 'antigravity') continue;
    if (!due(`${account.credentialProfileId}@${account.credentialProfileGeneration}`)) continue;
    const data = await getUsagePlanLimits({ scope: 'accounts', profile: account }).catch(() => null);
    if (!data?.ok) continue;
    snapshot = { ...snapshot, accounts: snapshot.accounts.map((row) => (
      row.credentialProfileId === account.credentialProfileId
        ? { ...row, planLimits: data.planLimits, lockouts: data.lockouts } : row)) };
    onChange();
  }
  for (const harness of listed) {
    if (!due(harness)) continue;
    const data = await getUsagePlanLimits({ scope: 'local', harness }).catch(() => null);
    if (!data?.ok) continue;
    const merge = (key) => [...(snapshot[key] || []).filter((row) => row.harness !== harness),
      ...(data[key] || []).filter((row) => row.harness === harness)];
    snapshot = { ...snapshot, planLimits: merge('planLimits'), lockouts: merge('lockouts') };
    onChange();
  }
}
