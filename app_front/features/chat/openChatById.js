/**
 * A load that joins a list request already on its way can answer without a chat created
 * after that request left; the next load then waits for the newer one.
 *
 * @param {() => Promise<unknown>} loadLiveChats
 * @param {() => boolean} isListed
 */
async function loadUntilListed(loadLiveChats, isListed) {
  for (let attempt = 0; attempt < 2 && !isListed(); attempt += 1) await loadLiveChats();
}

/**
 * Opens a chat known only by its id (task, delegation, notification and report links).
 * Such a chat may be archived and therefore absent from the runtime list; selecting a
 * missing row would silently leave the previous chat on screen.
 *
 * @param {{
 *   getChats: () => Array<{ id?: string }>,
 *   getActiveChatId: () => string | null | undefined,
 *   adoptArchived: (chatId: string) => unknown,
 *   loadById: (chatId: string) => Promise<'missing' | 'found'>,
 *   loadLiveChats: () => Promise<unknown>,
 *   onMissing: (chatId: string) => void,
 * }} deps `loadLiveChats` must not select a chat: the user may have opened another one
 */
export function createChatByIdOpener(deps) {
  let latestRequest = 0;

  /** @param {string} chatId */
  const isListed = (chatId) => deps.getChats().some((chat) => chat?.id === chatId);

  /** @param {string} chatId */
  async function load(chatId) {
    // An archived row joins the list here. A failed read only means the next source gets its turn.
    const answer = await deps.loadById(chatId).catch(() => 'failed');
    if (answer === 'missing' || isListed(chatId)) return;
    await loadUntilListed(deps.loadLiveChats, () => isListed(chatId)).catch(() => {});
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

/**
 * Opens the chat the widget's host page asks for. A newer request wins over a slower older
 * one, and a chat that does not exist leaves the current one on screen.
 *
 * @param {{
 *   isListed: (chatId: string) => boolean,
 *   getActiveChatId: () => string | null | undefined,
 *   getSelectionCount: () => number,
 *   loadHostPageChats: () => Promise<unknown>,
 *   loadById: (chatId: string) => Promise<'missing' | 'found'>,
 *   loadLiveChats: () => Promise<unknown>,
 *   select: (chatId: string) => void,
 *   getRequested: () => string | null,
 *   clearRequested: () => void,
 * }} deps the loads must not select a chat; `getSelectionCount` grows with every chat opened on
 *   screen, but not when a list load restores the last active id; `getRequested` is the chat the host asked for and
 *   did not get yet
 */
export function createWidgetHostChatOpener(deps) {
  let latestRequest = 0;
  /** @type {Promise<void> | null} */
  let opening = null;
  // Counts host requests that decided the view, so a sync can tell one that finished meanwhile.
  let decisions = 0;

  /**
   * @param {string} chatId
   * @param {number} request
   * @returns {Promise<void>}
   */
  async function findAndSelect(chatId, request) {
    const selectionsBefore = deps.getSelectionCount();
    await deps.loadHostPageChats();
    if (!deps.isListed(chatId)) {
      const answer = await deps.loadById(chatId).catch(() => 'failed');
      if (answer !== 'missing') await loadUntilListed(deps.loadLiveChats, () => deps.isListed(chatId)).catch(() => {});
    }
    if (request !== latestRequest) return;
    deps.clearRequested();
    const choseAnother = deps.getSelectionCount() !== selectionsBefore && deps.getActiveChatId() !== chatId;
    if (!choseAnother && !deps.isListed(chatId)) return;
    decisions += 1;
    if (!choseAnother) deps.select(chatId);
  }

  /** @param {string} chatId */
  async function open(chatId) {
    const request = ++latestRequest;
    const run = findAndSelect(chatId, request).finally(() => {
      if (request === latestRequest) opening = null;
    });
    opening = run;
    await run;
  }

  /**
   * For code about to choose a chat by itself: the host's request goes first. A running request
   * is only awaited, because it alone knows whether the user chose something else meanwhile.
   *
   * @param {number} since `decisionCount()` from the moment the caller started
   * @returns {Promise<boolean>} true when the host decided the view, false when the caller may choose
   */
  async function settleRequested(since) {
    for (let chatId = deps.getRequested(); chatId; chatId = deps.getRequested()) {
      if (opening) {
        await opening.catch(() => {});
        continue;
      }
      if (!deps.isListed(chatId)) await deps.loadLiveChats().catch(() => {});
      if (deps.getRequested() !== chatId) continue;
      if (opening) continue;
      deps.clearRequested();
      if (!deps.isListed(chatId)) break;
      decisions += 1;
      deps.select(chatId);
    }
    return decisions !== since;
  }

  return { open, settleRequested, decisionCount: () => decisions };
}

/**
 * Restores the chat named in the page address (start, back and forward). At start the list is
 * not loaded yet, and its first load opens the last used chat, so only a chat the user picked
 * meanwhile keeps the view.
 *
 * @param {{
 *   isListed: (chatId: string) => boolean,
 *   isUnconfirmed: (chatId: string) => boolean,
 *   getActiveChatId: () => string | null | undefined,
 *   getUserSelectionCount: () => number,
 *   loadList: () => Promise<unknown>,
 *   loadById: (chatId: string) => Promise<'missing' | 'found'>,
 *   loadLiveChats: () => Promise<unknown>,
 *   select: (chatId: string) => void,
 * }} deps `isUnconfirmed` is a row of the saved start list; the first load drops it when the chat is
 *   archived. An archive row found by an earlier sidebar search is not used: it may be deleted by now.
 *   `loadList` must not name a preferred chat: that choice belongs here
 */
export function createRouteChatOpener(deps) {
  let latestRequest = 0;
  /**
   * @param {string} chatId
   * @param {() => boolean} [isCurrentRoute] false once the page address moved on
   * @returns {Promise<'opened' | 'missing' | 'skipped'>} `missing` only when the server says so
   */
  return async function openFromRoute(chatId, isCurrentRoute = () => true) {
    const request = ++latestRequest;
    const selectionsBefore = deps.getUserSelectionCount();
    const isWanted = () => request === latestRequest && isCurrentRoute() && deps.getUserSelectionCount() === selectionsBefore;
    if (!isWanted()) return 'skipped';
    const shownFromCache = deps.isListed(chatId);
    if (shownFromCache) {
      deps.select(chatId);
      if (!deps.isUnconfirmed(chatId)) return 'opened';
    }
    let answer = 'found';
    await deps.loadList().catch(() => {});
    if (isWanted() && (!deps.isListed(chatId) || deps.isUnconfirmed(chatId))) {
      answer = await deps.loadById(chatId).catch(() => 'failed');
      if (answer === 'found') await loadUntilListed(deps.loadLiveChats, () => deps.isListed(chatId)).catch(() => {});
    }
    if (!isWanted()) return 'skipped';
    // A saved row may still be listed when only the list load failed.
    if (answer === 'missing') return 'missing';
    if (deps.isListed(chatId)) {
      if (!shownFromCache || deps.getActiveChatId() !== chatId) deps.select(chatId);
      return 'opened';
    }
    return 'skipped';
  };
}
