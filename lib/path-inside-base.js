/**
 * Dependency-free path containment check. Lives apart from `git-context.js`
 * so low-level modules (source trust, context registry) can use it without
 * pulling in the todo/delegation graph and closing an import cycle.
 */
import path from 'node:path';

/**
 * True when `targetReal` is `baseReal` itself or lives below it.
 *
 * @param {string} baseReal
 * @param {string} targetReal
 * @returns {boolean}
 */
export function isPathInsideBase(baseReal, targetReal) {
  if (!baseReal || !targetReal) return false;
  return targetReal === baseReal || targetReal.startsWith(baseReal + path.sep);
}
