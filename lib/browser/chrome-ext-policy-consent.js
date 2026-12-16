/**
 * Human consent for the workspace Browser policy switch "Cretli Chrome extension".
 *
 * When an interactive chat calls a `chrome_ext_*` tool while the workspace policy
 * `allowCretliChromeExtension` is off, the tool raises a `chrome_ext_policy`
 * consent card in the chat instead of only telling the user to open Settings.
 * The tool waits briefly for the answer; the card stays live longer.
 * - `once`: this chat only, kept in memory (dropped on restart), never persisted;
 * - `allow`: turns the workspace policy on (the same switch as Settings);
 * - `deny`: the agent gets a clear refusal.
 * Only the owner-authenticated REST route
 * (`POST /api/browser/chrome-ext/policy-consents/:id`) may resolve a card.
 * The card only answers the policy question: pairing, the kill switch and the
 * per-domain allowlist still apply afterwards.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { loadSettings } from '../persist/settings.js';
import { resolveDataPath } from '../runtime-paths.js';
import { enableCretliChromeExtension } from './policy-store.js';

export const CHROME_EXT_POLICY_CONSENT_KIND = 'chrome_ext_policy';
export const CHROME_EXT_POLICY_CONSENT_DECISIONS = Object.freeze(['once', 'allow', 'deny']);
export const CHROME_EXT_POLICY_CONSENT_TIMEOUT_MS = 600_000;
export const CHROME_EXT_POLICY_CONSENT_WAIT_MS = Math.min(25_000,
  Math.max(1, Number(process.env.CRETLI_BROWSER_CONSENT_WAIT_MS) || 20_000));
const MAX_PENDING_PER_CHAT = 3;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * @param {{
 *   persistPolicy?: (workspaceKey: string) => void,
 *   timeoutMs?: number,
 *   waitMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 *   idFactory?: () => string,
 * }} [options]
 */
export function createChromeExtPolicyConsent(options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : CHROME_EXT_POLICY_CONSENT_TIMEOUT_MS;
  const waitMs = Number(options.waitMs) > 0 ? Number(options.waitMs) : CHROME_EXT_POLICY_CONSENT_WAIT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `cep-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Set<string>} chat ids granted `once` */
  const onceGrants = new Set();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const observers = new Set();

  const emit = (event) => {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a tool call. */ }
    }
  };
  /** Public fields only; the workspace key stays server-side. */
  const describe = ({ id, chatId, toolName, workspaceLabel, createdAt, expiresAt }) => ({
    id, chatId, toolName, workspaceLabel, createdAt, expiresAt,
  });

  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    for (const resolve of entry.waiters) resolve(outcome);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }

  function waitFor(entry) {
    return new Promise((resolve) => {
      const waiter = (outcome) => { clearTimeoutFn(timer); resolve(outcome); };
      entry.waiters.push(waiter);
      const timer = setTimeoutFn(() => {
        entry.waiters = entry.waiters.filter((candidate) => candidate !== waiter);
        resolve('pending');
      }, waitMs);
      timer?.unref?.();
    });
  }

  return {
    /**
     * Raises (or joins) the card of a chat and waits briefly for the answer.
     * @param {{ chatId: string, workspaceKey: string, toolName?: string, workspaceLabel?: string }} input
     * @returns {Promise<'once'|'allow'|'deny'|'timeout'|'pending'|'limit'>}
     */
    request(input) {
      const chatId = text(input?.chatId, 128);
      const workspaceKey = typeof input?.workspaceKey === 'string' ? input.workspaceKey : '';
      if (!chatId || !workspaceKey || typeof options.persistPolicy !== 'function') return Promise.resolve('deny');
      if (onceGrants.has(chatId)) return Promise.resolve('once');
      const existing = [...pending.values()].find((entry) => entry.chatId === chatId && entry.workspaceKey === workspaceKey);
      if (existing) return waitFor(existing);
      if ([...pending.values()].filter((entry) => entry.chatId === chatId).length >= MAX_PENDING_PER_CHAT) {
        return Promise.resolve('limit');
      }
      const createdAt = now();
      const entry = {
        id: nextId(), chatId, workspaceKey,
        toolName: text(input?.toolName, 64), workspaceLabel: text(input?.workspaceLabel, 200),
        createdAt, expiresAt: createdAt + timeoutMs, waiters: [], timer: null,
      };
      entry.timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return waitFor(entry);
    },

    /**
     * Human answer from the owner-authenticated REST route.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [scope]
     * @returns {{ ok: boolean, status?: number, error?: string, decision?: string }}
     */
    resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!CHROME_EXT_POLICY_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      if (decision === 'allow') {
        try {
          options.persistPolicy?.(entry.workspaceKey);
        } catch {
          // Keep the card open so the user can retry.
          return { ok: false, status: 500, error: 'persist-failed' };
        }
      } else if (decision === 'once') {
        onceGrants.add(entry.chatId);
      }
      settle(entry, decision);
      return { ok: true, decision };
    },

    /** @param {string} chatId */
    hasOnceGrant(chatId) {
      return onceGrants.has(text(chatId, 128));
    },

    list(chatId = '') {
      return [...pending.values()].filter((entry) => entry.chatId === chatId).map(describe);
    },

    get(id) {
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
    },

    /**
     * Settles the cards whose workspace matches when the human flips the switch in Settings.
     * @param {(workspaceKey: string) => boolean} matches
     * @param {'allow' | 'deny'} [outcome]
     */
    settleByWorkspace(matches, outcome = 'allow') {
      let count = 0;
      for (const entry of [...pending.values()]) {
        let hit = false;
        try { hit = matches(entry.workspaceKey) === true; } catch { hit = false; }
        if (hit) { settle(entry, outcome); count += 1; }
      }
      return count;
    },

    clearChat(chatId) {
      const target = text(chatId, 128);
      onceGrants.delete(target);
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
export function getChromeExtPolicyConsent() {
  if (!shared) {
    shared = createChromeExtPolicyConsent({
      persistPolicy: (workspaceKey) => { enableCretliChromeExtension(resolveDataPath(), workspaceKey, loadSettings()); },
    });
    getConsentWidgetBridge().attach(CHROME_EXT_POLICY_CONSENT_KIND, shared);
  }
  return shared;
}

/** Test hook. */
export function setChromeExtPolicyConsent(registry) { shared = registry || null; }
