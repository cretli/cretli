/** Same value as DESKTOP_AGENT_ACTIVE in lib/desktop/agent-lock.js: HTTP 423 while an agent controls the desktop. */
const DESKTOP_AGENT_ACTIVE = 'desktop-agent-active';

export const DESKTOP_LOCKED_KEY = 'chatWidgets.consent.desktopLocked';

/** Refusal codes of the consent routes that need their own text; the rest keep the card's general one. */
const REFUSALS = new Map([
  [DESKTOP_AGENT_ACTIVE, DESKTOP_LOCKED_KEY],
  ...['not-found', 'consent-not-found', 'desktop-request-unknown']
    .map((code) => /** @type {[string, string]} */ ([code, 'chatWidgets.consent.answerGone'])),
  ['forbidden-chat', 'chatWidgets.consent.foreign'],
  ...['auth-required', 'csrf-required', 'forbidden', 'human-required', 'human-session-required', 'owner-required', 'owner-session-required']
    .map((code) => /** @type {[string, string]} */ ([code, 'chatWidgets.consent.answerSession'])),
]);

/**
 * Translation key for a consent answer the server refused. The desktop lock gets its own text,
 * because repeating the answer cannot work until the agent is paused or finishes.
 *
 * @param {{ code?: unknown, error?: unknown } | null | undefined} payload
 * @param {string} fallback key of the card's general error
 * @returns {string}
 */
export function answerErrorKey(payload, fallback) {
  return REFUSALS.get(String(payload?.code || '')) || REFUSALS.get(String(payload?.error || '')) || fallback;
}

/**
 * Translation key for an answer without a reply. The server may have recorded it, so the card is read again.
 *
 * @param {unknown} error
 * @param {string} fallback
 * @returns {string}
 */
export function answerFailureKey(error, fallback) {
  const lost = error instanceof TypeError || /** @type {any} */ (error)?.name === 'AbortError';
  return lost ? 'chatWidgets.consent.answerUnknown' : fallback;
}
