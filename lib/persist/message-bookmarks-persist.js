/**
 * Saved (starred) chat messages, shared by every device of the owner.
 *
 * One JSON document, `data/message-bookmarks.json`. A bookmark is identified by `chatId:seq`, so saving the
 * same message twice is a no-op. The project is never stored: it is derived from the chat row at read time,
 * so a moved or renamed chat stays correct. The message text is snapshotted here (capped) to keep the saved
 * panel searchable after old history rows are trimmed; it is removed together with the chat history.
 */

import fs from 'fs';
import { writeJsonAtomic } from './atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';

const STORE_VERSION = 1;
export const MAX_BOOKMARKS = 2000;
export const MAX_BOOKMARK_NOTE_CHARS = 1000;
export const MAX_BOOKMARK_TEXT_CHARS = 8000;

/** @type {Set<(change: { chatId: string, revision: number }) => void>} */
const listeners = new Set();

function storeFile() {
  return resolveDataPath('message-bookmarks.json');
}

/**
 * @typedef {{ id: string, chatId: string, seq: number, variant: 'user' | 'assistant', text: string,
 *   note: string, createdAt: string, updatedAt: string }} MessageBookmark
 */

/** @param {unknown} chatId @param {unknown} seq */
export function messageBookmarkId(chatId, seq) {
  return `${String(chatId || '')}:${Number(seq)}`;
}

/** @param {unknown} note */
export function normalizeBookmarkNote(note) {
  return String(note == null ? '' : note).trim().slice(0, MAX_BOOKMARK_NOTE_CHARS);
}

/** @returns {{ v: number, revision: number, items: MessageBookmark[] }} */
function readStore() {
  let raw;
  try {
    raw = fs.readFileSync(storeFile(), 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return { v: STORE_VERSION, revision: 0, items: [] };
    throw err;
  }
  // A damaged file must not read as "empty": the next write would destroy every saved message.
  const data = JSON.parse(raw);
  if (!data || data.v !== STORE_VERSION || !Array.isArray(data.items)) {
    throw new Error('message-bookmarks.json has an unsupported format');
  }
  return { v: STORE_VERSION, revision: Number(data.revision) || 0, items: data.items };
}

/**
 * @param {{ v: number, revision: number, items: MessageBookmark[] }} store
 * @param {string} chatId
 */
function commit(store, chatId) {
  store.revision += 1;
  writeJsonAtomic(storeFile(), store);
  for (const listener of listeners) {
    try {
      listener({ chatId, revision: store.revision });
    } catch (err) {
      console.warn('[message-bookmarks] listener failed:', err?.message || err);
    }
  }
}

/**
 * @param {(change: { chatId: string, revision: number }) => void} listener
 * @returns {() => void} unsubscribe
 */
export function onMessageBookmarksChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** @returns {{ revision: number, items: MessageBookmark[] }} newest first */
export function listMessageBookmarks() {
  const store = readStore();
  return {
    revision: store.revision,
    items: [...store.items].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))),
  };
}

/** @param {string} id */
export function getMessageBookmark(id) {
  return readStore().items.find((item) => item.id === id) || null;
}

/**
 * Idempotent save. An existing bookmark is returned untouched unless a note is supplied.
 *
 * @param {{ chatId: string, seq: number, variant: 'user' | 'assistant', text: string, note?: unknown }} input
 * @returns {{ ok: true, created: boolean, bookmark: MessageBookmark, revision: number } | { ok: false, code: 'limit_reached' }}
 */
export function saveMessageBookmark(input) {
  const store = readStore();
  const id = messageBookmarkId(input.chatId, input.seq);
  const now = new Date().toISOString();
  const existing = store.items.find((item) => item.id === id);
  if (existing) {
    const note = input.note === undefined ? existing.note : normalizeBookmarkNote(input.note);
    if (note !== existing.note) {
      existing.note = note;
      existing.updatedAt = now;
      commit(store, existing.chatId);
    }
    return { ok: true, created: false, bookmark: existing, revision: store.revision };
  }
  if (store.items.length >= MAX_BOOKMARKS) return { ok: false, code: 'limit_reached' };
  /** @type {MessageBookmark} */
  const bookmark = {
    id,
    chatId: input.chatId,
    seq: input.seq,
    variant: input.variant,
    text: String(input.text || '').slice(0, MAX_BOOKMARK_TEXT_CHARS),
    note: normalizeBookmarkNote(input.note),
    createdAt: now,
    updatedAt: now,
  };
  store.items.push(bookmark);
  commit(store, bookmark.chatId);
  return { ok: true, created: true, bookmark, revision: store.revision };
}

/**
 * @param {string} id
 * @param {unknown} note
 * @returns {MessageBookmark | null}
 */
export function updateMessageBookmarkNote(id, note) {
  const store = readStore();
  const bookmark = store.items.find((item) => item.id === id);
  if (!bookmark) return null;
  const next = normalizeBookmarkNote(note);
  if (next !== bookmark.note) {
    bookmark.note = next;
    bookmark.updatedAt = new Date().toISOString();
    commit(store, bookmark.chatId);
  }
  return bookmark;
}

/** @param {string} id @returns {boolean} whether something was removed */
export function removeMessageBookmark(id) {
  const store = readStore();
  const bookmark = store.items.find((item) => item.id === id);
  if (!bookmark) return false;
  store.items = store.items.filter((item) => item !== bookmark);
  commit(store, bookmark.chatId);
  return true;
}

/** @param {string} chatId @returns {number} removed count */
export function removeMessageBookmarksForChat(chatId) {
  const store = readStore();
  const kept = store.items.filter((item) => item.chatId !== chatId);
  const removed = store.items.length - kept.length;
  if (removed === 0) return 0;
  store.items = kept;
  commit(store, chatId);
  return removed;
}
