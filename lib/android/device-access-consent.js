/**
 * Human consent registry for Android physical device access when an agent tool
 * hits `device-not-released` or `device-in-human-use` (`busy` foreground app).
 *
 * A card (`android_device_access`) appears in the chat stream while the tool
 * waits briefly (`waitMs`, default 20 s); the card stays live for `timeoutMs`
 * (10 min). Only the human-authenticated REST route may resolve a card:
 * - `once`: opens a 15-minute in-memory human-release window on the device;
 * - `session`: opens a 60-minute in-memory human-release window on the device;
 * - `hours8` and `hours24` grant longer in-memory windows;
 * - `permanent` persists the release until the owner revokes it;
 * - `deny`: keeps the device blocked and records a one-shot refusal if no call
 *   is currently waiting so the agent does not immediately re-prompt.
 *
 * Never bypasses `device-not-in-pool`, `device-locked`, or `unknown` use state:
 * the caller re-runs the shared access policy after approval.
 */

import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { getAndroidFleet } from './fleet.js';

import { DEVICE_ACCESS_CONSENT_DECISIONS, DEVICE_ACCESS_RELEASE_MINUTES, grantsDeviceAccess } from './device-access-options.js';
export const DEVICE_ACCESS_CONSENT_KIND = 'android_device_access';
export { DEVICE_ACCESS_CONSENT_DECISIONS, DEVICE_ACCESS_RELEASE_MINUTES };
export const DEVICE_ACCESS_CONSENT_TIMEOUT_MS = 600_000;
export const DEVICE_ACCESS_CONSENT_WAIT_MS = Math.min(
  25_000,
  Math.max(1, Number(process.env.CRETLI_ANDROID_ACCESS_CONSENT_WAIT_MS) || 20_000),
);
export const MAX_PENDING_PER_CHAT = 5;
const MAX_REMEMBERED_REFUSALS = 256;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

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
export function createAndroidDeviceAccessConsent(options = {}) {
  const fleetSvc = () => options.fleet || getAndroidFleet();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEVICE_ACCESS_CONSENT_TIMEOUT_MS;
  const waitMs = Number(options.waitMs) > 0 ? Number(options.waitMs) : DEVICE_ACCESS_CONSENT_WAIT_MS;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const now = options.now || (() => Date.now());
  let counter = 0;
  const nextId = options.idFactory || (() => `ad-${now().toString(36)}-${(counter += 1).toString(36)}`);

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Map<string, 'deny'|'timeout'>} */
  const missed = new Map();
  const keyOf = (chatId, deviceId) => `${chatId}:${deviceId}`;
  /** Last refusal per chat and device, kept for `peek`; unlike `missed` it is never consumed. */
  const refusals = new Map();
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
  const describe = ({ id, chatId, deviceId, deviceName, serial, workspace, reason, foreground, toolName, createdAt, expiresAt }) => ({
    id, chatId, deviceId, deviceName, serial, workspace, reason, foreground, toolName, createdAt, expiresAt,
  });

  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeoutFn(entry.timer);
    const key = keyOf(entry.chatId, entry.deviceId);
    if (!grantsDeviceAccess(outcome)) {
      if (!entry.waiters.length && !entry.cleared) missed.set(key, outcome);
      if (!entry.cleared) {
        refusals.delete(key);
        if (refusals.size >= MAX_REMEMBERED_REFUSALS) refusals.delete(refusals.keys().next().value);
        refusals.set(key, { outcome, at: now() });
      }
    } else {
      missed.delete(key);
      refusals.delete(key);
    }
    // Copy: each waiter removes itself from `entry.waiters` while it is resolved.
    for (const waiter of [...entry.waiters]) waiter(outcome);
    entry.waiters.length = 0;
    notify(entry.chatId);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }

  function waitFor(entry) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome) => {
        if (done) return;
        done = true;
        clearTimeoutFn(timer);
        const index = entry.waiters.indexOf(finish);
        if (index >= 0) entry.waiters.splice(index, 1);
        resolve(outcome);
      };
      const timer = setTimeoutFn(() => finish('pending'), waitMs);
      entry.waiters.push(finish);
    });
  }

  return {
    /**
     * Raises (or joins) a pending consent prompt for `(chatId, deviceId)` and waits
     * up to `waitMs` for a human answer.
     * @param {{ chatId: string, deviceId: string, deviceName?: string, serial: string, workspace?: string, reason: string, foreground?: string, toolName?: string }} input
     * @returns {Promise<'once'|'session'|'hours8'|'hours24'|'permanent'|'deny'|'timeout'|'pending'|'limit'>}
     */
    request(input) {
      const chatId = text(input?.chatId, 128);
      const deviceId = text(input?.deviceId, 128);
      if (!chatId || !deviceId) return Promise.resolve('deny');
      const key = keyOf(chatId, deviceId);
      const priorRefusal = missed.get(key);
      if (priorRefusal) {
        missed.delete(key);
        return Promise.resolve(priorRefusal);
      }
      const existing = [...pending.values()].find((entry) => entry.chatId === chatId && entry.deviceId === deviceId);
      if (existing) return waitFor(existing);
      const chatPending = [...pending.values()].filter((entry) => entry.chatId === chatId).length;
      if (chatPending >= MAX_PENDING_PER_CHAT) return Promise.resolve('limit');

      const createdAt = now();
      const entry = {
        id: nextId(),
        chatId,
        deviceId,
        deviceName: text(input?.deviceName, 120) || text(input?.serial, 120),
        serial: text(input?.serial, 120),
        workspace: text(input?.workspace, 512) || undefined,
        reason: text(input?.reason, 64),
        foreground: text(input?.foreground, 160),
        toolName: text(input?.toolName, 64),
        createdAt,
        expiresAt: createdAt + timeoutMs,
        waiters: [],
        cleared: false,
      };
      entry.timer = setTimeoutFn(() => settle(entry, 'timeout'), timeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      notify(chatId);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return waitFor(entry);
    },

    /**
     * Human answer from the owner-authenticated REST route. Opening a release
     * window happens here, so agents can never trigger `openRelease` themselves.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [opts]
     */
    resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!DEVICE_ACCESS_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) {
        return { ok: false, status: 400, error: 'invalid-decision' };
      }
      const minutes = DEVICE_ACCESS_RELEASE_MINUTES[/** @type {keyof typeof DEVICE_ACCESS_RELEASE_MINUTES} */ (decision)];
      if (grantsDeviceAccess(decision)) {
        try {
          fleetSvc().openRelease(entry.deviceId, decision === 'permanent' ? { permanent: true } : minutes, { workspace: entry.workspace });
        } catch (err) {
          return { ok: false, status: /** @type {any} */ (err)?.status || 400, error: /** @type {any} */ (err)?.code || 'release-failed' };
        }
      }
      settle(entry, decision);
      return { ok: true, ...(minutes ? { minutes } : {}) };
    },

    /**
     * Read-only state of `(chatId, deviceId)`: a pending card or a refusal from
     * the last `timeoutMs`. Never raises a card and consumes nothing.
     * @returns {'pending'|'deny'|'timeout'|null}
     */
    peek(chatId, deviceId) {
      const chat = text(chatId, 128), device = text(deviceId, 128);
      if ([...pending.values()].some((entry) => entry.chatId === chat && entry.deviceId === device)) return 'pending';
      const refusal = refusals.get(keyOf(chat, device));
      return refusal && now() - refusal.at < timeoutMs ? refusal.outcome : null;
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
      for (const map of [missed, refusals]) {
        for (const key of [...map.keys()]) {
          if (key.startsWith(`${target}:`)) map.delete(key);
        }
      }
      for (const entry of [...pending.values()]) {
        if (entry.chatId === target) {
          entry.cleared = true;
          settle(entry, 'deny');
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
export function getAndroidDeviceAccessConsent() {
  if (!shared) {
    shared = createAndroidDeviceAccessConsent();
    getConsentWidgetBridge().attach(DEVICE_ACCESS_CONSENT_KIND, shared);
  }
  return shared;
}
/** Test hook. */
export function setAndroidDeviceAccessConsent(registry) { shared = registry || null; }
