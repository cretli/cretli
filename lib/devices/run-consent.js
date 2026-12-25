import crypto from 'node:crypto';

export const RUN_CONSENT_TIMEOUT_MS = 120_000;
export const UNSANDBOXED_SENTENCE = 'This script runs unsandboxed on the Cretli host with the host user permissions.';

const defaultText = (input) => input.scriptPath + '\nSHA-256: ' + input.hash + '\nDevice: ' + input.deviceName + '\n' + UNSANDBOXED_SENTENCE;
const defaultDescribe = ({ id, deviceId, deviceName, scriptPath, hash, text, expiresAt, chatId }) => ({ id, deviceId, deviceName, scriptPath, hash, text, expiresAt, chatId });

/**
 * Process-only grants. By default a grant binds the device and the exact entry-file bytes
 * (`[deviceId, hash]`, used by `device_run`); other consumers (the Android test runner) pass
 * their own `keyParts`, `describe` and `text` so the key is not tied to a device.
 * @param {{ singleUse?: boolean, keyParts?: (input: Record<string, any>) => unknown[], describe?: (entry: Record<string, any>) => Record<string, any>, text?: (input: Record<string, any>) => string, timeoutMs?: number, setTimeoutFn?: Function, clearTimeoutFn?: Function, onChange?: Function }} [options]
 */
export function createRunConsentRegistry(options = {}) {
  const grants = new Set(), pending = new Map();
  const schedule = options.setTimeoutFn || setTimeout;
  const cancel = options.clearTimeoutFn || clearTimeout;
  const timeoutMs = options.timeoutMs ?? RUN_CONSENT_TIMEOUT_MS;
  const keyParts = options.keyParts || ((input) => [input.deviceId, input.hash]);
  const keyOf = (input) => JSON.stringify(keyParts(input));
  const describe = options.describe || defaultDescribe;
  const textOf = options.text || defaultText;
  const notify = (chatId) => { try { options.onChange?.({ chatId }); } catch { /* Live updates are best effort. */ } };
  /** @type {Set<(event: Record<string, any>) => void>} lifecycle observers (the chat consent widget) */
  const observers = new Set();
  const emit = (event) => {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a run. */ }
    }
  };
  function settle(entry, outcome) {
    if (!pending.delete(entry.id)) return;
    cancel(entry.timer);
    if (!options.singleUse && outcome === 'once') grants.add(entry.key);
    entry.finish(outcome);
    notify(entry.chatId);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: describe(entry) });
  }
  return {
    request(input, restore = null) {
      // Only a single-use prompt may be rebound to its existing card. Never restore grants.
      if (restore && (!options.singleUse || pending.has(restore.id) ||
          !Number.isFinite(restore.expiresAt) || restore.expiresAt <= Date.now())) return null;
      const key = keyOf(input);
      if (!options.singleUse && grants.has(key)) return { approved: true, outcome: Promise.resolve('once') };
      const existing = !options.singleUse && [...pending.values()].find((e) => e.key === key && e.chatId === (input.chatId || ''));
      if (existing) return existing;
      let finish;
      const outcome = new Promise((resolve) => { finish = resolve; });
      const ms = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : timeoutMs;
      const entry = {
        ...input, chatId: input.chatId || '', key, id: restore?.id ?? crypto.randomUUID(), outcome, finish,
        text: textOf(input),
        expiresAt: restore?.expiresAt ?? Date.now() + ms,
      };
      entry.timer = schedule(() => settle(entry, 'timeout'), restore ? entry.expiresAt - Date.now() : ms);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      notify(entry.chatId);
      if (!restore) emit({ type: 'create', id: entry.id, chatId: entry.chatId, entry: describe(entry) });
      return entry;
    },
    expire(id) {
      const entry = pending.get(id);
      if (entry) settle(entry, 'timeout');
    },
    resolve(id, decision, { chatId = '' } = {}) {
      const entry = pending.get(id);
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!['once', 'deny'].includes(decision)) return { ok: false, status: 400, error: 'invalid-decision' };
      settle(entry, decision);
      return { ok: true };
    },
    /** True when a process grant exists for the key of `input`. */
    has(input) { return grants.has(keyOf(input)); },
    /**
     * Records a grant without a prompt. Only a human route that already showed the same content
     * (owner session + CSRF) may call this; agents never reach it.
     */
    grant(input) { grants.add(keyOf(input)); },
    list(chatId = '') {
      return [...pending.values()].filter((e) => e.chatId === chatId).map(describe);
    },
    /** One pending prompt by id, or null once it is settled. */
    get(id) {
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
    },
    /** Lifecycle observer: `{ type: 'create' | 'settle', id, chatId, outcome?, entry }`; returns unsubscribe. */
    observe(observer) {
      if (typeof observer !== 'function') return () => {};
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
  };
}
