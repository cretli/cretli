/**
 * Marks a chat's `lastPromptAt` when a harness records a prompt the user typed.
 *
 * Every harness persists the prompt itself (server producer, not POST /history), so the room
 * persist paths call this. Prompts that carry an `origin` (delegation, watcher, resume) are not
 * the user's own work and never lift the workspace in the new-chat modal's "recent first" order.
 */

/**
 * @param {string} chatId
 * @param {Record<string, unknown> | null | undefined} rec history record being persisted
 * @param {string} [createdAt] ISO time of the record
 */
export function noteUserPromptRecord(chatId, rec, createdAt) {
  if (!chatId || !rec || rec.kind !== 'localUser' || rec.origin) return;
  const promptAt = typeof createdAt === 'string' && createdAt ? createdAt : new Date().toISOString();
  // Dynamic import, like agent-finished-push: keeps chat persistence out of the harness import graph.
  void import('./persist/chats-persist.js')
    .then((mod) => mod.markChatReadStateAsync(String(chatId), { promptAt }))
    .catch(() => {});
}
