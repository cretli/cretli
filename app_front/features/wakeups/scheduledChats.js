import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * Pending scheduled wake-ups grouped by the chat they will wake. Feeds the clock
 * mark in the chat list and the warning shown before such a chat is archived.
 * The server sends no change event, so the visible tab re-reads once a minute.
 */

const POLL_MS = 60_000;
export const SCHEDULED_CHANGED_EVENT = 'cr-scheduled-changed';

/** @typedef {{ id: string, title: string, dueAt: string }} ScheduledWakeup */

/** @type {Map<string, ScheduledWakeup>} chat id -> its nearest pending wake-up */
let byChat = new Map();
let signature = '[]';
let started = false;
let loading = false;
/** @type {Set<() => void>} */
const listeners = new Set();

/**
 * @param {Array<Record<string, any>>} items `GET /api/wakeups/scheduled` rows
 * @returns {Map<string, ScheduledWakeup>}
 */
export function groupScheduledByChat(items) {
  const next = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!['armed', 'resuming'].includes(item?.state) || item.actionType !== 'resume_chat' || !item.chatId) continue;
    const row = { id: String(item.id || ''), title: String(item.title || ''), dueAt: String(item.dueAt || '') };
    const current = next.get(item.chatId);
    // A wake-up without a time (condition only) sorts after every dated one.
    if (!current || (row.dueAt || '9999') < (current.dueAt || '9999')) next.set(item.chatId, row);
  }
  return next;
}

/**
 * @param {unknown} chatId
 * @returns {ScheduledWakeup | null}
 */
export function scheduledWakeupForChat(chatId) {
  return byChat.get(String(chatId || '')) || null;
}

/**
 * Short label for the chat list: the hour for today, otherwise day and month.
 *
 * @param {string} dueAt
 * @param {string} [lang]
 * @param {number} [now]
 * @returns {string}
 */
export function formatScheduledShort(dueAt, lang, now = Date.now()) {
  const date = new Date(dueAt || NaN);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toDateString() === new Date(now).toDateString()
    ? date.toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString(lang, { day: 'numeric', month: 'short' });
}

/**
 * @param {string} dueAt
 * @param {string} [lang]
 * @returns {string}
 */
export function formatScheduledLong(dueAt, lang) {
  const date = new Date(dueAt || NaN);
  if (!Number.isFinite(date.getTime())) return '';
  return date.toLocaleString(lang, { weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
}

async function load() {
  if (loading) return;
  loading = true;
  try {
    const response = await cretliApiFetch('/api/wakeups/scheduled?view=pending', { cache: 'no-store' });
    if (!response.ok) return;
    const next = groupScheduledByChat((await response.json())?.items);
    const nextSignature = JSON.stringify([...next]);
    if (nextSignature === signature) return;
    signature = nextSignature;
    byChat = next;
    for (const listener of listeners) listener();
  } catch {
    // Keep the last known marks; the next pass retries.
  } finally {
    loading = false;
  }
}

/**
 * @param {() => void} onChange called when the set of scheduled chats changed
 */
export function startScheduledChatTracker(onChange) {
  if (typeof onChange === 'function') listeners.add(onChange);
  if (started || typeof window === 'undefined' || typeof document === 'undefined') return;
  started = true;
  const refresh = () => { if (document.visibilityState !== 'hidden') void load(); };
  window.addEventListener(SCHEDULED_CHANGED_EVENT, refresh);
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', refresh);
  const timer = /** @type {any} */ (setInterval(refresh, POLL_MS));
  timer?.unref?.();
  refresh();
}
