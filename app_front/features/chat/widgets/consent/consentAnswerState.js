/**
 * State of an answer being given to a consent, shared by every copy of its card on the page: the card
 * in the chat and the same card opened in a dialog show one busy flag, one error and one set of choices.
 */

/** @typedef {{ busy: boolean, error: string, agent: Record<string, any> | null }} ConsentAnswer */

const IDLE = Object.freeze({ busy: false, error: '', agent: null });
/** @type {Map<string, ConsentAnswer>} */
const answers = new Map();
/** @type {Set<(consentId: string) => void>} */
const listeners = new Set();

/** @param {string} consentId @returns {Readonly<ConsentAnswer>} */
export function consentAnswer(consentId) {
  return answers.get(consentId) || IDLE;
}

/** @param {string} consentId @param {Partial<ConsentAnswer>} change */
export function setConsentAnswer(consentId, change) {
  if (!consentId) return;
  answers.set(consentId, { ...consentAnswer(consentId), ...change });
  for (const listener of [...listeners]) listener(consentId);
}

/** A settled consent needs no state. @param {string} consentId */
export function forgetConsentAnswer(consentId) {
  answers.delete(consentId);
}

/** @param {(consentId: string) => void} listener @returns {() => void} unsubscribe */
export function onConsentAnswer(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
