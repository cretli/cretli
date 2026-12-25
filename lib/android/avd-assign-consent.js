/**
 * Human consent registry for an emulator (AVD) that has no project yet. An `android_*` MCP tool
 * that hits `avd-unassigned` raises the card instead of sending the user to Settings.
 *
 * The tool waits briefly (`waitMs`); the card (`android_avd_assign`) stays live for a day, since
 * the user may answer hours later. An answer nobody is waiting for resumes the chat (`wake`).
 * Only the owner-authenticated REST route may resolve it: `approve` binds the AVD to the
 * workspace recorded from the MCP session at card creation (never from the request), `clean`
 * certifies that it holds no data. `approveAvd` re-checks the AVD at that moment and never
 * changes an existing assignment.
 *
 * Pending cards are kept in `file`, so they survive a server restart; an answer given after one
 * finds no waiting call and resumes the chat.
 */

import fs from 'node:fs';
import { resolveDataPath } from '../runtime-paths.js';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { getConsentWidgetBridge } from '../chat-widgets/types/consent.js';
import { getAndroidEmulatorService } from './emulator.js';

export const AVD_ASSIGN_CONSENT_KIND = 'android_avd_assign';
export const AVD_ASSIGN_CONSENT_DECISIONS = Object.freeze(['approve', 'clean', 'deny']);
export const AVD_ASSIGN_CONSENT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
export const AVD_ASSIGN_CONSENT_WAIT_MS = 20_000;
export const MAX_PENDING_PER_CHAT = 5;

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/**
 * Outcome handed to the waiting tool call.
 * @typedef {{ outcome: 'assigned' | 'denied' | 'timeout' | 'pending' | 'limit' | 'failed', code?: string }} AvdConsentResult
 */

/**
 * Resumes the chat with the human answer, so the agent continues without a follow-up message.
 * @param {{ id: string, chatId: string, avd: string, toolName: string }} entry
 * @param {AvdConsentResult} result
 */
function wakeChat(entry, result) {
  const approved = result.outcome === 'assigned';
  const prompt = approved
    ? `The user approved the emulator ${entry.avd} for this project in the chat card. Retry ${entry.toolName || 'android_emu_start'} now and continue the task.`
    : result.outcome === 'failed'
      ? `The user approved the emulator ${entry.avd} in the chat card, but it could not be assigned: ${result.code}. Report it.`
      : `The user denied the emulator ${entry.avd} in the chat card. Do not retry it; say what remains undone.`;
  // Loaded on demand: the chat run service must not load with the consent registries.
  void import('../decisions/decision-chat-wake.js')
    .then(({ wakeChatWithHumanAnswer }) => wakeChatWithHumanAnswer({
      chatId: entry.chatId, requestId: `android-avd-consent:${entry.id}`, prompt, displayText: `${approved ? '✅' : '⛔'} ${entry.avd}`,
    }))
    .catch((error) => console.warn('[cretli] avd consent wake failed', error?.message || String(error)));
}

/**
 * @param {{
 *   emulator?: { approveAvd: (avd: string, opts: { mode: string, project?: string }) => Promise<any> },
 *   timeoutMs?: number,
 *   waitMs?: number,
 *   now?: () => number,
 *   file?: string | (() => string) | null,
 *   wake?: (entry: any, result: AvdConsentResult) => void,
 * }} [options]
 */
