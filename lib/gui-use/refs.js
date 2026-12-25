/**
 * Server-side mapping of opaque GUI refs.
 *
 * A ref is random and carries no information. It is bound to the chat,
 * workspace, target and generation, context (package or document), window and
 * view it was read in. Resolving also requires the freshly re-read elements:
 * the ref never falls back to old coordinates and refuses when the element can
 * no longer be identified uniquely.
 *
 * A ref adds validation only; access policy, leases and consent stay with the
 * adapter. The mapping lives in memory, so a restart drops every ref.
 */

import crypto from 'node:crypto';
import { guiError } from './errors.js';
import { GUI_ACTIONS, validateSnapshot } from './contract.js';

export const GUI_REF_PREFIX = 'gui_';
export const DEFAULT_REF_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_REFS = 5000;

const SCOPE_STRINGS = ['chatId', 'workspace', 'context'];

/**
 * @typedef {{ chatId: string, workspace: string, context: string,
 *   target: { platform: string, id: string, generation: number },
 *   windowId: string, viewId: string }} GuiScope
 * @typedef {{ key?: string, role: string, label: string,
 *   state: Record<string, boolean>, actions: string[] }} GuiCandidate
 */

function assertScope(scope) {
  const ok = scope && SCOPE_STRINGS.every((key) => typeof scope[key] === 'string' && scope[key])
    && scope.target && typeof scope.target.platform === 'string' && typeof scope.target.id === 'string'
    && Number.isSafeInteger(scope.target.generation)
    && typeof scope.windowId === 'string' && scope.windowId
    && typeof scope.viewId === 'string' && scope.viewId;
  if (!ok) throw guiError('invalid-contract', { detail: 'scope is incomplete' });
}

const sameOwner = (a, b) => a.chatId === b.chatId && a.workspace === b.workspace;
const sameTarget = (a, b) => a.target.platform === b.target.platform && a.target.id === b.target.id;

/**
 * Selects the single element matching `query`. Duplicate labels are refused
 * instead of picking the first one.
 * @template {{ role: string, label: string }} T
 * @param {T[]} elements @param {{ role?: string, label: string }} query
 * @returns {T}
 */
export function selectUniqueElement(elements, { role, label }) {
  const found = elements.filter((element) => element.label === label && (role === undefined || element.role === role));
  if (!found.length) throw guiError('element-not-found');
  if (found.length > 1) throw guiError('ambiguous-element');
  return found[0];
}

/**
 * @param {{ now?: () => number, ttlMs?: number, maxRefs?: number }} [options]
 */
export function createGuiRefRegistry({ now = Date.now, ttlMs = DEFAULT_REF_TTL_MS, maxRefs = DEFAULT_MAX_REFS } = {}) {
  /** @type {Map<string, { scope: GuiScope, key?: string, role: string, label: string, stale: boolean, expiresAt: number }>} */
  const refs = new Map();

  function markStale(match) {
    for (const record of refs.values()) if (match(record.scope)) record.stale = true;
  }

  return {
    /**
     * Replaces the element ids of an adapter snapshot with opaque refs and
     * invalidates older refs of the same chat, target and window.
     * `keys` maps the adapter's element id to a native identity that stays the
     * same across re-reads (when the platform has one).
     * @param {GuiScope} scope @param {any} snapshot @param {Map<string, string>} [keys]
     */
    publish(scope, snapshot, keys = new Map()) {
      assertScope(scope);
      validateSnapshot(snapshot);
      if (snapshot.target.id !== scope.target.id || snapshot.target.platform !== scope.target.platform
        || snapshot.target.generation !== scope.target.generation
        || snapshot.window.id !== scope.windowId || snapshot.view.id !== scope.viewId) {
        throw guiError('invalid-contract', { detail: 'snapshot does not match scope' });
      }
      markStale((old) => sameOwner(old, scope) && sameTarget(old, scope) && old.windowId === scope.windowId);
      const issued = new Map(snapshot.elements.map((element) => [element.id, `${GUI_REF_PREFIX}${crypto.randomBytes(18).toString('base64url')}`]));
      const stored = structuredClone(scope);
      for (const element of snapshot.elements) {
        refs.set(/** @type {string} */ (issued.get(element.id)), {
          scope: stored, key: keys.get(element.id), role: element.role, label: element.label, stale: false, expiresAt: now() + ttlMs,
        });
      }
      while (refs.size > maxRefs) refs.delete(refs.keys().next().value);
      return {
        ...snapshot,
        elements: snapshot.elements.map(({ id, parentId, ...element }) => ({
          ...element,
          id: issued.get(id),
          // An ancestor cut off by a partial view has no ref, so the link is dropped.
          ...(issued.has(parentId) ? { parentId: issued.get(parentId) } : {}),
        })),
      };
    },

    /**
     * Validates a ref against the current scope and freshly read elements and
     * returns the matching current element. Throws without side effects.
     * @template {GuiCandidate} T
     * @param {string} ref
     * @param {{ scope: GuiScope, action: string, elements: T[] }} current
     * @returns {T}
     */
    resolve(ref, { scope, action, elements }) {
      assertScope(scope);
      if (!GUI_ACTIONS.includes(action) || !Array.isArray(elements)) throw guiError('invalid-contract', { detail: 'action and elements are required' });
      const record = refs.get(ref);
      if (!record) throw guiError('unknown-ref');
      const bound = record.scope;
      if (!sameOwner(bound, scope) || !sameTarget(bound, scope)) throw guiError('foreign-scope');
      if (bound.target.generation !== scope.target.generation) throw guiError('stale-generation');
      if (record.stale || now() >= record.expiresAt || bound.context !== scope.context
        || bound.windowId !== scope.windowId || bound.viewId !== scope.viewId) throw guiError('stale-view');
      // With a native key only that key matches; a relabelled element is a different one.
      const matches = elements.filter((element) => element.role === record.role && element.label === record.label
        && (record.key === undefined || element.key === record.key));
      if (!matches.length) throw guiError('element-not-found');
      if (matches.length > 1) throw guiError('ambiguous-element');
      const element = matches[0];
      if (element.state.enabled === false) throw guiError('element-disabled');
      if (!element.actions.includes(action)) throw guiError('action-unavailable');
      return element;
    },

    /**
     * Marks refs stale after navigation, rotation, lost access, a takeover or a
     * restarted target. Only the given fields narrow the match.
     * @param {{ chatId?: string, workspace?: string, targetId?: string, windowId?: string }} filter
     */
    invalidate({ chatId, workspace, targetId, windowId }) {
      markStale((scope) => (chatId === undefined || scope.chatId === chatId)
        && (workspace === undefined || scope.workspace === workspace)
        && (targetId === undefined || scope.target.id === targetId)
        && (windowId === undefined || scope.windowId === windowId));
    },

    size: () => refs.size,
  };
}
