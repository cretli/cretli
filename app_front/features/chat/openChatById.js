/**
 * Opens a chat known only by its id (task, delegation, notification and report links).
 * Such a chat may be archived and therefore absent from the runtime list; selecting a
 * missing row would silently leave the previous chat on screen.
 *
 * @param {{
 *   getChats: () => Array<{ id?: string }>,
 *   getActiveChatId: () => string | null | undefined,
 *   adoptArchived: (chatId: string) => unknown,
 *   refreshArchive: () => Promise<unknown> | undefined,
 *   loadLiveChats: (chatId: string) => Promise<unknown>,
 *   onMissing: (chatId: string) => void,
 * }} deps
 */
export function createChatByIdOpener(deps) {
  let latestRequest = 0;

  /** @param {string} chatId */
  const isListed = (chatId) => deps.getChats().some((chat) => chat?.id === chatId);

  /** @param {string} chatId */
  async function load(chatId) {
    // A failed fetch only means the next source gets its turn.
    await Promise.resolve(deps.refreshArchive()).catch(() => {});
    if (isListed(chatId) || deps.adoptArchived(chatId)) return;
    await deps.loadLiveChats(chatId).catch(() => {});
  }

  /**
   * `select` runs synchronously when the row is already known.
   *
   * @param {string} chatId
   * @param {() => void} select
   * @returns {boolean | Promise<boolean>} false when the chat could not be opened
   */
  return function openChatById(chatId, select) {
    const request = ++latestRequest;
    if (isListed(chatId) || deps.adoptArchived(chatId)) {
      select();
      return true;
    }
    const activeBefore = deps.getActiveChatId();
    return load(chatId).then(() => {
      const active = deps.getActiveChatId();
      // Do not steal the view when the user opened something else meanwhile.
      if (request !== latestRequest || (active !== activeBefore && active !== chatId)) return false;
      if (!isListed(chatId)) {
        deps.onMissing(chatId);
        return false;
      }
      select();
      return true;
    });
  };
}
