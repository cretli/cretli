/**
 * Human consent registry for Cretli Chrome extension domain approval.
 *
 * When an agent calls a `chrome_ext_*` tool against a host that is not yet on
 * the owner's allowlist, the bridge records the pending host and raises a
 * `chrome_ext_domain` consent card in the chat stream. Only the owner-authenticated
 * REST route (`POST /api/browser/chrome-ext/domain-consents/:id`) may resolve it:
 * - `allow`: approves the exact host for reading & downloading PDF/CSV;
 * - `interact`: approves the exact host including interactive form filling & upload;
 * - `deny`: rejects and removes the pending request.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { consentHost, getChromeExtStore } from './chrome-ext-store.js';
import { wakeChatAfterChromeExtConsent } from './chrome-ext-consent-wake.js';

export const CHROME_EXT_DOMAIN_CONSENT_KIND = 'chrome_ext_domain';
export const CHROME_EXT_DOMAIN_CONSENT_DECISIONS = Object.freeze(['allow', 'interact', 'deny']);
export const CHROME_EXT_DOMAIN_CONSENT_TIMEOUT_MS = 600_000;
export const MAX_PENDING_PER_CHAT = 10;

/** A manual handoff URL never carries credentials, queries or fragments. */
export function chromeExtLocalHandoffUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return '';
    if (consentHost(url.hostname) && !url.port) return '';
    return `${url.origin}${url.pathname}`;
  } catch { return ''; }
}

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * @param {{
 *   store?: ReturnType<typeof getChromeExtStore>,
 *   pushDomains?: (ownerId: string) => void,
 *   timeoutMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 *   onChange?: (event: { chatId: string }) => void,
 *   idFactory?: () => string,
 *   onResolved?: (event: { chatId: string, consentId: string, approved: boolean, subject: string }) => void,
 * }} [options]
 */
export function createChromeExtDomainConsent(options = {}) {
  const getStore = () => options.store || getChromeExtStore();
  const pushDomains = (ownerId) => {
    try { options.pushDomains?.(ownerId); } catch { /* Best-effort live push. */ }
  };
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : CHROME_EXT_DOMAIN_CONSENT_TIMEOUT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `ced-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const observers = new Set();

  const notify = (chatId) => {
    try { options.onChange?.({ chatId }); } catch { /* Best-effort live push. */ }
  };
  const emit = (event) => {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a tool call. */ }
    }
  };
  const describe = ({ id, chatId, ownerId, domain, selfUrl, toolName, createdAt, expiresAt }) => ({
    id, chatId, ownerId, domain, ...(selfUrl ? { selfUrl } : {}), toolName, createdAt, expiresAt,
  });

  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    notify(entry.chatId);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }

  return {
    /**
     * Raises (or returns an existing live) consent card for `(chatId, domain)`.
     * Non-blocking so the tool returns `E_DOMAIN_NOT_ALLOWED` immediately while
     * the card stays interactive in the chat stream.
     * @param {{ chatId: string, ownerId: string, domain: string, selfUrl?: string, toolName?: string }} input
     * @returns {string} consent id, or '' when skipped
     */
    prompt(input) {
      const chatId = text(input?.chatId, 128);
      const ownerId = text(input?.ownerId, 128);
      const selfUrl = chromeExtLocalHandoffUrl(input?.selfUrl);
      const domain = selfUrl ? new URL(selfUrl).origin : consentHost(input?.domain);
      if (!chatId || !ownerId || !domain) return '';
      const existing = [...pending.values()].find((entry) => entry.chatId === chatId && entry.domain === domain);
      if (existing) return existing.id;
      const chatPending = [...pending.values()].filter((entry) => entry.chatId === chatId).length;
      if (chatPending >= MAX_PENDING_PER_CHAT) return '';

      const createdAt = now();
      const entry = {
        id: nextId(),
        chatId,
        ownerId,
        domain,
        ...(selfUrl ? { selfUrl } : {}),
        toolName: text(input?.toolName, 64),
        createdAt,
        expiresAt: createdAt + timeoutMs,
      };
      entry.timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      notify(chatId);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return entry.id;
    },

    /**
     * Human answer from the owner-authenticated REST route.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string, selfAccess?: (ownerId: string, origin: string) => string, pushDomains?: (ownerId: string) => void }} [opts]
     */
    resolve(id, decision, { chatId = '', selfAccess, pushDomains: pushOverride } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!CHROME_EXT_DOMAIN_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      if (entry.selfUrl) {
        if (decision === 'interact') return { ok: false, status: 400, error: 'invalid-decision' };
        // Recheck on submit because the extension can disconnect or change origins.
        if (decision === 'allow' && selfAccess?.(entry.ownerId, entry.domain) !== 'ready') {
          return { ok: false, status: 409, error: 'chrome-self-access-required' };
        }
        settle(entry, decision);
        options.onResolved?.({ chatId: entry.chatId, consentId: entry.id,
          approved: decision === 'allow', subject: `a retry after configuring Cretli page access for ${entry.domain}` });
        return { ok: true, domain: entry.domain, decision };
      }
      const store = getStore();
      if (decision === 'allow') {
        store.approveDomain(entry.ownerId, entry.domain, { interact: false });
      } else if (decision === 'interact') {
        store.approveDomain(entry.ownerId, entry.domain, { interact: true });
      } else {
        store.removeDomain(entry.ownerId, entry.domain);
      }
      if (typeof pushOverride === 'function') pushOverride(entry.ownerId);
      else pushDomains(entry.ownerId);
      settle(entry, decision);
      options.onResolved?.({
        chatId: entry.chatId, consentId: entry.id, approved: decision !== 'deny',
        subject: `the domain ${entry.domain}${decision === 'interact' ? ' with forms and uploads' : ''}`,
      });
      return { ok: true, domain: entry.domain, decision };
    },

    /**
     * Settles any live chat cards for `(ownerId, domain)` when the human acts in Settings.
     * @param {string} ownerId
     * @param {string} domain
     * @param {'allow' | 'interact' | 'deny'} outcome
     */
    settleByDomain(ownerId, domain, outcome) {
      const owner = text(ownerId, 128);
      const normalized = consentHost(domain);
      if (!owner || !normalized) return 0;
      let count = 0;
      for (const entry of [...pending.values()]) {
        if (entry.ownerId === owner && entry.domain === normalized) {
          settle(entry, outcome);
          count += 1;
        }
      }
      return count;
    },

    list(chatId = '') {
      return [...pending.values()].filter((entry) => entry.chatId === chatId).map(describe);
    },

    get(id) {
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
    },

    clearChat(chatId) {
      const target = text(chatId, 128);
      if (!target) return;
      for (const entry of [...pending.values()]) {
        if (entry.chatId === target) settle(entry, 'deny');
      }
    },

    observe(observer) {
      if (typeof observer !== 'function') return () => {};
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
  };
}

let shared = null;
/** Process-wide registry, observed by the chat consent widget bridge. */
export function getChromeExtDomainConsent() {
  if (!shared) {
    shared = createChromeExtDomainConsent({ onResolved: wakeChatAfterChromeExtConsent });
    getConsentWidgetBridge().attach(CHROME_EXT_DOMAIN_CONSENT_KIND, shared);
  }
  return shared;
}

/** Test hook. */
export function setChromeExtDomainConsent(registry) { shared = registry || null; }
