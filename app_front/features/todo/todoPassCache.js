/**
 * Memo that lives for one synchronous paint of the Todo list. Row helpers derive
 * their answers from the whole items array (id index, child groups, blocked
 * set); rebuilding those for every row made a paint O(rows x items). Inside a
 * pass nothing can change the list, so each derivation is built once per array
 * and dropped when the pass ends. Outside a pass every call builds afresh.
 */

/** @type {WeakMap<object, Map<unknown, unknown>> | null} */
let activePaintPass = null;

/**
 * @template T
 * @param {() => T} paint synchronous work; nested calls join the outer pass
 * @param {WeakMap<object, Map<unknown, unknown>>} [cache] cache of an earlier
 *   pass, for the later slices of one paint over an unchanged list
 * @returns {T}
 */
export function runTodoPaintPass(paint, cache = new WeakMap()) {
  if (activePaintPass) return paint();
  activePaintPass = cache;
  try {
    return paint();
  } finally {
    activePaintPass = null;
  }
}

/** The running pass's cache, so a deferred slice of the same paint can reuse it. */
export function currentTodoPaintCache() {
  return activePaintPass || new WeakMap();
}

/**
 * @template T
 * @param {unknown} source array the value is derived from
 * @param {unknown} key
 * @param {() => T} build
 * @returns {T}
 */
export function passMemo(source, key, build) {
  if (!activePaintPass || !Array.isArray(source)) return build();
  let values = activePaintPass.get(source);
  if (!values) {
    values = new Map();
    activePaintPass.set(source, values);
  }
  if (!values.has(key)) values.set(key, build());
  return /** @type {T} */ (values.get(key));
}
