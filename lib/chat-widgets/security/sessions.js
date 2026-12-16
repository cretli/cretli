/**
 * Sandbox sessions of rendered iframe widgets.
 *
 * A session is opened by the host page once the widget passed the trust gate (allowlist,
 * consent, limits) and carries a random token bound to exactly one `(chat, widget)` pair. Every
 * server call made on behalf of the View (`tools/call`, audit batches) must present it in the
 * `X-Cretli-Widget-Token` header, so a call can never be replayed for another widget or chat,
 * and the View itself never holds the Cretli session (it runs in an opaque origin).
 *
 * One token per widget at a time: reopening rotates it (the old token dies), closing the View or a
 * revoked consent kills it, and an idle session expires. Open sessions are what the
 * "active widgets per chat" limit counts. Tokens live in memory only; a restart invalidates them
 * and the host opens a new session.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const WIDGET_TOKEN_HEADER = 'x-cretli-widget-token';
/** An idle session (no call, no reopen) stops counting towards the per-chat limit. */
export const WIDGET_SESSION_IDLE_MS = 30 * 60_000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** @param {string} token */
const digest = (token) => createHash('sha256').update(token).digest();

/**
 * @param {{
 *   maxActivePerChat: number | (() => number),
 *   idleMs?: number,
 *   now?: () => number,
 *   isLive?: (chatId: string, widgetId: string) => boolean,
 * }} options `isLive` lets the registry drop sessions of widgets that left `live`.
 */
export function createWidgetSessionRegistry(options) {
  const idleMs = Number(options.idleMs) > 0 ? Number(options.idleMs) : WIDGET_SESSION_IDLE_MS;
  const now = options.now || (() => Date.now());
  const maxActive = () => Math.max(1, Math.floor(Number(typeof options.maxActivePerChat === 'function' ? options.maxActivePerChat() : options.maxActivePerChat) || 1));
  /** @type {Map<string, any>} widgetId -> session */
  const sessions = new Map();

  function prune() {
    const at = now();
    for (const [widgetId, session] of sessions) {
      let live = true;
      if (typeof options.isLive === 'function') {
        try { live = options.isLive(session.chatId, widgetId); } catch { live = true; }
      }
      if (!live || at - session.lastSeen > idleMs) sessions.delete(widgetId);
    }
  }

  return Object.freeze({
    /**
     * Opens (or rotates) the session of one widget.
     * @param {{ chatId: string, widgetId: string, consentKey?: { kind: string, subject: string } | null, data?: Record<string, unknown> }} input
     * @returns {{ ok: true, token: string, active: number } | { ok: false, code: 'too_many_active_widgets', limit: number, active: number }}
     */
    open({ chatId, widgetId, consentKey = null, data = {} }) {
      prune();
      const limit = maxActive();
      const others = [...sessions.entries()].filter(([id, session]) => session.chatId === chatId && id !== widgetId).length;
      if (others >= limit) return { ok: false, code: 'too_many_active_widgets', limit, active: others };
      const token = randomBytes(32).toString('base64url');
      sessions.set(widgetId, {
        chatId,
        digest: digest(token),
        consentSubject: consentKey ? `${consentKey.kind}\n${consentKey.subject}` : '',
        data,
        openedAt: now(),
        lastSeen: now(),
      });
      return { ok: true, token, active: others + 1 };
    },

    /**
     * The session of `(chatId, widgetId)` when `token` is its current token; touches it.
     * @param {unknown} token
     * @param {{ chatId: string, widgetId: string }} owner
     */
    verify(token, { chatId, widgetId }) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
      const session = sessions.get(widgetId);
      if (!session || session.chatId !== chatId) return null;
      if (now() - session.lastSeen > idleMs) {
        sessions.delete(widgetId);
        return null;
      }
      const given = digest(token);
      if (given.length !== session.digest.length || !timingSafeEqual(given, session.digest)) return null;
      session.lastSeen = now();
      return { chatId: session.chatId, widgetId, data: session.data };
    },

    /**
     * Closes the session when `token` matches (the host releasing its own View).
     * @param {unknown} token
     * @param {{ chatId: string, widgetId: string }} owner
     */
    close(token, owner) {
      if (!this.verify(token, owner)) return false;
      sessions.delete(owner.widgetId);
      return true;
    },

    /** Kills every session opened under a consent subject (the user revoked it). */
    revokeSubject(/** @type {{ kind: string, subject: string }} */ key) {
      const subject = `${key.kind}\n${key.subject}`;
      let count = 0;
      for (const [widgetId, session] of sessions) {
        if (session.consentSubject === subject) { sessions.delete(widgetId); count += 1; }
      }
      return count;
    },

    /** Kills the sessions of widgets whose data matches (e.g. a server removed from the allowlist). */
    revokeWhere(/** @type {(data: Record<string, unknown>) => boolean} */ predicate) {
      let count = 0;
      for (const [widgetId, session] of sessions) {
        let match = false;
        try { match = predicate(session.data || {}); } catch { match = false; }
        if (match) { sessions.delete(widgetId); count += 1; }
      }
      return count;
    },

    /** @param {string} chatId */
    countActive(chatId) {
      prune();
      return [...sessions.values()].filter((session) => session.chatId === chatId).length;
    },
  });
}
