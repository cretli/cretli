/**
 * Quota pools inside one harness account. Antigravity meters Gemini models and
 * Claude/GPT models separately (`agy -p /usage`), so an exhausted pool must not
 * lock the models of the other one.
 */

import { decodeModelValue } from '../model-catalog.js';

/** @type {Record<string, Array<{ pool: string, pattern: RegExp }>>} */
const HARNESS_QUOTA_POOLS = {
  antigravity: [
    { pool: 'gemini', pattern: /^gemini/ },
    { pool: 'claude_gpt', pattern: /^(?:claude|gpt)/ },
  ],
};

const clean = (/** @type {unknown} */ value) => String(value ?? '').trim().toLowerCase();

/**
 * @param {unknown} harness
 * @param {unknown} model
 * @returns {string} pool id, or '' when the pool cannot be determined
 */
export function quotaPoolFor(harness, model) {
  const pools = HARNESS_QUOTA_POOLS[clean(harness)];
  if (!pools) return '';
  const id = clean(decodeModelValue(String(model ?? '').trim()).modelId);
  return pools.find(({ pattern }) => pattern.test(id))?.pool || '';
}

/**
 * Whether a lockout row applies to a model, as far as quota pools go. A row
 * without a pool is not restricted. A pool row never covers a harness-level
 * question (empty model), and covers a model of unknown pool to stay safe.
 *
 * @param {Record<string, any> | null | undefined} row
 * @param {unknown} model
 * @returns {boolean}
 */
export function lockoutPoolCovers(row, model) {
  const pool = clean(row?.quotaPool);
  if (!pool) return true;
  if (!clean(model)) return false;
  const wanted = quotaPoolFor(row?.harness, model);
  return !wanted || wanted === pool;
}

/**
 * Rows that block every model of their harness: rows with neither a model nor a
 * pool, plus pool rows of a harness whose pools are all locked.
 *
 * @param {Array<Record<string, any>>} rows active rows
 * @returns {Array<Record<string, any>>}
 */
export function wholeHarnessLockoutRows(rows) {
  /** @type {Map<string, Set<string>>} */
  const locked = new Map();
  for (const row of rows) {
    if (!row?.quotaPool) continue;
    const harness = clean(row.harness);
    locked.set(harness, (locked.get(harness) || new Set()).add(clean(row.quotaPool)));
  }
  return rows.filter((row) => {
    if (clean(row?.model)) return false;
    if (!row?.quotaPool) return true;
    const harness = clean(row.harness);
    return (HARNESS_QUOTA_POOLS[harness] || []).every(({ pool }) => locked.get(harness)?.has(pool));
  });
}
