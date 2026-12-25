/**
 * One in-flight GET per watcher read path: the live view (`/api/workspace-watcher`),
 * the blocked groups (`/api/workspace-watcher/blocked`), the duplicate proposals
 * (`/api/workspace-watcher/duplicate-review`) and the server-wide start gate
 * (`/api/workspace-watcher/runtime-control`). Settings, the todo bar,
 * the sidebar toggle, a pinned-chat status check, a chat card and voice tools
 * share the response, and a successful answer is reused for a short window so a
 * tab switch re-reads it instead of refetching. Any API write clears the window.
 */

import { cretliApiFetch, onCretliApiWrite } from '../../lib/cretliApiRequest.js';
import { getWatcherWorkspaceFolder, scopeWatcherRequestToWorkspace } from './watcherWorkspaceScope.js';
import { getCurrentLang } from '../../i18n/index.js';

/** @type {Map<string, Promise<{ status: number, json: object | null }>>} */
const inflight = new Map();
const RECENT_TTL_MS = 2000;
/** @type {Map<string, { at: number, promise: Promise<{ status: number, json: object | null }> }>} */
const recent = new Map();
let epoch = 0;

const VIEW_PATH = '/api/workspace-watcher';
const BLOCKED_PATH = '/api/workspace-watcher/blocked';
const DUPLICATE_REVIEW_PATH = '/api/workspace-watcher/duplicate-review';
const RUNTIME_CONTROL_PATH = '/api/workspace-watcher/runtime-control';

onCretliApiWrite(() => {
  epoch += 1;
  recent.clear();
});

/**
 * @param {string} raw
 * @param {string} base
 * @returns {boolean}
 */
function matchesPath(raw, base) {
  return raw === base || raw.startsWith(`${base}?`);
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: unknown }} [options]
 * @returns {boolean}
 */
export function isWorkspaceWatcherRead(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  if (method !== 'GET' || options.body !== undefined) return false;
  const raw = String(path || '');
  return matchesPath(raw, VIEW_PATH) || matchesPath(raw, BLOCKED_PATH)
    || matchesPath(raw, DUPLICATE_REVIEW_PATH) || matchesPath(raw, RUNTIME_CONTROL_PATH);
}

/**
 * Coalescing key of a read. The start gate is server-wide, so every workspace
 * shares one key; per-workspace reads carry their folder (or an explicit chat
 * scope, which the server resolves itself and must not be overridden here).
 *
 * @param {string} target
 * @returns {string}
 */
function readKey(target) {
  if (matchesPath(target, RUNTIME_CONTROL_PATH)) return RUNTIME_CONTROL_PATH;
  if (!isWorkspaceWatcherRead(target) || /[?&]chatId=/.test(target)) return target;
  return scopeWatcherRequestToWorkspace(target, {}, getWatcherWorkspaceFolder()).path;
}

/**
 * @param {string} path
 * @returns {Promise<{ status: number, json: object | null }>}
 */
export function getWorkspaceWatcherView(path) {
  const key = readKey(String(path || VIEW_PATH));
  const existing = inflight.get(key);
  if (existing) return existing;
  const fresh = recent.get(key);
  if (fresh && Date.now() - fresh.at < RECENT_TTL_MS) return fresh.promise;
  const startedEpoch = epoch;
  const promise = (async () => {
    const res = await cretliApiFetch(key, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Accept-Language': getCurrentLang() },
      credentials: 'include',
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  })();
  inflight.set(key, promise);
  void promise.then((value) => {
    // A write that landed mid-flight makes the answer stale; error statuses are never reused.
    if (startedEpoch === epoch && value.status >= 200 && value.status < 300) {
      recent.set(key, { at: Date.now(), promise });
    }
  }).catch(() => {}).finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  }).catch(() => {
    // Cleanup chain must not become an unhandled rejection when callers handle `promise`.
  });
  return promise;
}

/**
 * Whether the browser tab is visible. Outside a browser (tests, workers) there
 * is no tab to hide, so polling is allowed.
 *
 * @returns {boolean}
 */
export function isWatcherTabVisible() {
  const doc = /** @type {any} */ (globalThis).document;
  return !doc || typeof doc.visibilityState !== 'string' || doc.visibilityState === 'visible';
}

/**
 * Periodic (timer-driven) watcher read: a hidden tab does not poll at all and
 * gets null; a visible tab shares the coalesced read.
 *
 * @param {string} path
 * @returns {Promise<{ status: number, json: object | null } | null>}
 */
export function pollWorkspaceWatcherView(path) {
  if (!isWatcherTabVisible()) return Promise.resolve(null);
  return getWorkspaceWatcherView(path);
}

/**
 * Run `fn` now when the tab is visible, otherwise once the tab becomes visible
 * again. Returns a cancel function for the deferred case.
 *
 * @param {() => void} fn
 * @returns {() => void}
 */
export function whenWatcherTabVisible(fn) {
  const doc = /** @type {any} */ (globalThis).document;
  if (isWatcherTabVisible() || typeof doc?.addEventListener !== 'function') {
    fn();
    return () => {};
  }
  const onChange = () => {
    if (!isWatcherTabVisible()) return;
    doc.removeEventListener('visibilitychange', onChange);
    fn();
  };
  doc.addEventListener('visibilitychange', onChange);
  return () => doc.removeEventListener('visibilitychange', onChange);
}
