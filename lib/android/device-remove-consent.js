/**
 * Human consent registry for an agent removing a registered Android fleet entry
 * (`android_fleet_del` MCP tool). Destructive, so it is deliberately separate from the
 * access registry (`device-access-consent.js`): its only answers are `approve` and `deny`,
 * and approving never opens a human-release window (no `openRelease` here).
 *
 * A card (`android_device_remove`) appears in the chat stream while the tool waits briefly
 * (`waitMs`); the card stays live for `timeoutMs` (10 min). Only the owner-authenticated REST
 * route may resolve it. On `approve` the registry calls `fleet.remove(deviceId, { workspace })`
 * with the workspace recorded from the MCP session at card creation (never from the request);
 * the lease checks therefore run at approval time, and a lease taken while the card was
 * pending yields `device-busy` with the entry kept.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { getAndroidFleet } from './fleet.js';

export const DEVICE_REMOVE_CONSENT_KIND = 'android_device_remove';
export const DEVICE_REMOVE_CONSENT_DECISIONS = Object.freeze(['approve', 'deny']);
export const DEVICE_REMOVE_CONSENT_TIMEOUT_MS = 600_000;
export const DEVICE_REMOVE_CONSENT_WAIT_MS = Math.min(
  25_000,
  Math.max(1, Number(process.env.CRETLI_ANDROID_REMOVE_CONSENT_WAIT_MS) || 20_000),
);
export const MAX_PENDING_PER_CHAT = 5;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * Outcome handed to the waiting tool call.
 * @typedef {{ outcome: 'removed' | 'denied' | 'timeout' | 'pending' | 'limit' | 'failed', code?: string }} RemoveConsentResult
 */

/**
 * @param {{
 *   fleet?: ReturnType<typeof getAndroidFleet>,
 *   timeoutMs?: number,
 *   waitMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   now?: () => number,
 *   onChange?: (event: { chatId: string }) => void,
 *   idFactory?: () => string,
 * }} [options]
 */
export function createAndroidDeviceRemoveConsent(options = {}) {
  const fleetSvc = () => options.fleet || getAndroidFleet();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEVICE_REMOVE_CONSENT_TIMEOUT_MS;
  const waitMs = Number(options.waitMs) > 0 ? Number(options.waitMs) : DEVICE_REMOVE_CONSENT_WAIT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `ar-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Map<string, RemoveConsentResult>} a refusal nobody was waiting for, so the agent does not re-prompt at once */
  const missed = new Map();
  const keyOf = (chatId, deviceId) => `${chatId}:${deviceId}`;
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
  const describe = ({ id, chatId, deviceId, deviceName, address, serial, state, workspace, toolName, createdAt, expiresAt }) => ({
    id, chatId, deviceId, deviceName, address, serial, state, workspace, toolName, createdAt, expiresAt,
  });

  /**
   * @param {any} entry
   * @param {RemoveConsentResult} result
   * @param {string} widgetOutcome decision recorded on the chat card
   */
  function settle(entry, result, widgetOutcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    if (result.outcome !== 'removed') {
      if (!entry.waiters.length && !entry.cleared) missed.set(keyOf(entry.chatId, entry.deviceId), result);
    } else {
      missed.delete(keyOf(entry.chatId, entry.deviceId));
    }
    // Copy: each waiter removes itself from `entry.waiters` while it is resolved.
    for (const waiter of [...entry.waiters]) waiter(result);
    entry.waiters.length = 0;
    notify(entry.chatId);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome: widgetOutcome, entry: describe(entry) });
  }

  function waitFor(entry) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeoutFn(timer);
        const index = entry.waiters.indexOf(finish);
        if (index >= 0) entry.waiters.splice(index, 1);
        resolve(result);
      };
      const timer = setTimeoutFn(() => finish({ outcome: 'pending' }), waitMs);
      entry.waiters.push(finish);
    });
  }

  return {
    /**
     * Raises (or joins) a pending removal card for `(chatId, deviceId)` and waits up to
     * `waitMs` for a human answer.
     * @param {{ chatId: string, deviceId: string, deviceName?: string, address?: string, serial?: string, state?: string, workspace?: string, toolName?: string }} input
     * @returns {Promise<RemoveConsentResult>}
     */
    request(input) {
      const chatId = text(input?.chatId, 128);
      const deviceId = text(input?.deviceId, 128);
      if (!chatId || !deviceId) return Promise.resolve({ outcome: 'denied' });
      const key = keyOf(chatId, deviceId);
      const prior = missed.get(key);
      if (prior) {
        missed.delete(key);
        return Promise.resolve(prior);
      }
      const existing = [...pending.values()].find((entry) => entry.chatId === chatId && entry.deviceId === deviceId);
      if (existing) return waitFor(existing);
      const chatPending = [...pending.values()].filter((entry) => entry.chatId === chatId).length;
      if (chatPending >= MAX_PENDING_PER_CHAT) return Promise.resolve({ outcome: 'limit' });

      const createdAt = now();
      const entry = {
        id: nextId(),
        chatId,
        deviceId,
        deviceName: text(input?.deviceName, 120) || text(input?.serial, 120),
        address: text(input?.address, 160),
        serial: text(input?.serial, 120),
        state: text(input?.state, 32),
        workspace: text(input?.workspace, 512) || undefined,
        toolName: text(input?.toolName, 64),
        createdAt,
        expiresAt: createdAt + timeoutMs,
        waiters: [],
        cleared: false,
      };
      entry.timer = setTimeoutFn(() => settle(entry, { outcome: 'timeout' }, 'timeout'), timeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      notify(chatId);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return waitFor(entry);
    },

    /**
     * Human answer from the owner-authenticated REST route. The removal runs here, so an
     * agent can never trigger it; `fleet.remove` re-checks workspace and every lease now.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [opts]
     * @returns {{ ok: true, removed?: boolean } | { ok: false, status: number, error: string }}
     */
    resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!DEVICE_REMOVE_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      if (decision === 'deny') {
        settle(entry, { outcome: 'denied' }, 'deny');
        return { ok: true };
      }
      try {
        fleetSvc().remove(entry.deviceId, { workspace: entry.workspace });
      } catch (err) {
        const code = /** @type {any} */ (err)?.code || 'remove-failed';
        // The card is settled either way: the agent receives the refusal code, the entry stays.
        settle(entry, { outcome: 'failed', code }, 'failed');
        return { ok: false, status: /** @type {any} */ (err)?.status || 409, error: code };
      }
      settle(entry, { outcome: 'removed' }, 'approve');
      return { ok: true, removed: true };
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
      for (const key of [...missed.keys()]) {
        if (key.startsWith(`${target}:`)) missed.delete(key);
      }
      for (const entry of [...pending.values()]) {
        if (entry.chatId === target) {
          entry.cleared = true;
          settle(entry, { outcome: 'denied' }, 'deny');
        }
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
export function getAndroidDeviceRemoveConsent() {
  if (!shared) {
    shared = createAndroidDeviceRemoveConsent();
    getConsentWidgetBridge().attach(DEVICE_REMOVE_CONSENT_KIND, shared);
  }
  return shared;
}
/** Test hook. */
export function setAndroidDeviceRemoveConsent(registry) { shared = registry || null; }
