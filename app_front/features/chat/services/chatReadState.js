/**
 * Creates the in-place read-state patcher shared by live chat-list updates.
 * @param {{ getChats: () => Array<any>, persistChatListBootCache: () => void }} deps
 */
export function createChatReadStatePatcher({ getChats, persistChatListBootCache }) {
  /**
   * Applies one `chatsChanged` reason:'read' frame in place. The sidebar row repaint is the
   * caller's job (a status refresh), so no list render happens here.
   *
   * @param {string} chatId
   * @param {string} lastFinishedAt
   * @param {string} lastSeenAt
   * @param {string} [autoArchivePostponedAt] omitted by an older server frame: left as it is
   * @param {string} [lastPromptAt] omitted by an older server frame: left as it is
   * @returns {boolean} false when this client has no such row, so the caller reloads the list
   */
  return function patchChatReadState(chatId, lastFinishedAt, lastSeenAt, autoArchivePostponedAt, lastPromptAt) {
    const id = typeof chatId === 'string' ? chatId.trim() : '';
    if (!id) return false;
    const chat = getChats().find((entry) => entry?.id === id);
    if (!chat) return false;
    if (lastFinishedAt) chat.lastFinishedAt = lastFinishedAt;
    else delete chat.lastFinishedAt;
    if (lastSeenAt) chat.lastSeenAt = lastSeenAt;
    else delete chat.lastSeenAt;
    if (typeof autoArchivePostponedAt === 'string') {
      if (autoArchivePostponedAt) chat.autoArchivePostponedAt = autoArchivePostponedAt;
      else delete chat.autoArchivePostponedAt;
    }
    if (typeof lastPromptAt === 'string') {
      if (lastPromptAt) chat.lastPromptAt = lastPromptAt;
      else delete chat.lastPromptAt;
    }
    persistChatListBootCache();
    return true;
  };
}
