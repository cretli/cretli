/**
 * The "main" chat of a todo is the orchestrator driving it. A subtask without its
 * own orchestrator is driven by the nearest ancestor's one.
 *
 * @param {Record<string, any>|null|undefined} item
 * @param {Array<Record<string, any>>} [items]
 * @returns {string} chat id, or '' when no live orchestrator chat is known
 */
export function findMainTodoChatId(item, items = []) {
  const byId = new Map(items.map((row) => [String(row?.id || ''), row]));
  const seen = new Set();
  let current = item;
  while (current && !seen.has(current)) {
    seen.add(current);
    const chats = Array.isArray(current.chats) ? current.chats : [];
    const deleted = new Set(chats.filter((chat) => chat.deleted).map((chat) => chat.id));
    const own = String(current.orchestratorChatId || '').trim();
    if (own && !deleted.has(own)) return own;
    const linked = chats.find((chat) => !chat.deleted && chat.roles?.includes('orchestrator'));
    if (linked) return String(linked.id);
    current = byId.get(String(current.parentId || ''));
  }
  return '';
}
