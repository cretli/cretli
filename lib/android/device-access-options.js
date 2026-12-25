export const DEVICE_ACCESS_RELEASE_MINUTES = Object.freeze({ once: 15, session: 60, hours8: 480, hours24: 1440 });
export const DEVICE_ACCESS_CONSENT_DECISIONS = Object.freeze([...Object.keys(DEVICE_ACCESS_RELEASE_MINUTES), 'permanent', 'deny']);

/** @param {string} decision */
export function grantsDeviceAccess(decision) {
  return decision === 'permanent' || Object.hasOwn(DEVICE_ACCESS_RELEASE_MINUTES, decision);
}
