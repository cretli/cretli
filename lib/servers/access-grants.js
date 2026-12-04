/**
 * Access grants: who can log in to a server with which key.
 *
 * A grant is one `authorized_keys` entry of one account:
 * `{ account, fingerprint, options: { command?, from?, restrict, other[] } }`.
 * Grants are built from a stored snapshot (schemaVersion 1 and 2 share the
 * `authorizedKeys` section; v2 only adds `ops`).
 *
 * The key inventory (Projects → Keys) only says whether a fingerprint is
 * known; it is **not** a list of allowed access. Expected access is the grants
 * of the host's first snapshot (baseline) plus grants a human acknowledged.
 * One `(account, fingerprint)` pair can have several expected option variants
 * (for example the baseline line and an acknowledged variant of it).
 */

/** Option kinds that restrict a key; losing one of them is a high finding. */
export const RESTRICTION_KINDS = Object.freeze(['command', 'from', 'restrict']);

/**
 * Accept either a stored record (`{ at, hostId, snapshot }`) or a bare snapshot.
 * @param {any} input
 * @returns {any | null}
 */
export function snapshotBody(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.snapshot && typeof input.snapshot === 'object' && 'schemaVersion' in input.snapshot) return input.snapshot;
  return input;
}

/**
 * Canonical options: `restrict` is a boolean, `other` is sorted and de-duplicated,
 * absent `command` / `from` are omitted.
 * @param {any} options
 * @returns {{ command?: string, from?: string, restrict: boolean, other: string[] }}
 */
export function normalizeOptions(options) {
  const o = options && typeof options === 'object' ? options : {};
  /** @type {{ command?: string, from?: string, restrict: boolean, other: string[] }} */
  const out = { restrict: o.restrict === true, other: [...new Set((Array.isArray(o.other) ? o.other : []).map(String))].sort() };
  if (typeof o.command === 'string') out.command = o.command;
  if (typeof o.from === 'string') out.from = o.from;
  return out;
}

/**
 * Stable string of normalized options (key order fixed).
 * @param {any} options
 */
export function optionsKey(options) {
  const o = normalizeOptions(options);
  return JSON.stringify([o.command ?? null, o.from ?? null, o.restrict, o.other]);
}

/**
 * Identity of a grant regardless of its options.
 * @param {{ account: string, fingerprint: string }} grant
 */
export function grantKey(grant) {
  return `${grant.account}\u0000${grant.fingerprint}`;
}

/**
 * Identity of one option variant of a grant.
 * @param {{ account: string, fingerprint: string, options?: any }} grant
 */
export function variantKey(grant) {
  return `${grantKey(grant)}\u0000${optionsKey(grant.options)}`;
}

/**
 * Plain grant record (only the fields that define access).
 * @param {any} grant
 */
export function toGrant(grant) {
  return { account: String(grant.account), fingerprint: String(grant.fingerprint), options: normalizeOptions(grant.options) };
}

/**
 * Grants found in a snapshot, one per distinct `(account, fingerprint, options)`.
 * The same key in two files of one account with identical options is one grant.
 * @param {any} input - stored record or bare snapshot
 * @returns {Array<{ account: string, uid: number | null, shell: string, path: string, fingerprint: string, type: string, comment: string, options: ReturnType<typeof normalizeOptions> }>}
 */
export function grantsFromSnapshot(input) {
  const snapshot = snapshotBody(input);
  const accounts = snapshot?.authorizedKeys?.accounts;
  if (!Array.isArray(accounts)) return [];
  const seen = new Set();
  const grants = [];
  for (const account of accounts) {
    for (const file of Array.isArray(account?.files) ? account.files : []) {
      if (file?.status !== 'ok' || !Array.isArray(file.keys)) continue;
      for (const key of file.keys) {
        if (!key || typeof key.fingerprint !== 'string') continue;
        const grant = {
          account: String(account.user),
          uid: Number.isInteger(account.uid) ? account.uid : null,
          shell: String(account.shell || ''),
          path: String(file.path || ''),
          fingerprint: key.fingerprint,
          type: String(key.type || ''),
          comment: String(key.comment || ''),
          options: normalizeOptions(key.options),
        };
        const id = variantKey(grant);
        if (seen.has(id)) continue;
        seen.add(id);
        grants.push(grant);
      }
    }
  }
  return grants;
}

