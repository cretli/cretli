import { cretliApiFetch } from '../lib/cretliApiRequest.js';

/** Set when the user forgets the phone in settings, so it does not pair itself again right away. */
const FORGOTTEN_KEY = 'cretli-companion-forgotten';

/** @param {boolean} forgotten @param {Storage} [storage] */
export function rememberCompanionForgotten(forgotten, storage = globalThis.localStorage) {
  try {
    if (forgotten) storage.setItem(FORGOTTEN_KEY, '1');
    else storage.removeItem(FORGOTTEN_KEY);
  } catch { /* Without storage the phone may pair itself again on the next start. */ }
}

/**
 * Pairs the signed-in Android app by itself: its bubble knows the projects only once it is paired.
 * A phone whose access was revoked answers the status check with an error and stays unpaired.
 *
 * @param {{ companionStatus: () => Promise<any>, pairCompanion: (code: string) => Promise<any> }} bridge
 * @param {{ fetchImpl?: typeof cretliApiFetch, storage?: Storage }} [options]
 * @returns {Promise<boolean>} true when the phone was paired now
 */
export async function pairCompanionPhone(bridge, { fetchImpl = cretliApiFetch, storage = globalThis.localStorage } = {}) {
  try {
    if (storage?.getItem(FORGOTTEN_KEY)) return false;
  } catch { /* Storage may be blocked. */ }
  if ((await bridge.companionStatus()).paired !== false) return false;
  const response = await fetchImpl('/api/companion/pairing-codes', { method: 'POST' });
  const data = await response.json();
  if (!response.ok || !data?.code) return false;
  await bridge.pairCompanion(data.code);
  return true;
}

export function initMobileCompanion(bridge) {
  // Settings show the state and offer pairing by hand when this fails.
  void pairCompanionPhone(bridge).catch(() => {});
  return () => {};
}
