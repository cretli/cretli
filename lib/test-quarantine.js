/**
 * Test quarantine: a per-workspace Watcher policy list of tests that are known
 * to be unstable under load (`policy.testQuarantine`). A quarantined test still
 * runs — separately, after the main pool, with one retry — but its outcome
 * lands in a `quarantined` bucket and never blocks a verify or an integration.
 *
 * Entry shape: `{ id, reason, fixTodoId?, addedAt, expiresAt? }`. `id` is a
 * review-verify catalog id or a repo-relative spec path. `reason` is required
 * so a quarantine can never hide a regression silently; an entry past its
 * `expiresAt` is ignored (the test is treated normally) and reported as expired.
 */

export const TEST_QUARANTINE_MAX_ENTRIES = 50;
const ID_MAX = 300;
const REASON_MAX = 500;
const FIX_TODO_MAX = 100;

/**
 * @typedef {{ id: string, reason: string, fixTodoId?: string, addedAt: string, expiresAt?: string }} TestQuarantineEntry
 */

/** @param {unknown} value */
function isoOrEmpty(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : '';
}

/** @param {unknown} value */
function normalizeQuarantineId(value) {
  return String(value ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '').slice(0, ID_MAX);
}

/**
 * Lenient normalizer used on every policy read: invalid entries (no id or no
 * reason) are dropped, duplicates keep the first entry, the list is capped.
 *
 * @param {unknown} raw
 * @returns {TestQuarantineEntry[]}
 */
export function normalizeTestQuarantine(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {TestQuarantineEntry[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const source = /** @type {Record<string, unknown>} */ (item);
    const id = normalizeQuarantineId(source.id);
    const reason = String(source.reason ?? '').trim().slice(0, REASON_MAX);
    if (!id || !reason || seen.has(id)) continue;
    seen.add(id);
    const fixTodoId = String(source.fixTodoId ?? '').trim().slice(0, FIX_TODO_MAX);
    const expiresAt = isoOrEmpty(source.expiresAt);
    out.push({
      id,
      reason,
      ...(fixTodoId ? { fixTodoId } : {}),
      addedAt: isoOrEmpty(source.addedAt),
      ...(expiresAt ? { expiresAt } : {}),
    });
    if (out.length >= TEST_QUARANTINE_MAX_ENTRIES) break;
  }
  return out;
}

/**
 * Strict validation of a `policy.testQuarantine` patch (Settings / watcher_update).
 *
 * @param {unknown} raw
 * @returns {string} '' when valid, otherwise a readable error
 */
export function validateTestQuarantineInput(raw) {
  if (!Array.isArray(raw)) return 'policy.testQuarantine must be an array';
  if (raw.length > TEST_QUARANTINE_MAX_ENTRIES) {
    return `policy.testQuarantine accepts at most ${TEST_QUARANTINE_MAX_ENTRIES} entries`;
  }
  const seen = new Set();
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) return `policy.testQuarantine[${i}] must be an object`;
    const id = normalizeQuarantineId(item.id);
    if (!id) return `policy.testQuarantine[${i}].id is required`;
    if (seen.has(id)) return `policy.testQuarantine[${i}].id duplicates ${id}`;
    seen.add(id);
    if (!String(item.reason ?? '').trim()) return `policy.testQuarantine[${i}].reason is required`;
    for (const key of ['addedAt', 'expiresAt']) {
      const value = item[key];
      if (value != null && String(value).trim() && !Number.isFinite(Date.parse(String(value)))) {
        return `policy.testQuarantine[${i}].${key} must be an ISO date`;
      }
    }
  }
  return '';
}

/**
 * Stamp `addedAt` on entries that do not carry one (patch time, not read time,
 * so the value is stable across reads).
 *
 * @param {unknown[]} raw
 * @param {string} [nowIso]
 * @returns {unknown[]}
 */
export function stampTestQuarantineAddedAt(raw, nowIso = new Date().toISOString()) {
  return raw.map((item) => (item && typeof item === 'object' && !Array.isArray(item) && !String(/** @type {any} */ (item).addedAt ?? '').trim()
    ? { ...item, addedAt: nowIso }
    : item));
}

/**
 * Split entries into active and expired at `now`.
 *
 * @param {unknown} entries
 * @param {{ now?: number }} [options]
 * @returns {{ active: TestQuarantineEntry[], expired: TestQuarantineEntry[] }}
 */
export function partitionTestQuarantine(entries, options = {}) {
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const active = [];
  const expired = [];
  for (const entry of normalizeTestQuarantine(entries)) {
    const until = entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
    if (Number.isFinite(until) && until <= now) expired.push(entry);
    else active.push(entry);
  }
  return { active, expired };
}

/**
 * Does a quarantine entry id match a test, given its verify id and/or path?
 *
 * @param {string} entryId
 * @param {{ id?: string, path?: string }} test
 * @param {Record<string, string>} [catalog] verify id -> repo-relative path
 */
function entryMatches(entryId, test, catalog = {}) {
  const testPath = normalizeQuarantineId(test.path || (test.id ? catalog[test.id] : ''));
  if (test.id && entryId === test.id) return true;
  if (testPath && entryId === testPath) return true;
  const entryPath = normalizeQuarantineId(catalog[entryId]);
  return Boolean(testPath && entryPath && entryPath === testPath);
}

/**
 * Resolve the policy list against a verify run: which of `ids` are quarantined
 * (active entries only) and which configured entries have expired.
 *
 * @param {{ entries: unknown, ids: string[], catalog?: Record<string, string>, now?: number }} input
 * @returns {{ quarantineIds: string[], expiredIds: string[] }}
 */
export function resolveQuarantinedVerifyIds(input) {
  const { active, expired } = partitionTestQuarantine(input.entries, { now: input.now });
  const catalog = input.catalog || {};
  const quarantineIds = (input.ids || []).filter((id) => active.some((entry) => entryMatches(entry.id, { id }, catalog)));
  return { quarantineIds, expiredIds: expired.map((entry) => entry.id) };
}

/**
 * Is a repo-relative test file quarantined (active entries only)? Used by the
 * integration gates, which work with file paths rather than catalog ids.
 *
 * @param {{ entries: unknown, file: string, catalog?: Record<string, string>, now?: number }} input
 * @returns {boolean}
 */
export function isTestFileQuarantined(input) {
  const { active } = partitionTestQuarantine(input.entries, { now: input.now });
  return active.some((entry) => entryMatches(entry.id, { path: input.file }, input.catalog || {}));
}