/**
 * Expected access of a host: baseline grants plus acknowledged grants.
 * @param {{ baseline?: any[] | null, acknowledged?: any[] | null }} input
 * @returns {{ grants: Array<ReturnType<typeof toGrant>>, variants: Map<string, Array<ReturnType<typeof normalizeOptions>>> }}
 */
export function buildExpectedAccess({ baseline = [], acknowledged = [] } = {}) {
  /** @type {Map<string, Array<ReturnType<typeof normalizeOptions>>>} */
  const variants = new Map();
  const seen = new Set();
  const grants = [];
  for (const raw of [...(baseline || []), ...(acknowledged || [])]) {
    if (!raw || typeof raw.account !== 'string' || typeof raw.fingerprint !== 'string') continue;
    const grant = toGrant(raw);
    const id = variantKey(grant);
    if (seen.has(id)) continue;
    seen.add(id);
    grants.push(grant);
    const key = grantKey(grant);
    if (!variants.has(key)) variants.set(key, []);
    /** @type {any[]} */ (variants.get(key)).push(grant.options);
  }
  return { grants, variants };
}

/**
 * Normalize `context.expectedAccess`: a `buildExpectedAccess` result, `{ grants }`
 * or a plain grant array.
 * @param {any} expected
 */
export function asExpectedAccess(expected) {
  if (!expected) return null;
  if (expected.variants instanceof Map) return expected;
  if (Array.isArray(expected)) return buildExpectedAccess({ baseline: expected });
  if (Array.isArray(expected.grants)) return buildExpectedAccess({ baseline: expected.grants });
  return buildExpectedAccess({ baseline: expected.baseline, acknowledged: expected.acknowledged });
}

/**
 * Restriction kinds present in `expected` but missing from `current`.
 * @param {any} expected
 * @param {any} current
 * @returns {string[]}
 */
export function restrictionsLost(expected, current) {
  const e = normalizeOptions(expected);
  const c = normalizeOptions(current);
  const lost = [];
  if (e.command !== undefined && c.command === undefined) lost.push('command');
  if (e.from !== undefined && c.from === undefined) lost.push('from');
  if (e.restrict && !c.restrict) lost.push('restrict');
  return lost;
}

/**
 * Classify a current grant against expected access.
 *
 * - `expected`: the exact option variant is expected;
 * - `new`: the `(account, fingerprint)` pair is not expected at all;
 * - `restriction-lost`: some expected variant had `command=` / `from=` /
 *   `restrict` that the current line no longer has. With several expected
 *   variants **any** variant counts: a line that drops a restriction a human
 *   accepted is a loss even if another expected variant never had it;
 * - `options-changed`: the options differ without losing a restriction kind.
 *
 * @param {any} grant
 * @param {ReturnType<typeof buildExpectedAccess>} expected
 * @returns {{ status: 'expected' | 'new' | 'restriction-lost' | 'options-changed', lost: string[] }}
 */
export function classifyGrant(grant, expected) {
  const variants = expected.variants.get(grantKey(grant));
  if (!variants || variants.length === 0) return { status: 'new', lost: [] };
  const key = optionsKey(grant.options);
  if (variants.some((v) => optionsKey(v) === key)) return { status: 'expected', lost: [] };
  const lost = new Set();
  for (const v of variants) for (const kind of restrictionsLost(v, grant.options)) lost.add(kind);
  if (lost.size > 0) return { status: 'restriction-lost', lost: RESTRICTION_KINDS.filter((k) => lost.has(k)) };
  return { status: 'options-changed', lost: [] };
}
