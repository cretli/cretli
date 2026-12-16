/**
 * Read-only chat rows for builtin MCP tools, memoized per chat store list.
 *
 * Every agent tool call that resolves a chat (chat_show, chat_history, chat_list)
 * or enriches todos with their chats (todo_list, todo_show, todo_next_ready)
 * used to copy the whole chat store (`loadChatsAsync`: one copy-on-write proxy per
 * row) and re-filter it by workspace. With tens of thousands of chats and a dozen
 * agents that was the main synchronous cost of POST /api/mcp/bridge/call.
 *
 * Rows come from `peekChatsAsync` (shared cached rows, stat-based freshness, never
 * copied). The legacy store installs a new array on every write, so the array
 * identity is the revision key: derived values (non-archived list, workspace
 * scope, todo chat index) are cached until the store hands out another array.
 * A backend that returns a fresh array per call just misses the cache.
 * Callers must treat rows and arrays returned here as immutable.
 */
import { peekChatsAsync } from '../persist/chats-persist.js';
import { memoForChatRows } from './chat-rows-memo.js';

export { memoForChatRows };

/**
 * Shared chat rows; the non-archived view is cached per store list.
 *
 * @param {{ includeArchived?: boolean }} [options]
 * @returns {Promise<readonly Record<string, any>[]>}
 */
export async function peekMcpChatRows({ includeArchived = false } = {}) {
  const peeked = await peekChatsAsync();
  const rows = Array.isArray(peeked) ? peeked : [];
  if (includeArchived) return rows;
  return memoForChatRows(rows, 'active', (all) => all.filter((chat) => !chat?.archivedAt));
}
