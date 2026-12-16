/**
 * Values derived from a stable chat rows array (see mcp-chat-rows.js), cached
 * until the array is replaced. Pure: no persistence imports, so tool modules
 * can use it without loading the data directory at import time.
 */
const MAX_DERIVED = 64;

/** @type {WeakMap<object, Map<string, any>>} */
const derived = new WeakMap();

/**
 * Memoize a value derived from a stable rows array. Unknown arrays build anew.
 *
 * @template T
 * @param {readonly any[]} rows
 * @param {string} key
 * @param {(rows: readonly any[]) => T} build
 * @returns {T}
 */
export function memoForChatRows(rows, key, build) {
  if (!rows || typeof rows !== 'object') return build(rows);
  let bucket = derived.get(rows);
  if (!bucket) {
    bucket = new Map();
    derived.set(rows, bucket);
  }
  if (bucket.has(key)) return bucket.get(key);
  const value = build(rows);
  if (bucket.size >= MAX_DERIVED) bucket.clear();
  bucket.set(key, value);
  return value;
}
