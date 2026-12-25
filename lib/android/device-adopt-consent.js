/**
 * Human consent registry for registering a physical Android device, already known in another
 * project, in the caller's project ("Use in this project too" in Settings → Devices). An
 * `android_*` MCP tool that hits `device-not-in-pool` with `otherWorkspace` raises the card
 * instead of only telling the agent to ask the owner.
 *
 * A card (`android_device_adopt`) appears in the chat stream while the tool waits briefly
 * (`waitMs`); the card stays live for `timeoutMs` (10 min). Only the owner-authenticated REST
 * route may resolve it, with `approve` (this project), `approve_all`
 * (every project) or `deny`. On approval the registry calls
 * `fleet.adopt(serial, { workspace, all, entryId })` with the workspace recorded from the MCP session at
 * card creation (never from the request). Adopting only widens who sees the entry and
 * never opens a human-release window: the access policy runs again afterwards.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { getAndroidFleet } from './fleet.js';

export const DEVICE_ADOPT_CONSENT_KIND = 'android_device_adopt';
export const DEVICE_ADOPT_CONSENT_DECISIONS = Object.freeze(['approve', 'approve_all', 'deny']);
export const DEVICE_ADOPT_CONSENT_TIMEOUT_MS = 600_000;
export const DEVICE_ADOPT_CONSENT_WAIT_MS = Math.min(
  25_000,
  Math.max(1, Number(process.env.CRETLI_ANDROID_ADOPT_CONSENT_WAIT_MS) || 20_000),
);
export const MAX_PENDING_PER_CHAT = 5;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * Outcome handed to the waiting tool call.
 * @typedef {{ outcome: 'adopted' | 'denied' | 'timeout' | 'pending' | 'limit' | 'failed', code?: string }} AdoptConsentResult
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
export function createAndroidDeviceAdoptConsent(options = {}) {
  const fleetSvc = () => options.fleet || getAndroidFleet();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEVICE_ADOPT_CONSENT_TIMEOUT_MS;
  const waitMs = Number(options.waitMs) > 0 ? Number(options.waitMs) : DEVICE_ADOPT_CONSENT_WAIT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `aa-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Map<string, AdoptConsentResult>} a refusal nobody was waiting for, so the agent does not re-prompt at once */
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
  const describe = ({ id, chatId, deviceId, deviceName, serial, otherWorkspace, workspace, toolName, createdAt, expiresAt }) => ({
    id, chatId, deviceId, deviceName, serial, otherWorkspace, workspace, toolName, createdAt, expiresAt,
  });

  /**
   * @param {any} entry
   * @param {AdoptConsentResult} result
   * @param {string} widgetOutcome decision recorded on the chat card
   */
  function settle(entry, result, widgetOutcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    if (result.outcome !== 'adopted') {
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
     * Raises (or joins) a pending adoption card for `(chatId, deviceId)` and waits up to
     * `waitMs` for a human answer.
     * @param {{ chatId: string, deviceId: string, deviceName?: string, serial?: string, otherWorkspace?: string, workspace?: string, toolName?: string }} input
     * @returns {Promise<AdoptConsentResult>}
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
        serial: text(input?.serial, 120),
        otherWorkspace: text(input?.otherWorkspace, 512) || undefined,
        // Never shortened: a cut path could name a parent project instead of this one.
        workspace: String(input?.workspace || '') || undefined,
        // The answer counts for this registry entry only, whatever the address points at by then.
        entryId: fleetSvc().hiddenEntryId(text(input?.serial, 120), String(input?.workspace || '') || undefined),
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
     * Human answer from the owner-authenticated REST route. The adoption runs here, so an
     * agent can never trigger it; `fleet.adopt` re-resolves the serial for the card workspace.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [opts]
     * @returns {Promise<{ ok: true, adopted?: boolean } | { ok: false, status: number, error: string }>}
     */
    async resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!DEVICE_ADOPT_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      if (decision === 'deny') {
        settle(entry, { outcome: 'denied' }, 'deny');
        return { ok: true };
      }
      // The adoption is async: a second click must not run it twice.
      if (entry.resolving) return { ok: false, status: 409, error: 'consent-resolving' };
      entry.resolving = true;
      try {
        await fleetSvc().adopt(entry.serial, { workspace: entry.workspace, all: decision === 'approve_all', entryId: entry.entryId });
      } catch (err) {
        const code = /** @type {any} */ (err)?.code || 'registration-failed';
        // The card is settled either way: the agent receives the refusal code.
        settle(entry, { outcome: 'failed', code }, 'failed');
        return { ok: false, status: /** @type {any} */ (err)?.status || 409, error: code };
      }
      settle(entry, { outcome: 'adopted' }, decision);
      return { ok: true, adopted: true };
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
export function getAndroidDeviceAdoptConsent() {
  if (!shared) {
    shared = createAndroidDeviceAdoptConsent();
    getConsentWidgetBridge().attach(DEVICE_ADOPT_CONSENT_KIND, shared);
  }
  return shared;
}
/** Test hook. */
export function setAndroidDeviceAdoptConsent(registry) { shared = registry || null; }
