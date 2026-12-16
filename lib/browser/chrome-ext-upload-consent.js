/**
 * Human consent for `chrome_ext_upload` of files other than images and Android packages.
 *
 * Such a file leaves this machine for an external site, so the owner sees the host, the resolved
 * path and the size on a `chrome_ext_upload` chat card before anything is sent.
 * A grant is bound to the chat, the exact host and the file content (SHA-256), lives in memory
 * and expires after CHROME_EXT_UPLOAD_GRANT_MS. Only the owner-authenticated REST route
 * (`POST /api/browser/chrome-ext/upload-consents/:id`) may resolve a card.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { wakeChatAfterChromeExtConsent } from './chrome-ext-consent-wake.js';

export const CHROME_EXT_UPLOAD_CONSENT_KIND = 'chrome_ext_upload';
export const CHROME_EXT_UPLOAD_CONSENT_DECISIONS = Object.freeze(['once', 'deny']);
export const CHROME_EXT_UPLOAD_CONSENT_TIMEOUT_MS = 600_000;
export const CHROME_EXT_UPLOAD_GRANT_MS = 900_000;
const MAX_PENDING_PER_CHAT = 5;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * @typedef {{ name: string, path: string, size: number, sha256: string }} UploadConsentFile
 * @param {{
 *   timeoutMs?: number,
 *   grantMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 *   idFactory?: () => string,
 *   onResolved?: (event: { chatId: string, consentId: string, approved: boolean, subject: string }) => void,
 * }} [options]
 */
export function createChromeExtUploadConsent(options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : CHROME_EXT_UPLOAD_CONSENT_TIMEOUT_MS;
  const grantMs = Number(options.grantMs) > 0 ? Number(options.grantMs) : CHROME_EXT_UPLOAD_GRANT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `ceu-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Map<string, number>} grant key -> expiry */
  const grants = new Map();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const observers = new Set();

  const grantKey = (chatId, domain, sha256) => [chatId, domain, sha256].join('\u0000');
  const emit = (event) => {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a tool call. */ }
    }
  };
  const describe = ({ id, chatId, domain, files, createdAt, expiresAt }) => ({
    id, chatId, domain, files: files.map(({ name, path, size }) => ({ name, path, size })), createdAt, expiresAt,
  });

  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }

  return {
    /**
     * @param {{ chatId: string, domain: string, sha256: string }} input
     */
    isGranted({ chatId, domain, sha256 }) {
      const key = grantKey(chatId, domain, sha256);
      const expiresAt = grants.get(key);
      if (!expiresAt) return false;
      if (expiresAt > now()) return true;
      grants.delete(key);
      return false;
    },

    /**
     * Raises (or returns the live) card for these files. Non-blocking.
     * @param {{ chatId: string, domain: string, files: UploadConsentFile[] }} input
     * @returns {string} consent id, or '' when no card could be raised
     */
    prompt(input) {
      const chatId = text(input?.chatId, 128);
      const domain = text(input?.domain, 255);
      const files = Array.isArray(input?.files) ? input.files : [];
      if (!chatId || !domain || !files.length) return '';
      const digest = files.map((file) => file.sha256).sort().join(',');
      const mine = [...pending.values()].filter((entry) => entry.chatId === chatId);
      const existing = mine.find((entry) => entry.domain === domain && entry.digest === digest);
      if (existing) return existing.id;
      if (mine.length >= MAX_PENDING_PER_CHAT) return '';
      const createdAt = now();
      const entry = { id: nextId(), chatId, domain, digest, files, createdAt, expiresAt: createdAt + timeoutMs, timer: null };
      entry.timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return entry.id;
    },

    /**
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [scope]
     */
    resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!CHROME_EXT_UPLOAD_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      const approved = decision === 'once';
      if (approved) {
        for (const file of entry.files) grants.set(grantKey(entry.chatId, entry.domain, file.sha256), now() + grantMs);
      }
      settle(entry, decision);
      const names = entry.files.map((file) => file.name).join(', ');
      options.onResolved?.({ chatId: entry.chatId, consentId: entry.id, approved, subject: `the upload of ${names} to ${entry.domain}` });
      return { ok: true, decision };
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
      for (const key of [...grants.keys()]) if (key.startsWith(`${target}\u0000`)) grants.delete(key);
      for (const entry of [...pending.values()]) if (entry.chatId === target) settle(entry, 'deny');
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
export function getChromeExtUploadConsent() {
  if (!shared) {
    shared = createChromeExtUploadConsent({ onResolved: wakeChatAfterChromeExtConsent });
    getConsentWidgetBridge().attach(CHROME_EXT_UPLOAD_CONSENT_KIND, shared);
  }
  return shared;
}

/** Test hook. */
export function setChromeExtUploadConsent(registry) { shared = registry || null; }
