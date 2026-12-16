/**
 * Pick the chat that should take over after the active chat is archived: the
 * row the operator sees directly below it in the sidebar (with the current
 * filters applied), or the one above when it was the last visible row.
 */

/**
 * @param {string[]} orderedIds visible live rows of one sidebar list, top to bottom
 * @param {string} chatId archived chat
 * @param {Set<string>} removedIds chats leaving the list with it (its archived subtree)
 * @returns {string}
 */
export function pickSidebarArchiveNeighbor(orderedIds, chatId, removedIds) {
  const list = Array.isArray(orderedIds) ? orderedIds : [];
  const index = list.indexOf(chatId);
  if (index < 0) return '';
  const removed = removedIds instanceof Set ? removedIds : new Set();
  const keep = (id) => Boolean(id) && id !== chatId && !removed.has(id);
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
