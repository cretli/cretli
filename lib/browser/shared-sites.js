import { domainOfUrl, getChromeExtStore, INSTANCE_OWNER_ID } from './chrome-ext-store.js';
import { isLocalHostname } from './url-policy.js';

/** Only the exact canonical HTTPS origin can use an extension host grant. */
export function sharedSiteHost(origin) {
  const host = domainOfUrl(origin);
  return host && origin === `https://${host}` && !isLocalHostname(host) ? host : '';
}

/** Read through at request time so a revocation never leaves a copied workspace grant. */
export function isSharedSite(origin, store = getChromeExtStore()) {
  const host = sharedSiteHost(origin);
  return Boolean(host && store.isDomainAllowed(INSTANCE_OWNER_ID, host));
}
