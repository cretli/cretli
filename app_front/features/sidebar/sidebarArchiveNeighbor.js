/**
 * Pick the chat that should take over after the active chat is archived: the
 * row the operator sees directly below it in the sidebar (with the current
 * filters applied), or the one above when it was the last visible row.
 */

/**
 * @param {string[]} orderedIds visible live rows of one sidebar list, top to bottom
 * @param {string} chatId archived chat
 * @param {Set<string>} removedIds chats leaving the list with it (its archived subtree)
 * @param {(id: string) => boolean} [canOpen] rejects rows that are no longer live
 * @returns {string}
 */
export function pickSidebarArchiveNeighbor(orderedIds, chatId, removedIds, canOpen = () => true) {
  const list = Array.isArray(orderedIds) ? orderedIds : [];
  const index = list.indexOf(chatId);
  if (index < 0) return '';
  const removed = removedIds instanceof Set ? removedIds : new Set();
  const keep = (id) => Boolean(id) && id !== chatId && !removed.has(id) && canOpen(id);
  for (let i = index + 1; i < list.length; i += 1) {
    if (keep(list[i])) return list[i];
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (keep(list[i])) return list[i];
  }
  return '';
}

/**
 * Read the rendered live rows of the sidebar list that holds `chatId`. Rows
 * removed by a filter or the visible-row cap are not rendered, and hidden rows
 * are skipped, so they never become the fallback.
 *
 * @param {string} chatId
 * @param {ParentNode | null} [root]
 * @returns {string[]}
 */
export function readSidebarVisibleRowIds(chatId, root = typeof document !== 'undefined' ? document : null) {
  const id = String(chatId || '').trim();
  if (!id || !root?.querySelectorAll) return [];
  const rows = [...root.querySelectorAll('.sidebar-chat-list .sidebar-chat-item[data-chat-id]')];
  const row = rows.find((el) => el.getAttribute('data-chat-id') === id && !el.closest('.sidebar-archive-list'));
  const list = row?.closest('.sidebar-chat-list');
  if (!list) return [];
  return [...list.querySelectorAll('.sidebar-chat-item[data-chat-id]')]
    .filter((el) => !el.closest('.sidebar-archive-list'))
    // Not a layout check: a closed mobile drawer has no boxes but keeps its order.
    .filter((el) => !el.hidden && !el.closest('[hidden]'))
    .map((el) => el.getAttribute('data-chat-id') || '')
    .filter(Boolean);
}

/** @type {string[][]} live rows of every sidebar workspace, top to bottom */
let rememberedLists = [];

/**
 * Remember the live sidebar order of each render. The rendered rows alone are not
 * enough: a collapsed workspace mounts none, and the server can report the archive
 * (which drops the row) before the client asks for the neighbor. So an order that
 * lost the open chat does not replace the last one that still had it.
 *
 * @param {string[][]} lists one list per visible workspace
 * @param {string | null | undefined} activeChatId
 */
export function rememberSidebarOrder(lists, activeChatId) {
  const active = String(activeChatId || '').trim();
  const holdsActive = (entries) => entries.some((ids) => ids.includes(active));
  if (active && !holdsActive(lists) && holdsActive(rememberedLists)) return;
  rememberedLists = lists;
}

/**
 * The next chat in the sidebar tree: from the rendered rows when the chat is on
 * screen, otherwise from the remembered order.
 *
 * @param {string} chatId
 * @param {Set<string>} removedIds
 * @param {(id: string) => boolean} [canOpen]
 * @returns {string}
 */
export function findNextSidebarChatId(chatId, removedIds, canOpen) {
  const id = String(chatId || '').trim();
  if (!id) return '';
  return pickSidebarArchiveNeighbor(readSidebarVisibleRowIds(id), id, removedIds, canOpen)
    || pickSidebarArchiveNeighbor(rememberedLists.find((ids) => ids.includes(id)) || [], id, removedIds, canOpen);
}
