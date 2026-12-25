/**
 * Glue between "Take over" (banner in a chat or in Remote desktop) and the owner's normal desktop session.
 * The banner calls the owner route; once the server confirmed that the lock is off, this asks the Desktop panel
 * to start a regular session, opening Remote desktop first when the click came from a chat.
 */

export const DESKTOP_TAKEOVER_EVENT = 'cretli:desktop-takeover';
let pendingStart = false;

/** Called after the takeover route answered. */
export function announceDesktopTakeover() {
  pendingStart = true;
  window.dispatchEvent(new CustomEvent(DESKTOP_TAKEOVER_EVENT));
}

/** A freshly mounted Desktop panel asks whether it was opened by a takeover; the flag is single use. */
export function consumeDesktopTakeover() {
  const was = pendingStart;
  pendingStart = false;
  return was;
}
