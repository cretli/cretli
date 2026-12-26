/**
 * Bounded reads of archived chats into the runtime list: one chat by id, or the archive of
 * one workspace page by page. Nothing here downloads the whole chat index.
 */
import * as api from '../../../core/api/index.js';
import { getChatActivityStore } from '../chatActivityStore.js';
import { ARCHIVE_PAGE_LIMIT } from '../chatArchivePager.js';
import { chats, removedChatIds } from '../state/chatRuntimeState.js';

/** @param {any[]} rows archived rows join the runtime list, so they act like any other row */
function adoptRows(rows) {
  const known = new Map(chats.map((chat) => [chat.id, chat]));
  for (const row of rows) {
    if (!row?.id || !row.archivedAt || removedChatIds.has(row.id)) continue;
    const listed = known.get(row.id);
    if (listed?._fromBootCache) {
      // The server just confirmed a row of the saved start list; the next live load must keep it.
      Object.assign(listed, row, { _fromArchiveCatalog: true });
      delete listed._fromBootCache;
      continue;
    }
    if (listed) {
      // Renamed on another device: voice commands match by title.
      if (listed.archivedAt && row.title) listed.title = row.title;
      continue;
    }
    const adopted = { ...row, _fromArchiveCatalog: true };
    known.set(row.id, adopted);
    chats.push(adopted);
  }
}

/** Rows read before a logout or account change must not reach the next session's list. */
function guardSession() {
  const read = () => {
    const session = getChatActivityStore().getSession();
    return `${session?.sessionId || ''}:${session?.generation || 0}`;
  };
  const started = read();
  return () => {
    if (read() !== started) throw new Error('Session changed during an archive read');
  };
}

/**
 * A live chat is only reported as found: the live list load adds it with its full state.
 *
 * @param {string} chatId
 * @returns {Promise<'missing' | 'found'>}
 */
export async function loadArchivedChatById(chatId) {
  const assertSameSession = guardSession();
  const { chats: rows, missing } = await api.getChatsByIds([chatId]);
  assertSameSession();
  if (missing.includes(chatId)) return 'missing';
  adoptRows(rows);
  return 'found';
}

/**
 * @param {string} [workspaceFile] empty reads the archive of every workspace
 * @returns {Promise<void>}
 */
export async function loadArchivedChats(workspaceFile = '') {
  const assertSameSession = guardSession();
  let cursor = '';
  do {
    /** @type {any} */
    const page = await api.getChatArchivePage({ file: workspaceFile, allWorkspaces: !workspaceFile, share: false, cursor, limit: ARCHIVE_PAGE_LIMIT });
    assertSameSession();
    adoptRows(Array.isArray(page.chats) ? page.chats : []);
    const next = typeof page.nextCursor === 'string' ? page.nextCursor : '';
    cursor = next === cursor ? '' : next;
  } while (cursor);
}
