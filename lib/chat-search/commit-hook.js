/**
 * Decoupled notification seam between the history/chat writers and the chat search indexer.
 *
 * Writers (lib/persist/chat-history-service.js `onHistoryCommitted`, chat row publishers) call the `note*`
 * functions after a durable commit. The indexer registers one listener with `setChatSearchCommitListener`.
 * Contract: a note never awaits, never throws and never changes the outcome of the write that triggered it; with no
 * listener installed (indexer not started, tests) it is a no-op. A lost note is repaired by the periodic sweep.
 */

/** @typedef {{ onHistoryCommitted?: (chatId: string, event: Record<string, unknown>) => void, onChatMetaChanged?: (chatId: string) => void }} ChatSearchCommitListener */

/** @type {ChatSearchCommitListener | null} */
let listener = null;

/** @param {ChatSearchCommitListener | null} next @returns {() => void} uninstall (only if still the installed one) */
export function setChatSearchCommitListener(next) {
  listener = next;
  return () => { if (listener === next) listener = null; };
}

/**
 * Every history operation (append, including an empty `appended` and a `recovered` replay, copy, delete, ...) enqueues
 * its chat. The copy target is the event's `chatId`; the source chat is unchanged by a copy.
 * @param {Record<string, any>} event
 */
export function noteChatHistoryCommitted(event) {
  const chatId = String(event?.chatId || '');
  if (!chatId || !listener?.onHistoryCommitted) return;
  try { listener.onHistoryCommitted(chatId, event); } catch { /* Indexing never affects the committed write. */ }
}

/** @param {unknown} chatId */
export function noteChatMetaChanged(chatId) {
  const id = String(chatId || '');
  if (!id || !listener?.onChatMetaChanged) return;
  try { listener.onChatMetaChanged(id); } catch { /* Indexing never affects the committed write. */ }
}
