/**
 * Short-lived memory of sanitized views, the base of "what changed since".
 *
 * One view per chat, workspace, target and context (package or kind of read).
 * A base is handed out only to the holder of its token, for the same generation,
 * window and access stamp (lease, Live epoch, domain policy); anything else
 * drops it and the caller must return a full read. In memory only.
 */

import crypto from 'node:crypto';
import { viewEntries } from './view-diff.js';

export const DEFAULT_VIEW_TTL_MS = 2 * 60 * 1000;
export const DEFAULT_MAX_VIEWS = 64;
export const MAX_VIEW_ELEMENTS = 1000;
export const MAX_VIEW_CHARS = 100_000;

/**
 * @typedef {{ chatId: string, workspace: string, platform: string, targetId: string, context: string,
 *   generation: number, windowId: string, stamp: string }} GuiViewScope
 */

const slotOf = ({ chatId, workspace, platform, targetId, context }) => JSON.stringify([chatId, workspace, platform, targetId, context]);

/**
 * @param {{ now?: () => number, ttlMs?: number, maxViews?: number, maxElements?: number, maxChars?: number }} [options]
 */
export function createGuiViewCache({ now = Date.now, ttlMs = DEFAULT_VIEW_TTL_MS, maxViews = DEFAULT_MAX_VIEWS, maxElements = MAX_VIEW_ELEMENTS, maxChars = MAX_VIEW_CHARS } = {}) {
  const views = new Map();
  const prune = () => {
    for (const [slot, view] of views) if (now() >= view.expiresAt) views.delete(slot);
  };

  return {
    /**
     * Replaces the base of this slot and returns its token, or '' when the view
     * is too large to be kept.
     * @param {GuiViewScope} scope @param {{ elements: Parameters<typeof viewEntries>[0], partial: boolean }} view
     */
    put(scope, { elements, partial }) {
      prune();
      const slot = slotOf(scope);
      views.delete(slot);
      if (elements.length > maxElements) return '';
      // Whitelisted copy: nothing else of the caller's objects is retained.
      const entries = viewEntries(elements);
      if (entries.reduce((sum, entry) => sum + entry.label.length + entry.name.length, 0) > maxChars) return '';
      const token = `base_${crypto.randomBytes(12).toString('base64url')}`;
      views.set(slot, {
        token, entries, partial: partial === true, generation: scope.generation, windowId: scope.windowId, stamp: scope.stamp,
        chatId: scope.chatId, workspace: scope.workspace, targetId: scope.targetId, expiresAt: now() + ttlMs,
      });
      while (views.size > maxViews) views.delete(views.keys().next().value);
      return token;
    },

    /**
     * @param {string} token @param {GuiViewScope} scope
     * @returns {{ ok: true, entries: ReturnType<typeof viewEntries>, partial: boolean } | { ok: false, reason: string }}
     */
    get(token, scope) {
      const slot = slotOf(scope);
      const view = views.get(slot);
      if (!view || view.token !== token) return { ok: false, reason: 'no-base' };
      const reason = now() >= view.expiresAt ? 'expired'
        : view.generation !== scope.generation ? 'generation-changed'
          : view.stamp !== scope.stamp ? 'access-changed'
            : view.windowId !== scope.windowId ? 'window-changed' : '';
      if (reason) {
        views.delete(slot);
        return { ok: false, reason };
      }
      return { ok: true, entries: view.entries, partial: view.partial };
    },

    /**
     * Drops bases after lost access or navigation. Only the given fields narrow the match.
     * @param {{ chatId?: string, workspace?: string, targetId?: string }} filter
     */
    invalidate({ chatId, workspace, targetId }) {
      for (const [slot, view] of views) {
        if ((chatId === undefined || view.chatId === chatId) && (workspace === undefined || view.workspace === workspace)
          && (targetId === undefined || view.targetId === targetId)) views.delete(slot);
      }
    },

    size: () => { prune(); return views.size; },
  };
}
