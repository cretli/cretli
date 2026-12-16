import { notifyDecisionGateChange } from '../decisions/gate-changes.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
/**
 * Navigation consent for the built-in Browser.
 *
 * A missing public origin can create a chat prompt with these answers. The tool
 * waits briefly, while the prompt remains available for a longer period:
 * - `once`: this origin only, for the Browser session's chat; dropped when that
 *   session closes (or the process restarts) — it is never persisted;
 * - `allow`: the origin is added to the workspace allowlist permanently;
 * - `shared`: approve the HTTPS host for both browsers in extension-enabled projects;
 * - `deny`: the agent gets a clear refusal. Silence expires the prompt without
 *   granting access.
 *
 * Consent only widens the *origin allowlist* question. Every request still goes
 * through the full URL policy afterwards (scheme, ports, DNS pinning,
 * private-network and rebinding blocks), and loopback/private hosts never get a
 * prompt at all because allowlisting them would open the local network.
 *
 * Cretli's own UI is the one exception: a `self-origin` denial (the human-only
 * `allowSelfOrigin` debug opt-in is off) may also prompt, with `scope: 'self'`.
 * The human's click is the opt-in: `once` grants the self origins to the
 * Browser session's chat only (never persisted), `allow` turns
 * `allowSelfOrigin` on for the workspace (the same switch as Settings). The
 * prompt is only raised for an origin the server itself listed as "self", so an
 * agent cannot use it to reach any other loopback/private address.
 */

import { sharedSiteHost } from './shared-sites.js';
import { isLocalHostname, isLoopbackHostname, isPrivateHostname, normalizeOrigin } from './url-policy.js';

export const NAVIGATION_CONSENT_TIMEOUT_MS = 600_000;
export const NAVIGATION_CONSENT_WAIT_MS = Math.min(25_000, Math.max(1, Number(process.env.CRETLI_BROWSER_CONSENT_WAIT_MS) || 20_000));
export const NAVIGATION_CONSENT_DECISIONS = Object.freeze(['once', 'allow', 'shared', 'deny']);
/** Policy code of the only denial a consent prompt may override. */
export const NAVIGATION_CONSENT_POLICY_CODE = 'origin-not-allowed';
/** Policy code of the self-origin denial, overridable only through a `scope: 'self'` prompt. */
export const SELF_ORIGIN_CONSENT_POLICY_CODE = 'self-origin';
/** Settings path a user follows to grant the persisted self-origin opt-in. */
export const SELF_ORIGIN_SETTING_PATH = "Settings → App → Browser → \"Allow Browser to open Cretli's own origin (debug)\"";
/** Prompt scopes: a public origin (allowlist) or Cretli's own UI (allowSelfOrigin). */
export const NAVIGATION_CONSENT_SCOPES = Object.freeze(['origin', 'self']);

const MAX_PENDING_PER_CHAT = 5;

/**
 * Only public-looking http(s) origins are eligible for a prompt.
 * @param {string} origin
 * @returns {boolean}
 */
export function isConsentEligibleOrigin(origin) {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return false;
  let hostname = '';
  try {
    hostname = new URL(normalized).hostname;
  } catch {
    return false;
  }
  return !(isLoopbackHostname(hostname) || isPrivateHostname(hostname) || isLocalHostname(hostname));
}

/**
 * @param {{
 *   timeoutMs?: number,
 *   waitMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 *   canShare?: (workspaceKey: string) => boolean,
 *   persistOrigin?: (workspaceKey: string, origin: string) => void,
 *   persistSelfOrigin?: (workspaceKey: string) => void,
 *   onChange?: (event: { chatId: string }) => void,
 *   onCreate?: (event: { chatId: string, id: string, origin: string }) => void,
 *   idFactory?: () => string,
 * }} [options]
 */
