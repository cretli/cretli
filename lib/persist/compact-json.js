/**
 * Memory-lean helpers for JSON-shaped rows that stay cached for the life of the server.
 *
 * V8 keeps an object as a hash table once many properties were added one by one (`out[key] = ...`) or when
 * `JSON.parse` meets too many key combinations. For a delegation row with ~90 keys that costs about 6 KB per
 * copy; the same object built with a spread takes about 1 KB. `JSON.parse` also allocates every repeated value
 * (paths, model ids, test ids) again for each row, so equal strings are shared through a small pool.
 * Both are invisible to readers: keys, their order and all values stay the same.
 */

const MIN_POOLED_LENGTH = 11; // V8 already shares shorter strings coming out of JSON.parse.
const MAX_POOLED_LENGTH = 256;
const POOL_MAX_ENTRIES = 20_000;

/** @type {Map<string, string>} */
const pool = new Map();

/**
 * The shared instance of an equal string seen recently, or `value` itself.
 *
 * @param {string} value
 * @returns {string}
 */
export function shareString(value) {
  if (value.length < MIN_POOLED_LENGTH || value.length > MAX_POOLED_LENGTH) return value;
  const shared = pool.get(value);
  if (shared !== undefined) return shared;
  // Unique values (hashes, timestamps) would grow the pool forever; starting over keeps the frequent ones cheap.
  if (pool.size >= POOL_MAX_ENTRIES) pool.clear();
  pool.set(value, value);
  return value;
}

/**
 * Lean equivalent of a freshly parsed JSON value. Takes ownership of `value`: arrays are reused in place.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function compactJsonValue(value) {
  if (typeof value === 'string') return /** @type {any} */ (shareString(value));
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const item = value[i];
      if (typeof item === 'string' || (item !== null && typeof item === 'object')) value[i] = compactJsonValue(item);
    }
    return value;
  }
  /** @type {Record<string, any>} */
  const out = { ...value };
  for (const key of Object.keys(out)) {
    const item = out[key];
    if (key === '__proto__') continue;
    if (typeof item === 'string') out[key] = shareString(item);
    else if (item !== null && typeof item === 'object') out[key] = compactJsonValue(item);
  }
  return /** @type {any} */ (out);
}

/**
 * Deep clone of JSON-shaped data (plain arrays and objects only) that keeps the lean object layout.
 *
 * @param {any} value
 * @returns {any}
 */
export function cloneJsonValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const copy = value.slice();
    for (let i = 0; i < copy.length; i += 1) {
      const item = copy[i];
      if (item !== null && typeof item === 'object') copy[i] = cloneJsonValue(item);
    }
    return copy;
  }
  /** @type {Record<string, any>} */
  const out = { ...value };
  // for...in avoids the per-object key-array allocation; the spread left only own keys.
  for (const key in out) {
    const item = out[key];
    if (item !== null && typeof item === 'object' && key !== '__proto__') out[key] = cloneJsonValue(item);
  }
  return out;
}
