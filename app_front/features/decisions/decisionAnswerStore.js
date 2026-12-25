/** Decision answers that the server has not confirmed yet, kept in this browser by card id. */

export const DECISION_ANSWERS_KEY = 'cretli-decision-answers';

/** @returns {Record<string, any>} */
export function readStoredAnswers() {
  try {
    const rows = JSON.parse(localStorage.getItem(DECISION_ANSWERS_KEY) || '{}');
    return rows && typeof rows === 'object' && !Array.isArray(rows) ? rows : {};
  } catch { return {}; }
}

/**
 * @param {string} id
 * @param {Record<string, any> | null} record `null` removes the answer
 * @returns {boolean} false when this browser does not store data
 */
export function writeStoredAnswer(id, record) {
  try {
    const rows = readStoredAnswers();
    if (record) rows[id] = record;
    else delete rows[id];
    if (Object.keys(rows).length) localStorage.setItem(DECISION_ANSWERS_KEY, JSON.stringify(rows));
    else localStorage.removeItem(DECISION_ANSWERS_KEY);
    return true;
  } catch { return false; }
}

/**
 * Session boundary (logout, 401): answers of the ended session are never sent by the next one.
 *
 * @param {Storage | null | undefined} storage
 */
export function clearStoredDecisionAnswers(storage) {
  try { storage?.removeItem(DECISION_ANSWERS_KEY); } catch { /* Nothing was stored. */ }
}
