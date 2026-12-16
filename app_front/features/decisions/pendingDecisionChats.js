import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * Tracks which chats own a pending decision card, so the chat list can show the
 * "needs action" mark for a decision widget the same way it does for a question
 * or a permission prompt. One all-workspaces read per `decisionsChanged` burst.
 */

const REFRESH_DEBOUNCE_MS = 300;

/** @type {Map<string, number>} chat id -> pending card count */
let counts = new Map();
/** @type {Set<() => void>} */
const listeners = new Set();
let started = false;
let loading = false;
let queued = false;
/** @type {any} */
let timer = null;

/**
 * @param {string} chatId
 * @returns {number}
 */
export function pendingDecisionCountForChat(chatId) {
  return counts.get(String(chatId || '')) || 0;
}

/**
 * @param {Array<Record<string, any>>} items decision cards
 * @returns {Map<string, number>}
 */
export function countPendingDecisionsByChat(items) {
  /** @type {Map<string, number>} */
  const next = new Map();
  for (const card of Array.isArray(items) ? items : []) {
    if (card?.status && card.status !== 'pending') continue;
    const chatId = String(card?.subject?.chatId || card?.origin?.chatId || '').trim();
    if (!chatId) continue;
    next.set(chatId, (next.get(chatId) || 0) + 1);
  }
  return next;
}

/** @param {Map<string, number>} next */
function sameCounts(next) {
  if (next.size !== counts.size) return false;
  for (const [id, n] of next) if (counts.get(id) !== n) return false;
  return true;
}

async function load() {
  if (loading) { queued = true; return; }
  loading = true;
  try {
    const response = await cretliApiFetch('/api/decisions?scope=all', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    const next = countPendingDecisionsByChat(data?.items);
    if (sameCounts(next)) return;
    counts = next;
    for (const listener of listeners) listener();
  } catch {
    // The chat list keeps its last known marks; the Decisions panel still shows every card.
  } finally {
    loading = false;
    if (queued) { queued = false; schedule(); }
  }
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => { timer = null; void load(); }, REFRESH_DEBOUNCE_MS);
}

/**
 * Starts the tracker once and subscribes to changes.
 *
 * @param {() => void} onChange called when the set of chats with pending cards changed
 */
export function startPendingDecisionChatTracker(onChange) {
  if (typeof onChange === 'function') listeners.add(onChange);
  if (started || typeof window === 'undefined') return;
  started = true;
  window.addEventListener('cr-decisions-changed', schedule);
  window.addEventListener('online', schedule);
  schedule();
}