export function createAndroidAvdAssignConsent(options = {}) {
  const emulatorSvc = () => options.emulator || getAndroidEmulatorService();
  const timeoutMs = options.timeoutMs || AVD_ASSIGN_CONSENT_TIMEOUT_MS;
  const waitMs = options.waitMs || AVD_ASSIGN_CONSENT_WAIT_MS;
  const now = options.now || (() => Date.now());
  const wake = options.wake || wakeChat;
  let counter = 0;

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Set<(event: Record<string, any>) => void>} */
  const observers = new Set();

  const emit = (event) => {
    for (const observer of observers) {
      try { observer(event); } catch { /* An observer must never fail a tool call. */ }
    }
  };
  // Without a file the cards live in memory only.
  const filePath = () => (typeof options.file === 'function' ? options.file() : options.file);
  let loaded = false;

  /** Adds a pending entry and arms its expiry. */
  function track(row) {
    const entry = { ...row, waiters: new Set(), resolving: false };
    entry.timer = setTimeout(() => settle(entry, { outcome: 'timeout' }, 'timeout'), Math.max(1, entry.expiresAt - now()));
    entry.timer.unref?.();
    pending.set(entry.id, entry);
    return entry;
  }

  /** Restores cards of the previous server process once, on first use. Malformed or expired rows are dropped. */
  function load() {
    if (loaded) return;
    loaded = true;
    const file = filePath();
    if (!file || !fs.existsSync(file)) return;
    try {
      const rows = JSON.parse(fs.readFileSync(file, 'utf8'))?.pending;
      for (const row of Array.isArray(rows) ? rows : []) {
        const valid = row && ['id', 'chatId', 'avd', 'workspace'].every((key) => typeof row[key] === 'string' && row[key]);
        // A bound on the lifetime too: a damaged row must not become a permanent card.
        if (valid && row.expiresAt > now() && row.expiresAt <= now() + timeoutMs) track({ ...describe(row), toolName: text(row.toolName, 64) });
      }
    } catch (error) {
      console.warn('[cretli] pending avd consents not restored', error?.message || String(error));
    }
  }

  function save() {
    const file = filePath();
    if (!file) return;
    try {
      writeJsonAtomic(file, { version: 1, pending: [...pending.values()].map(describe) });
    } catch (error) {
      console.warn('[cretli] pending avd consents not saved', error?.message || String(error));
    }
  }

  const describe = ({ id, chatId, avd, workspace, toolName, createdAt, expiresAt }) => ({ id, chatId, avd, workspace, toolName, createdAt, expiresAt });

  /**
   * @param {any} entry
   * @param {AvdConsentResult} result
   * @param {string} widgetOutcome decision recorded on the chat card
   */
  function settle(entry, result, widgetOutcome) {
    if (!pending.delete(entry.id)) return;
    clearTimeout(entry.timer);
    save();
    const waiters = [...entry.waiters];
    for (const waiter of waiters) waiter(result);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome: widgetOutcome, entry: describe(entry) });
    if (!waiters.length && result.outcome !== 'timeout') wake(describe(entry), result);
  }

  function waitFor(entry) {
    return new Promise((resolve) => {
      const finish = (result) => {
        clearTimeout(timer);
        entry.waiters.delete(finish);
        resolve(result);
      };
      const timer = setTimeout(() => finish({ outcome: 'pending' }), waitMs);
      entry.waiters.add(finish);
    });
  }

  return {
    /**
     * Raises (or joins) the pending card for `(chatId, avd)` and waits up to `waitMs`.
     * @param {{ chatId: string, avd: string, workspace: string, toolName?: string }} input
     * @returns {Promise<AvdConsentResult>}
     */
    request(input) {
      const chatId = text(input?.chatId, 128);
      const avd = text(input?.avd, 64);
      const workspace = text(input?.workspace, 4096);
      if (!chatId || !avd || !workspace) return Promise.resolve({ outcome: 'denied' });
      load();
      const own = [...pending.values()].filter((entry) => entry.chatId === chatId);
      const existing = own.find((entry) => entry.avd === avd && entry.workspace === workspace);
      if (existing) return waitFor(existing);
      if (own.length >= MAX_PENDING_PER_CHAT) return Promise.resolve({ outcome: 'limit' });

      const createdAt = now();
      const entry = track({
        id: `av-${createdAt.toString(36)}-${(counter += 1).toString(36)}`,
        chatId, avd, workspace,
        toolName: text(input?.toolName, 64),
        createdAt,
        expiresAt: createdAt + timeoutMs,
      });
      save();
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return waitFor(entry);
    },

    /**
     * Human answer from the owner-authenticated REST route; the assignment runs only here.
     * @param {string} id
     * @param {string} decision
     * @param {{ chatId?: string }} [opts]
     * @returns {Promise<{ ok: true, assigned?: boolean } | { ok: false, status: number, error: string }>}
     */
    async resolve(id, decision, { chatId = '' } = {}) {
      load();
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!AVD_ASSIGN_CONSENT_DECISIONS.includes(/** @type {any} */ (decision))) return { ok: false, status: 400, error: 'invalid-decision' };
      // The assignment is async: a second click must neither run it twice nor deny it meanwhile.
      if (entry.resolving) return { ok: false, status: 409, error: 'consent-resolving' };
      if (decision === 'deny') {
        settle(entry, { outcome: 'denied' }, 'deny');
        return { ok: true };
      }
      entry.resolving = true;
      try {
        await emulatorSvc().approveAvd(entry.avd, { mode: decision === 'clean' ? 'clean' : 'project', project: entry.workspace });
      } catch (err) {
        const code = /** @type {any} */ (err)?.code || 'assignment-failed';
        settle(entry, { outcome: 'failed', code }, 'failed');
        return { ok: false, status: /** @type {any} */ (err)?.status || 409, error: code };
      }
      settle(entry, { outcome: 'assigned' }, decision);
      return { ok: true, assigned: true };
    },

    list(chatId = '') {
      load();
      return [...pending.values()].filter((entry) => entry.chatId === chatId).map(describe);
    },

    get(id) {
      load();
      const entry = pending.get(String(id || ''));
      return entry ? describe(entry) : null;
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
export function getAndroidAvdAssignConsent() {
  if (!shared) {
    shared = createAndroidAvdAssignConsent({ file: () => resolveDataPath('android-avd-consents.json') });
    getConsentWidgetBridge().attach(AVD_ASSIGN_CONSENT_KIND, shared);
  }
  return shared;
}
