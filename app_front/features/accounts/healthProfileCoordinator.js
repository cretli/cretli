/**
 * Coordinates account-listing transactions that can update the shared health scope.
 * A token remains valid only until another source starts a newer transaction.
 */

let revision = 0;

/** @param {string} source @returns {{ revision: number, source: string }} */
export function beginHealthProfileTransaction(source) {
  return { revision: ++revision, source: String(source || 'unknown') };
}

/** @param {{ revision: number }} token @returns {boolean} */
export function isCurrentHealthProfileTransaction(token) {
  return Boolean(token && token.revision === revision);
}
