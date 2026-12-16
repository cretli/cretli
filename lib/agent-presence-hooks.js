/**
 * Tiny registry so persist / rooms can mark presence dirty without import cycles.
 */

/** @type {((chatIds?: string[]) => void) | null} */
let dirtyHandler = null;

/** @type {(() => void) | null} */
let activityChangeHandler = null;

/**
 * Lets the presence bus drop cached attach snapshots when activity changes without a dirty mark.
 * @param {(() => void) | null} handler
 * @returns {void}
 */
export function setChatPresenceActivityChangeHandler(handler) {
  activityChangeHandler = typeof handler === 'function' ? handler : null;
}

/** @type {((chatIds?: string[]) => void) | null} */
let watcherNudgeHandler = null;

/** @type {Map<string, { activityKey: string, activityArg: string }>} */
const activityByChatId = new Map();
const browserConsentChats = new Set();
let presenceHooksVersion = 0;

export function getAgentPresenceHooksVersion() {
  return presenceHooksVersion;
}

export function hasAnyBrowserConsentPending() {
  return browserConsentChats.size > 0;
}

export function hasAnyChatPresenceActivity() {
  return activityByChatId.size > 0;
}

export function setBrowserConsentPending(chatId, pending) {
  const id = String(chatId || '').trim();
  if (!id) return;
  presenceHooksVersion += 1;
  if (pending) browserConsentChats.add(id);
  else browserConsentChats.delete(id);
  markAgentPresenceDirty([id]);
}

export function hasBrowserConsentPending(chatId) {
  return browserConsentChats.has(String(chatId || '').trim());
}

/**
 * @param {(chatIds?: string[]) => void} handler
 * @returns {void}
 */
export function setAgentPresenceDirtyHandler(handler) {
  dirtyHandler = typeof handler === 'function' ? handler : null;
}

/**
 * Optional side channel for workspace watcher autopilot nudges on chat run changes.
 *
 * @param {(chatIds?: string[]) => void} handler
 * @returns {void}
 */
export function registerWorkspaceWatcherPresenceNudge(handler) {
  watcherNudgeHandler = typeof handler === 'function' ? handler : null;
}

/**
 * @param {string[] | undefined} chatIds
 * @returns {void}
 */
export function markAgentPresenceDirty(chatIds) {
  if (typeof dirtyHandler === 'function') dirtyHandler(chatIds);
  if (typeof watcherNudgeHandler === 'function') watcherNudgeHandler(chatIds);
}

/**
 * @param {string} chatId
 * @param {{ activityKey: string, activityArg?: string } | null | undefined} activity
 * @returns {void}
 */
export function setChatPresenceActivity(chatId, activity) {
  const id = String(chatId || '').trim();
  if (!id) return;
  presenceHooksVersion += 1;
  if (activityChangeHandler) activityChangeHandler();
  const key = typeof activity?.activityKey === 'string' ? activity.activityKey.trim() : '';
  if (!key) {
    activityByChatId.delete(id);
    return;
  }
  activityByChatId.set(id, {
    activityKey: key,
    activityArg: typeof activity.activityArg === 'string' ? activity.activityArg : '',
  });
}

/**
 * @param {string} chatId
 * @returns {void}
 */
export function clearChatPresenceActivity(chatId) {
  const id = String(chatId || '').trim();
  if (!id) return;
  presenceHooksVersion += 1;
  if (activityChangeHandler) activityChangeHandler();
  activityByChatId.delete(id);
}

/**
 * @param {string} chatId
 * @returns {{ activityKey: string, activityArg: string } | null}
 */
export function getChatPresenceActivity(chatId) {
  const id = String(chatId || '').trim();
  if (!id) return null;
  return activityByChatId.get(id) || null;
}

/**
 * Tests only.
 * @returns {void}
 */
export function __resetAgentPresenceHooksForTest() {
  presenceHooksVersion += 1;
  dirtyHandler = null;
  watcherNudgeHandler = null;
  activityByChatId.clear();
  browserConsentChats.clear();
}