export function createNavigationConsentRegistry(options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : NAVIGATION_CONSENT_TIMEOUT_MS;
  const waitMs = Number(options.waitMs) > 0 ? Number(options.waitMs) : NAVIGATION_CONSENT_WAIT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `nc-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Map<string, Set<string>>} chatId -> once-granted origins */
  const onceGrants = new Map();
  /** @type {Set<string>} chat ids whose Browser session may open Cretli's own UI (once grant) */
  const selfOnceGrants = new Set();
  /** @type {Set<(event: Record<string, any>) => void>} lifecycle observers (the chat consent widget) */
  const observers = new Set();

  /** @param {Record<string, any>} event */
  function emit(event) {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a navigation. */ }
    }
  }

  /** @param {any} entry @returns {any} public prompt fields (no workspace key or grant internals) */
  const shareHost = (entry) => entry.scope === 'origin' && sharedSiteHost(entry.origin)
    && options.canShare?.(entry.workspaceKey) ? sharedSiteHost(entry.origin) : '';
  const describe = (entry) => {
    const { id, chatId, origin, scope, createdAt, expiresAt } = entry;
    return { id, chatId, origin, scope, createdAt, expiresAt, ...(shareHost(entry) ? { canShare: true } : {}) };
  };

  function notify(chatId) {
    void getChatByIdAsync(chatId).then((chat) => notifyDecisionGateChange(chat?.workspaceFolder), () => { /* Cards must not block navigation. */ });
    try {
      options.onChange?.({ chatId });
    } catch {
      // A broken live push must never fail a navigation.
    }
  }

  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    if (outcome === 'deny' || outcome === 'timeout') {
      for (const cleanup of entry.cleanups) Promise.resolve().then(cleanup).catch(() => {});
    }
    for (const resolve of entry.waiters) resolve(outcome);
    notify(entry.chatId);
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
     * Parks until the user answers. Concurrent requests for the same chat and
     * origin share one prompt.
     * `scope: 'self'` asks for Cretli's own UI; the caller must only pass it for
     * an origin the server listed as self (a `self-origin` policy denial).
     * @param {{ chatId: string, grantChatId?: string, workspaceKey: string, origin: string, scope?: 'origin' | 'self', onDenied?: () => void | Promise<void> }} input
     * @returns {Promise<'once'|'allow'|'deny'|'timeout'|'pending'|'limit'>}
     */
    request(input) {
      const chatId = String(input?.chatId || '').trim();
      const workspaceKey = String(input?.workspaceKey || '').trim();
      const origin = normalizeOrigin(input?.origin);
      const scope = input?.scope === 'self' ? 'self' : 'origin';
      // A fork child shares its parent's Browser session: the prompt shows in
      // the calling chat, the grant belongs to the session's chat.
      const grantChatId = String(input?.grantChatId || '').trim() || chatId;
      if (!chatId || !workspaceKey || !origin) return Promise.resolve('deny');
      if (scope === 'origin' && !isConsentEligibleOrigin(origin)) return Promise.resolve('deny');
      if (scope === 'self' && typeof options.persistSelfOrigin !== 'function') return Promise.resolve('deny');
      if (scope === 'self' ? this.hasSelfGrant(grantChatId) : this.hasOnceGrant(grantChatId, origin)) {
        return Promise.resolve('once');
      }
      for (const entry of pending.values()) {
        if (entry.chatId === chatId && entry.scope === scope && (scope === 'self' || entry.origin === origin)) {
          if (input.onDenied) entry.cleanups.add(input.onDenied);
          return waitFor(entry);
        }
      }
      const inChat = [...pending.values()].filter((entry) => entry.chatId === chatId).length;
      if (inChat >= MAX_PENDING_PER_CHAT) return Promise.resolve('limit');
      {
        const entry = {
          id: nextId(),
          chatId,
          grantChatId,
          workspaceKey,
          origin,
          scope,
          createdAt: now(),
          expiresAt: now() + timeoutMs,
          waiters: [],
          cleanups: new Set(input.onDenied ? [input.onDenied] : []),
          timer: null,
        };
        entry.timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
        entry.timer?.unref?.();
        pending.set(entry.id, entry);
        notify(chatId);
        try { options.onCreate?.({ chatId, id: entry.id, origin, scope }); } catch {}
        emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
        return waitFor(entry);
      }
    },

    /**
     * @param {string} id
     * @param {string} decision once | allow | shared | deny
     * @param {{ chatId?: string, approveShared?: (host: string) => void }} [scope] when given, the prompt must belong to that chat
     * @returns {{ ok: boolean, code?: string, origin?: string }}
     */
    resolve(id, decision, scope = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, code: 'not-found' };
      if (scope.chatId && scope.chatId !== entry.chatId) return { ok: false, code: 'forbidden-chat' };
      if (decision === 'shared') {
        const host = shareHost(entry);
        if (!host || !scope.approveShared) return { ok: false, code: 'invalid-decision' };
        try { scope.approveShared(host); }
        catch { return { ok: false, code: 'persist-failed' }; }
        settle(entry, 'allow');
        return { ok: true, origin: entry.origin };
      }
      if (!NAVIGATION_CONSENT_DECISIONS.includes(decision)) return { ok: false, code: 'invalid-decision' };
      if (decision === 'allow') {
        try {
          if (entry.scope === 'self') options.persistSelfOrigin?.(entry.workspaceKey);
          else options.persistOrigin?.(entry.workspaceKey, entry.origin);
        } catch {
          // Persisting failed: keep the prompt open so the user can retry.
          return { ok: false, code: 'persist-failed' };
        }
      } else if (decision === 'once' && entry.scope === 'self') {
        selfOnceGrants.add(entry.grantChatId);
      } else if (decision === 'once') {
        if (!onceGrants.has(entry.grantChatId)) onceGrants.set(entry.grantChatId, new Set());
        onceGrants.get(entry.grantChatId)?.add(entry.origin);
      }
      settle(entry, decision);
      return { ok: true, origin: entry.origin };
    },

    /** Close matching cards even when another chat or Settings approved the host. */
    settleShared(host) {
      if (!host) return;
      for (const entry of pending.values()) {
        if (entry.origin === `https://${host}` && shareHost(entry) === host) settle(entry, 'allow');
      }
    },

    /** @param {string} chatId */
    list(chatId) {
      const id = String(chatId || '').trim();
      return [...pending.values()]
        .filter((entry) => entry.chatId === id)
        .map(describe);
    },

    /** One pending prompt by id, or null once it is settled. */
    get(id) {
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
    },

    /**
     * Lifecycle observer: `{ type: 'create' | 'settle', id, chatId, outcome?, entry }`.
     * @param {(event: Record<string, any>) => void} observer
     * @returns {() => void} unsubscribe
     */
    observe(observer) {
      if (typeof observer !== 'function') return () => {};
      observers.add(observer);
      return () => { observers.delete(observer); };
    },

    /** Chat ids that have at least one pending prompt. */
    pendingChatIds() {
      return new Set([...pending.values()].map((entry) => entry.chatId));
    },

    /** @param {string} chatId @param {string} origin */
    hasOnceGrant(chatId, origin) {
      return onceGrants.get(String(chatId || ''))?.has(normalizeOrigin(origin)) === true;
    },

    /** True when the user allowed this chat's Browser session to open Cretli's own UI. @param {string} chatId */
    hasSelfGrant(chatId) {
      return selfOnceGrants.has(String(chatId || ''));
    },

    /** @param {string} chatId @returns {string[]} */
    onceOrigins(chatId) {
      return [...(onceGrants.get(String(chatId || '')) || [])];
    },

    /** Drops once-grants and denies prompts of a chat (its Browser session closed). */
    clearChat(chatId) {
      const id = String(chatId || '').trim();
      onceGrants.delete(id);
      selfOnceGrants.delete(id);
      for (const entry of [...pending.values()]) {
        if (entry.chatId === id || entry.grantChatId === id) settle(entry, 'deny');
      }
    },
  };
}
