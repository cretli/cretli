import { cretliApiFetch } from '../../lib/cretliApiRequest.js';

/**
 * Tracks which chats own a pending decision card, so the chat list can show the
 * "needs action" mark for a decision widget the same way it does for a question
 * or a permission prompt, and the chat pane can pin those cards above the
 * transcript. One all-workspaces read per `decisionsChanged` burst.
 */

const REFRESH_DEBOUNCE_MS = 300;

/** @typedef {{ id: string, title: string, content: string, revision?: number, workspaceFolder: string }} PendingDecision */

/** @type {Map<string, PendingDecision[]>} chat id -> pending cards, oldest first */
let cards = new Map();
/** @type {Set<() => void>} */
const listeners = new Set();
/** @type {Set<string>} ids answered in this tab, not yet confirmed by a server read */
const answered = new Set();
let signature = '[]';
let loaded = false;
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
  return pendingDecisionsForChat(chatId).length;
}

/**
 * @param {string} chatId
 * @returns {PendingDecision[]}
 */
export function pendingDecisionsForChat(chatId) {
  const list = cards.get(String(chatId || '')) || [];
  return answered.size ? list.filter((card) => !answered.has(card.id)) : list;
}

/** @returns {boolean} whether a server read has succeeded, so an empty list really means "none" */
export function pendingDecisionsLoaded() {
  return loaded;
}

/**
 * Hides a card as soon as the human picks an answer, ahead of the undo window and the
 * next server read; `false` brings it back (undo, or the answer was not accepted).
 *
 * @param {string} decisionId
 * @param {boolean} [isAnswered]
 */
export function setDecisionAnswered(decisionId, isAnswered = true) {
  if (answered.has(decisionId) === isAnswered) return;
  if (isAnswered) answered.add(decisionId);
  else answered.delete(decisionId);
  for (const listener of listeners) listener();
}

/** Readable body of a card: question and summary, without repeating the title. */
function decisionContent(card) {
  const title = String(card.title || card.question || '').trim();
  const distinct = (values) => [...new Set(values.map((value) => String(value || '').trim()))]
    .filter((value) => value && value !== title);
  const parts = distinct([card.question, card.summary]);
  return (parts.length ? parts : distinct([card.why])).join('\n\n');
}

/**
 * @param {Array<Record<string, any>>} items decision cards
 * @returns {Map<string, PendingDecision[]>} oldest card first
 */
export function groupPendingDecisionsByChat(items) {
  /** @type {Map<string, Array<Record<string, any>>>} */
  const groups = new Map();
  for (const card of Array.isArray(items) ? items : []) {
    if (card?.status && card.status !== 'pending') continue;
    const chatId = String(card?.subject?.chatId || card?.origin?.chatId || '').trim();
    if (!chatId) continue;
    const list = groups.get(chatId);
    if (list) list.push(card);
    else groups.set(chatId, [card]);
  }
  return new Map([...groups].map(([chatId, list]) => [chatId, list
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .map((card) => ({
      id: String(card.id || ''),
      title: String(card.title || card.question || '').trim(),
      content: decisionContent(card),
      revision: card.revision,
      workspaceFolder: String(card.workspaceFolder || ''),
    }))]));
}

async function load() {
  if (loading) { queued = true; return; }
  loading = true;
  try {
    const response = await cretliApiFetch('/api/decisions?scope=all&view=pending', { cache: 'no-store' });
    if (!response.ok) return;
    const data = await response.json();
    const next = groupPendingDecisionsByChat(data?.items);
    // The server no longer lists these as pending, so the local "answered" mark has done its job.
    const stillPending = new Set([...next.values()].flat().map((card) => card.id));
    for (const id of answered) if (!stillPending.has(id)) answered.delete(id);
    const nextSignature = JSON.stringify([...next]);
    if (loaded && nextSignature === signature) return;
    loaded = true;
    signature = nextSignature;
    cards = next;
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

/**
 * Like the tracker start, but returns an unsubscribe for views that can go away.
 *
 * @param {() => void} onChange
 * @returns {() => void}
 */
export function subscribePendingDecisions(onChange) {
  startPendingDecisionChatTracker(onChange);
  return () => { listeners.delete(onChange); };
}
