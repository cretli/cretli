/**
 * The part of the Companion API a paired device token may call. Everything else,
 * including pairing-code minting and device management, is human-only.
 */

/** @type {ReadonlyArray<{ method: string, pattern: RegExp }>} */
const DEVICE_ROUTES = Object.freeze([
  { method: 'GET', pattern: /^\/api\/companion\/me$/ },
  { method: 'GET', pattern: /^\/api\/companion\/workspaces$/ },
  { method: 'GET', pattern: /^\/api\/companion\/icons\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/companion\/resolve$/ },
  { method: 'POST', pattern: /^\/api\/companion\/reports$/ },
  { method: 'POST', pattern: /^\/api\/companion\/reports\/[^/]+\/attachments$/ },
  { method: 'POST', pattern: /^\/api\/companion\/context$/ },
  { method: 'GET', pattern: /^\/api\/companion\/status$/ },
  { method: 'GET', pattern: /^\/api\/assistant\/me$/ },
  { method: 'POST', pattern: /^\/api\/assistant\/replies$/ },
  { method: 'POST', pattern: /^\/api\/assistant\/replies\/[^/]+\/tools\/[^/]+$/ },
]);

/**
 * @param {string} reqPath
 * @param {string} method
 */
export function isCompanionDeviceApiPath(reqPath, method) {
  const verb = String(method || 'GET').toUpperCase();
  const pathname = String(reqPath || '');
  return DEVICE_ROUTES.some((route) => route.method === verb && route.pattern.test(pathname));
}
