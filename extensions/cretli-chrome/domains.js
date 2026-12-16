// Shared by the service worker, popup, options page and tests.
// Consent is scoped to the exact host: without the public suffix list a
// "registrable domain" guess would let one tenant of a shared suffix
// (e.g. alice.github.io) approve another (bob.github.io).

/** Lower-case host, or '' for IP literals, single labels and malformed names. */
export function consentHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/\.$/, '');
  if (!host || host.length > 253 || !/^[a-z0-9.-]+$/.test(host)) return '';
  const labels = host.split('.');
  if (labels.length < 2 || labels.some((label) => !label || label.length > 63)) return '';
  if (labels.every((label) => /^\d+$/.test(label))) return '';
  return host;
}

// The one Cretli address the user approved in the popup. Unlike a consent host it is a
// full origin (scheme, host and port), so no other app on the same host matches it.
let selfOrigin = '';

/** Origin of a usable Cretli address (https only), or ''. */
export function normalizeSelfOrigin(value) {
  try {
    const parsed = new URL(String(value || '').trim());
    if (parsed.username || parsed.password) return '';
    if (parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function setSelfOrigin(value) {
  selfOrigin = normalizeSelfOrigin(value);
}

export function getSelfOrigin() {
  return selfOrigin;
}

/** Whether a consent scope is the approved Cretli origin (navigation-only access). */
export function isSelfScope(scope) {
  return !!selfOrigin && scope === selfOrigin;
}

/**
 * Consent scope of a URL: the Cretli origin itself when it matches, otherwise the
 * consent host of an https URL on the default port without userinfo, or ''.
 */
export function domainOfUrl(url) {
  try {
    const parsed = new URL(url);
    if (selfOrigin && parsed.origin === selfOrigin && !parsed.username && !parsed.password) return selfOrigin;
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return '';
    return consentHost(parsed.hostname);
  } catch {
    return '';
  }
}

/** Optional wildcard host permission used in Cretli-only approval mode. */
export const ALL_HTTPS_ORIGIN = 'https://*/*';

/** Chrome match pattern for exactly this host (no subdomains, no shared suffix). */
export function originsFor(host) {
  if (String(host).includes('://')) {
    // Chrome match patterns carry no port.
    const parsed = new URL(host);
    return [`${parsed.protocol}//${parsed.hostname}/*`];
  }
  return [`https://${host}/*`];
}
