/**
 * Per-chat manual send queue persisted in localStorage.
 * Items added here are never auto-dispatched by Cretli when the agent becomes idle;
 * the user explicitly sends, edits, reorders, or removes them.
 */
import {
  readStorageValueWithAlias,
  removeStorageValueWithAlias,
  writeStorageValueWithAlias,
} from '../../lib/storageKeyAlias.js';

export const CHAT_MANUAL_QUEUE_STORAGE_PREFIX = 'cretli-chat-manual-queue-';
export const MANUAL_QUEUE_CHANGED_EVENT = 'cr-manual-queue-changed';
const MAX_MANUAL_QUEUE_ITEMS = 50;

/**
 * @typedef {{
 *   id: string,
 *   text: string,
 *   rawText: string,
 *   attachmentPaths: string[],
 *   pageSelectionContext: Record<string, any> | null,
 *   createdAt: number,
 * }} ManualQueueItem
 */

function storageKeyForChat(chatId) {
  return CHAT_MANUAL_QUEUE_STORAGE_PREFIX + String(chatId || '').trim();
}

function createItemId() {
  const rand = Math.random().toString(36).slice(2, 8);
  return `mq-${Date.now()}-${rand}`;
}

/**
 * Normalize raw parsed entries from storage into valid ManualQueueItem records.
 * @param {unknown} raw
 * @returns {ManualQueueItem[]}
 */
function normalizeItems(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {ManualQueueItem[]} */
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = /** @type {Record<string, any>} */ (entry);
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    const rawText = typeof rec.rawText === 'string' ? rec.rawText : text;
    const attachmentPaths = Array.isArray(rec.attachmentPaths)
      ? rec.attachmentPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
      : [];
    const pageSelectionContext = rec.pageSelectionContext && typeof rec.pageSelectionContext === 'object'
      ? rec.pageSelectionContext
      : null;
    if (!text && !rawText.trim() && attachmentPaths.length === 0 && !pageSelectionContext) continue;
    out.push({
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : createItemId(),
      text: text || rawText.trim(),
      rawText: rawText || text,
      attachmentPaths,
      pageSelectionContext,
      createdAt: Number.isFinite(Number(rec.createdAt)) ? Number(rec.createdAt) : Date.now(),
    });
    if (out.length >= MAX_MANUAL_QUEUE_ITEMS) break;
  }
  return out;
}

/**
 * @param {string} chatId
 * @param {ManualQueueItem[]} items
 */
function emitManualQueueChanged(chatId, items) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  try {
    window.dispatchEvent(new CustomEvent(MANUAL_QUEUE_CHANGED_EVENT, {
      detail: { chatId, items },
    }));
  } catch {}
}

/**
 * @param {string} chatId
 * @returns {ManualQueueItem[]}
 */
export function readManualQueue(chatId) {
  const id = String(chatId || '').trim();
  if (!id || typeof localStorage === 'undefined') return [];
  try {
    const raw = readStorageValueWithAlias(localStorage, storageKeyForChat(id), '');
    if (!raw) return [];
    return normalizeItems(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * @param {string} chatId
 * @param {ManualQueueItem[]} items
 * @returns {ManualQueueItem[]}
 */
function writeManualQueue(chatId, items) {
  const id = String(chatId || '').trim();
  const normalized = normalizeItems(items);
  if (!id || typeof localStorage === 'undefined') return normalized;
  try {
    if (normalized.length === 0) {
      removeStorageValueWithAlias(localStorage, storageKeyForChat(id));
    } else {
      writeStorageValueWithAlias(localStorage, storageKeyForChat(id), JSON.stringify(normalized));
    }
  } catch {}
  emitManualQueueChanged(id, normalized);
  return normalized;
}

/**
 * Append a message to the chat's manual queue.
 * @param {string} chatId
 * @param {{ text?: string, rawText?: string, attachmentPaths?: string[], pageSelectionContext?: Record<string, any> | null }} payload
 * @returns {ManualQueueItem[]}
 */
export function addManualQueueItem(chatId, payload = {}) {
  const id = String(chatId || '').trim();
  if (!id) return [];
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const rawText = typeof payload.rawText === 'string' ? payload.rawText : text;
  const attachmentPaths = Array.isArray(payload.attachmentPaths)
    ? payload.attachmentPaths.filter((p) => typeof p === 'string' && p.trim().length > 0)
    : [];
  const pageSelectionContext = payload.pageSelectionContext && typeof payload.pageSelectionContext === 'object'
    ? payload.pageSelectionContext
    : null;
  if (!text && !rawText.trim() && attachmentPaths.length === 0 && !pageSelectionContext) {
    return readManualQueue(id);
  }
  const existing = readManualQueue(id);
  /** @type {ManualQueueItem} */
  const nextItem = {
    id: createItemId(),
    text: text || rawText.trim(),
    rawText: rawText || text,
    attachmentPaths,
    pageSelectionContext,
    createdAt: Date.now(),
  };
  return writeManualQueue(id, [...existing, nextItem]);
}

/**
 * Remove a single item by id from the chat's manual queue.
 * @param {string} chatId
 * @param {string} itemId
 * @returns {ManualQueueItem[]}
 */
export function removeManualQueueItem(chatId, itemId) {
  const id = String(chatId || '').trim();
  const targetId = String(itemId || '').trim();
  if (!id || !targetId) return readManualQueue(id);
  const existing = readManualQueue(id);
  const next = existing.filter((item) => item.id !== targetId);
  if (next.length === existing.length) return existing;
  return writeManualQueue(id, next);
}

/**
 * Reorder a single item one step up or down in the manual queue.
 * @param {string} chatId
 * @param {string} itemId
 * @param {'up' | 'down'} direction
 * @returns {ManualQueueItem[]}
 */
export function moveManualQueueItem(chatId, itemId, direction) {
  const id = String(chatId || '').trim();
  const targetId = String(itemId || '').trim();
  if (!id || !targetId || (direction !== 'up' && direction !== 'down')) return readManualQueue(id);
  const existing = readManualQueue(id);
  const idx = existing.findIndex((item) => item.id === targetId);
  if (idx < 0) return existing;
  const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (swapIdx < 0 || swapIdx >= existing.length) return existing;
  const next = existing.slice();
  const tmp = next[idx];
  next[idx] = next[swapIdx];
  next[swapIdx] = tmp;
  return writeManualQueue(id, next);
}

/**
 * Remove all manual queue items for a chat (e.g. when deleting the chat).
 * @param {string} chatId
 */
export function clearManualQueue(chatId) {
  const id = String(chatId || '').trim();
  if (!id || typeof localStorage === 'undefined') return;
  try {
    removeStorageValueWithAlias(localStorage, storageKeyForChat(id));
  } catch {}
  emitManualQueueChanged(id, []);
}
