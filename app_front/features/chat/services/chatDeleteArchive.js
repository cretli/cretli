/** Chat delete/archive confirmation flows and restore. */
import { isLocalChatId } from '../chatOutboxSend.js';
import { discardLocalChat } from './chatLocalCreate.js';
import { t, getCurrentLang } from '../../../i18n/index.js';
import { chats, chatRuntime } from '../state/chatRuntimeState.js';
import { hasActiveAgentRun, hasLiveHarnessWork } from '../chatStatusMeta.js';
import { shouldSkipChatDeleteConfirm } from '../chatDeleteConfirm.js';
import { closeChatSettingsModal } from '../views/chatSettingsModal.js';
import { initModal } from '../../../lib/modal.js';
import { findRecentLiveSelectableChatId, isLiveSelectableChat, markForkSubtreeArchived, resolveArchiveSwitchId as resolveArchiveSwitchTargetId, isChatArchived, isForkSubtreeBusy, collectForkSubtreeIds } from '../../../../lib/chat-tree.js';
import { completionCheckWaitMs } from './chatCompletionCheck.js';
import { countArchiveSubtree, buildArchiveConfirmMessage } from '../chatArchiveConfirm.js';
import { runChatArchiveCountdown } from '../chatArchiveCountdown.js';
import * as api from '../../../core/api/index.js';
import { refreshRelatedChatHistoryLinks } from './harnessSwitch.js';
import { isReadOnlyOptionalPluginChat, resolvePersistedLocalChatUnavailableMessage } from '../persistedLocalChatState.js';
import { isWatcherPinnedChat } from '../watcherPinnedChat.js';
import { isOperatorChat, operatorChatActions } from '../operatorChat.js';
import { closeChatListModal, renderChatList } from './chatSidebarState.js';
import { closeChat } from './chatLifecycle.js';
import { chatListExplicitReloadGuard } from './chatHistorySync.js';
import { loadChatsFromServer, selectChat } from './chatSelection.js';
import { restoreChatAndResend } from '../chatArchivedSend.js';
import { showChoiceDialog } from '../../../lib/choiceDialog.js';
import { chatShell } from '../state/chatShellState.js';
import { chatHost } from './chatHost.js';
import { getChatsForCurrentWorkspace } from './chatWorkspaceContext.js';
import { chatArchiveBatch } from '../chatArchiveBatch.js';
import { chatArchivePaging } from './chatArchivePaging.js';
import { crAlert, crConfirm } from '../../../lib/crDialogs.js';
import { formatScheduledLong, scheduledWakeupForChat } from '../../wakeups/scheduledChats.js';
import { findNextSidebarChatId } from '../../sidebar/sidebarArchiveNeighbor.js';

const archiveReloadIds = new Set();

/** Nearest scheduled wake-up in the subtree that archiving this chat would hide. */
function scheduledWakeupInSubtree(chatId) {
  return [...collectForkSubtreeIds(chats, chatId)]
    .filter((id) => !isChatArchived(chats.find((entry) => entry.id === id)))
    .map(scheduledWakeupForChat)
    .filter(Boolean)
    .sort((a, b) => (a.dueAt || '9999').localeCompare(b.dueAt || '9999'))[0] || null;
}

function scheduleArchiveReload(chatIds) {
  for (const id of chatIds) archiveReloadIds.add(id);
  chatArchiveBatch.scheduleReload(async () => {
    const ids = [...archiveReloadIds];
    archiveReloadIds.clear();
    chatListExplicitReloadGuard.begin(ids);
    try {
      // A live load: rows already marked archived stay in RAM, open sections re-read one page.
      await loadChatsFromServer({ forceRefresh: true, skipAutoSelect: true });
      await chatArchivePaging.refreshOpen();
    } finally {
      chatListExplicitReloadGuard.end(ids);
    }
  });
}

/**
 * Archive/delete fallback: stay in the workspace the operator is looking at when
 * a chat there can take over; only reach into other workspaces when none can.
 *
 * @param {{ requestedId?: string, archivedIds: Set<string>, activeChatId: string }} input
 * @returns {string}
 */
function resolveArchiveFallbackId({ requestedId, archivedIds, activeChatId }) {
  const resolve = (list) => resolveArchiveSwitchTargetId({ chats: list, requestedId, archivedIds, activeChatId });
  // An explicit target from the caller always wins.
  const requested = String(requestedId || '').trim();
  if (requested && resolveArchiveSwitchTargetId({ chats, requestedId: requested, archivedIds, activeChatId: '' }) === requested) return requested;
  let local = [];
  try {
    local = getChatsForCurrentWorkspace() || [];
  } catch {
    local = [];
  }
  return (local.length ? resolve(local) : '') || resolve(chats);
}

/**
 * The chat that follows `chatId` in the sidebar tree and can be opened now.
 *
 * @param {string} chatId
 * @param {Set<string>} removedIds
 * @returns {string}
 */
function nextSidebarChatId(chatId, removedIds) {
  try {
    return findNextSidebarChatId(chatId, removedIds, (id) => isLiveSelectableChat(chats.find((entry) => entry.id === id)));
  } catch {
    return '';
  }
}

export function closeChatDeleteConfirmModal() {
  chatShell.pendingDeleteChatId = null;
  chatShell.chatDeleteConfirmModalApi?.close();
}

export function syncChatDeleteConfirmModal(isAgentWorking) {
  const headingEl = document.getElementById('chat-delete-confirm-heading');
  const warningEl = document.getElementById('chat-delete-confirm-agent-warning');
  const skipBtn = document.getElementById('chat-delete-confirm-delete-skip');
  if (headingEl) {
    headingEl.textContent = isAgentWorking
      ? t('chat.deleteConfirmBusyTitle')
      : t('chat.deleteConfirmTitle');
  }
  if (warningEl) warningEl.hidden = !isAgentWorking;
  if (skipBtn) skipBtn.hidden = isAgentWorking;
}

/**
 * Ask to delete a chat. Skip-confirm is ignored while the agent is working,
 * unless skipConfirm is passed explicitly (voice / programmatic delete).
 *
 * @param {string} chatId
 * @param {{ skipConfirm?: boolean, forceConfirm?: boolean, preserveListOpen?: boolean, title?: string }} [options]
 */
export function requestDeleteChat(chatId, options = {}) {
  if (!chatId) return;
  if (isLocalChatId(chatId)) {
    void discardLocalChat(chatId);
    return;
  }
  const chat = chats.find((c) => c.id === chatId);
  const isAgentWorking = hasActiveAgentRun(chat);
  const skipConfirm = shouldSkipChatDeleteConfirm({
    skipConfirm: options.skipConfirm === true,
    forceConfirm: options.forceConfirm === true,
    skipPreference: chatHost.getSkipChatDeleteConfirm(),
    isAgentWorking,
  });
  const preserveListOpen = options.preserveListOpen === true;
  if (skipConfirm) {
    if (!preserveListOpen) closeChatSettingsModal();
    if (!preserveListOpen) closeChatListModal();
    closeChat(chatId);
    return;
  }
  const title =
    (typeof options.title === 'string' && options.title.trim()) ||
    chat?.title ||
    chatId;
  chatShell.pendingDeleteChatId = chatId;
  const titleEl = document.getElementById('chat-delete-confirm-chat-title');
  if (titleEl) titleEl.textContent = title;
  syncChatDeleteConfirmModal(isAgentWorking);
  if (!preserveListOpen) closeChatSettingsModal();
  if (!preserveListOpen) closeChatListModal();
  openChatDeleteConfirmModal();
}

export function openChatDeleteConfirmModal() {
  if (!chatShell.chatDeleteConfirmModalApi) {
    const modalEl = document.getElementById('chat-delete-confirm-modal');
    if (modalEl) {
      chatShell.chatDeleteConfirmModalApi = initModal(modalEl, {
        backdropSelector: '.chat-settings-backdrop',
      });
    }
  }
  chatShell.chatDeleteConfirmModalApi?.open();
  const modalEl = document.getElementById('chat-delete-confirm-modal');
  if (modalEl) modalEl.hidden = false;
}

export function confirmDeleteChat(skipNextPrompt) {
  const chatId = chatShell.pendingDeleteChatId;
  if (!chatId) {
    chatShell.chatDeleteConfirmModalApi?.close();
    return;
  }
  if (skipNextPrompt) chatHost.setSkipChatDeleteConfirm(true);
  closeChatDeleteConfirmModal();
  closeChat(chatId);
}

/** Takes over when the open chat goes away: next in the sidebar tree, else the most recent one. */
export function findLastVisibleChatId(excludeChatId = '') {
  return nextSidebarChatId(excludeChatId, new Set([excludeChatId]))
    || findRecentLiveSelectableChatId(chats, excludeChatId);
}

export function openChatArchiveConfirmModal() {
  if (!chatShell.chatArchiveConfirmModalApi) {
    const modalEl = document.getElementById('chat-archive-confirm-modal');
    if (modalEl) {
      chatShell.chatArchiveConfirmModalApi = initModal(modalEl, {
        backdropSelector: '.chat-settings-backdrop',
      });
    }
  }
  chatShell.chatArchiveConfirmModalApi?.open();
  const modalEl = document.getElementById('chat-archive-confirm-modal');
  if (modalEl) modalEl.hidden = false;
}

/**
 * Close the confirm and settle its pending promise. `confirmed` runs the actual
 * archive; anything else resolves false. The "don't ask again" checkbox is only
 * honored when the user confirms, so closing without archiving never persists it.
 *
 * @param {boolean} confirmed
 */
export function settleArchiveConfirm(confirmed) {
  const pending = chatShell.pendingArchiveConfirm;
  if (!pending) {
    chatShell.chatArchiveConfirmModalApi?.close();
    return;
  }
  chatShell.pendingArchiveConfirm = null;
  chatShell.chatArchiveConfirmModalApi?.close();
  if (!confirmed) {
    pending.resolve(false);
    return;
  }
  const skipEl = document.getElementById('chat-archive-confirm-dont-ask');
  if (skipEl?.checked) chatHost.setSkipChatArchiveConfirm(true);
  void requestArchiveChat(pending.chatId, pending.options).then(
    (ok) => pending.resolve(ok === true),
    () => pending.resolve(false),
  );
}

/**
 * User-facing archive entry point: shows the cascade confirm (with a
 * "don't ask again" checkbox) unless the preference already opts out, then
 * delegates to {@link requestArchiveChat}. Programmatic/internal callers keep
 * using `requestArchiveChat` directly so they never open a modal.
 *
 * With `countdownPane` a cancellable countdown in that chat pane replaces both the
 * confirm and the undo toast, regardless of the "don't ask again" preference.
 *
 * @param {string} chatId
 * @param {{ switchToChatId?: string, preserveListOpen?: boolean, countdownPane?: HTMLElement }} [options]
 * @returns {Promise<boolean>}
 */
export function requestArchiveChatConfirmed(chatId, options = {}) {
  const id = String(chatId || '').trim();
  if (!id || isLocalChatId(id)) return Promise.resolve(false);
  if (!operatorChatActions(chats.find((c) => c.id === id)).archive) return Promise.resolve(false);
  const { countdownPane, ...archiveOptions } = options;
  // requestArchiveChat asks about the wake-up itself; one question is enough.
  if (scheduledWakeupInSubtree(id)) return requestArchiveChat(id, archiveOptions);
  if (countdownPane) {
    return runChatArchiveCountdown({
      pane: countdownPane,
      title: String(chats.find((c) => c.id === id)?.title || '').trim() || id,
      subchats: countArchiveSubtree(chats, id).subchats,
      t,
    }).then((elapsed) => {
      // The chat may have been deleted (here or on another device) while the bar was running.
      if (!elapsed || !chats.some((c) => c.id === id)) return false;
      return requestArchiveChat(id, { ...archiveOptions, undoToast: false });
    });
  }
  if (chatHost.getSkipChatArchiveConfirm()) return requestArchiveChat(id, options);
  if (chatShell.pendingArchiveConfirm) {
    const previous = chatShell.pendingArchiveConfirm;
    chatShell.pendingArchiveConfirm = null;
    previous.resolve(false);
  }
  return new Promise((resolve) => {
    chatShell.pendingArchiveConfirm = { chatId: id, options, resolve };
    const { total, subchats } = countArchiveSubtree(chats, id);
    const messageEl = document.getElementById('chat-archive-confirm-message');
    if (messageEl) {
      messageEl.textContent = buildArchiveConfirmMessage(total, subchats, t, getCurrentLang());
    }
    const skipEl = document.getElementById('chat-archive-confirm-dont-ask');
    if (skipEl) skipEl.checked = false;
    openChatArchiveConfirmModal();
  });
}

export async function requestArchiveChat(chatId, options = {}) {
  if (!chatId || isLocalChatId(chatId)) return false;
  // The operator thread is pinned: no archive from any entry point (the server answers 409 as well).
  if (!operatorChatActions(chats.find((c) => c.id === chatId)).archive) return false;
  if (isChatArchived(chats.find((c) => c.id === chatId))) return false;
  const wakeup = scheduledWakeupInSubtree(chatId);
  if (wakeup) {
    const when = formatScheduledLong(wakeup.dueAt, getCurrentLang()) || t('scheduled.onCondition');
    const confirmed = await crConfirm(t('scheduled.archiveWarning', { when, title: wakeup.title }), {
      heading: t('scheduled.archiveWarningHeading'),
      confirmLabel: t('scheduled.archiveAnyway'),
      danger: true,
    });
    if (!confirmed) return false;
  }
  const settleBatch = chatArchiveBatch.begin();
  const suppressListReloadChatId = String(chatId).trim();
  chatListExplicitReloadGuard.begin([suppressListReloadChatId]);
  try {
    return await requestArchiveChatInner(chatId, options);
  } finally {
    chatListExplicitReloadGuard.end([suppressListReloadChatId]);
    settleBatch();
  }
}

export async function requestArchiveChatInner(chatId, options) {
  const archivedRow = chats.find((entry) => entry.id === chatId);
  const relatedParentIds = [
    String(archivedRow?.forkParentChatId || '').trim(),
    String(archivedRow?.delegationParentChatId || '').trim(),
  ].filter(Boolean);
  // Optimistic hide: the row leaves the live tree at click time instead of after the
  // PATCH round trip. Only the archivedAt stamp moves here; the runtime teardown below
  // waits for the server, and a refusal restores the previous stamps.
  const optimisticStamp = new Date().toISOString();
  const previousStamps = new Map(
    chats
      .filter((entry) => entry && !entry.archivedAt)
      .map((entry) => [entry.id, entry.archivedAt])
  );
  const optimisticIds = markForkSubtreeArchived(chats, chatId, optimisticStamp);
  // Read the sidebar before the row disappears: the next chat to open is the
  // one the operator sees below it, with the current filters applied.
  const sidebarNeighborId = nextSidebarChatId(chatId, new Set(optimisticIds));
  renderChatList();
  const rollbackOptimistic = () => {
    for (const id of optimisticIds) {
      const row = chats.find((entry) => entry.id === id);
      if (row?.archivedAt === optimisticStamp && previousStamps.has(id)) {
        if (previousStamps.get(id) === undefined) delete row.archivedAt;
        else row.archivedAt = previousStamps.get(id);
      }
    }
    renderChatList();
  };
  let data = null;
  try {
    data = await api.archiveChat(chatId, true);
  } catch {
    data = null;
  }
  if (!data?.ok) {
    rollbackOptimistic();
    scheduleArchiveReload(optimisticIds);
    const message = data?.code === 'CHAT_ARCHIVE_BUSY'
      ? t('chat.archiveBusy')
      : (data?.error || t('chat.archiveFailed'));
    void crAlert(message);
    return false;
  }
  const stamp = typeof data?.chat?.archivedAt === 'string' && data.chat.archivedAt.trim()
    ? data.chat.archivedAt.trim() : optimisticStamp;
  const finished = finishArchivedChat(chatId, stamp, { ...options, optimistic: true, sidebarNeighborId }, relatedParentIds);
  // Offer a quick undo: an accidental archive (e.g. a swipe) must be reversible.
  if (options.undoToast !== false && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cretli:toast', {
      detail: {
        message: t('chat.archivedToast', { title: String(archivedRow?.title || '').trim() || chatId }),
        actionLabel: t('chat.archivedUndo'),
        onAction: () => {
          // An undo means the archive was unintended, so bring the confirm back.
          chatHost.setSkipChatArchiveConfirm(false);
          void requestRestoreChat(chatId);
        },
        durationMs: 8000,
      },
    }));
  }
  return finished;
}

export function finishArchivedChat(chatId, stamp = new Date().toISOString(), options = {}, relatedParentIds) {
  const row = chats.find((entry) => entry.id === chatId);
  relatedParentIds ||= [row?.forkParentChatId, row?.delegationParentChatId].filter(Boolean);
  const archivedIds = new Set(markForkSubtreeArchived(chats, chatId, stamp));
  archivedIds.add(String(chatId).trim());
  const activeWasArchived = archivedIds.has(chatRuntime.activeChatId);
  const explicitTarget = String(options.switchToChatId || '').trim();
  // Callers that archived through another endpoint bring no neighbor, and the one read
  // at click time may have been archived since.
  const captured = String(options.sidebarNeighborId || '').trim();
  const neighborId = captured && isLiveSelectableChat(chats.find((entry) => entry.id === captured))
    ? captured : nextSidebarChatId(chatId, archivedIds);
  const switchToChatId = resolveArchiveFallbackId({
    // Without an explicit target the sidebar neighbor of the archived active chat wins.
    requestedId: explicitTarget || (activeWasArchived ? neighborId : ''),
    archivedIds,
    activeChatId: chatRuntime.activeChatId,
  });
  // closeChat stays the single teardown entry point, but `keepRow` makes it close
  // runtime/presence/local data only; one explicit close per archived id, one render.
  for (const id of archivedIds) {
    closeChat(id, {
      skipApiDelete: true,
      keepRow: true,
      switchToChatId,
      byUser: true,
      render: false,
    });
  }
  if (!options.optimistic) renderChatList();
  if ((activeWasArchived || options.switchToChatId) && switchToChatId && chatRuntime.activeChatId !== switchToChatId
    && chats.some((entry) => entry.id === switchToChatId && !entry.archivedAt)) {
    // Automatic fallback: an operator-equivalent switch, never a link conflict.
    selectChat(switchToChatId, { byUser: true });
  }
  scheduleArchiveReload(archivedIds);
  relatedParentIds.forEach((id) => {
    refreshRelatedChatHistoryLinks(chats.find((entry) => entry.id === id));
  });
  return true;
}

/**
 * Archive a whole sidebar "settled subchats" group in one pass: one local
 * subtree update and one reload instead of one `closeChat` per child. The caller
 * confirms with the user first. Partial API failures leave the failed rows live
 * and stamp only the subtrees whose PATCH succeeded.
 *
 * @param {string[]} chatIds
 * @param {{ switchToChatId?: string }} [options]
 * @returns {Promise<{ ok: boolean, archived: number, failed: number }>}
 */
export async function requestArchiveSettledChats(chatIds, options = {}) {
  const ids = [...new Set(
    (Array.isArray(chatIds) ? chatIds : [])
      .map((id) => String(id || '').trim())
      .filter(Boolean)
      // A bulk tidy-up keeps chats that a scheduled wake-up still has to reach.
      .filter((id) => !scheduledWakeupInSubtree(id))
  )];
  if (!ids.length) return { ok: true, archived: 0, failed: 0 };
  const settleBatch = chatArchiveBatch.begin();
  chatListExplicitReloadGuard.begin(ids);
  try {
    return await requestArchiveSettledChatsInner(ids, options);
  } finally {
    chatListExplicitReloadGuard.end(ids);
    settleBatch();
  }
}

export async function requestArchiveSettledChatsInner(ids, options) {
  const archivedSet = new Set(ids);
  const fallbackStamp = new Date().toISOString();
  const relatedParentIds = new Set();
  const archivedIds = new Set();
  let failed = 0;
  for (const id of ids) {
    const row = chats.find((entry) => entry.id === id);
    for (const parent of [row?.forkParentChatId, row?.delegationParentChatId]) {
      const parentId = String(parent || '').trim();
      if (parentId && !archivedSet.has(parentId)) relatedParentIds.add(parentId);
    }
    let data = null;
    try {
      data = await api.archiveChat(id, true);
    } catch {
      data = null;
    }
    if (!data?.ok) {
      failed += 1;
      continue;
    }
    const stamp = typeof data?.chat?.archivedAt === 'string' && data.chat.archivedAt.trim()
      ? data.chat.archivedAt.trim()
      : fallbackStamp;
    markForkSubtreeArchived(chats, id, stamp).forEach((markedId) => archivedIds.add(markedId));
    archivedIds.add(id);
  }
  // One local update for the whole successful group: fallback and lifecycle are
  // computed once, after every archived subtree is stamped.
  const activeWasArchived = archivedIds.has(chatRuntime.activeChatId);
  const switchToChatId = resolveArchiveFallbackId({
    requestedId: options.switchToChatId
      || (activeWasArchived ? nextSidebarChatId(chatRuntime.activeChatId, archivedIds) : ''),
    archivedIds,
    activeChatId: chatRuntime.activeChatId,
  });
  for (const id of archivedIds) {
    closeChat(id, {
      skipApiDelete: true,
      keepRow: true,
      switchToChatId,
      byUser: true,
      render: false,
    });
  }
  renderChatList();
  scheduleArchiveReload(ids);
  if ((activeWasArchived || options.switchToChatId) && switchToChatId && chatRuntime.activeChatId !== switchToChatId
    && chats.some((entry) => entry.id === switchToChatId && !entry.archivedAt)) {
    // Automatic fallback: an operator-equivalent switch, never a link conflict.
    selectChat(switchToChatId, { byUser: true });
  }
  relatedParentIds.forEach((id) => {
    refreshRelatedChatHistoryLinks(chats.find((entry) => entry.id === id));
  });
  return { ok: failed === 0, archived: ids.length - failed, failed };
}

/**
 * Send pressed in an archived chat: offer to restore it, then resend the kept draft.
 * @param {any} chat
 */
export function promptRestoreArchivedChat(chat) {
  return restoreChatAndResend(chat, {
    confirmRestore: async () => {
      const choice = await showChoiceDialog({
        heading: t('chat.restoreToSendTitle'),
        body: t('chat.restoreToSendBody'),
        options: [{ value: 'restore', label: t('chat.restoreToSendConfirm'), variant: 'primary' }],
        cancelLabel: t('chat.cancel'),
      });
      return choice === 'restore';
    },
    restoreChat: requestRestoreChat,
    ensureConnection: (target) => chatHost.ensureChatConnection(target),
  });
}

/**
 * Keep the composer in step when archive state changes on another client.
 * @param {object | null | undefined} chat
 * @returns {void}
 */
export function syncArchivedChatSendUi(chat) {
  const sendBar = chat?.pane?._sendBar;
  if (!sendBar) return;
  const archived = isChatArchived(chat);
  // A chat of a switched-off plugin keeps its history but cannot send.
  const pluginOff = isReadOnlyOptionalPluginChat(chat);
  // An archived chat stays editable: Send offers to restore it.
  sendBar.setReadOnly(pluginOff);
  sendBar.setPlaceholder(archived ? t('chat.archivedSendHint')
    : pluginOff ? resolvePersistedLocalChatUnavailableMessage(chat, t)
    : (isOperatorChat(chat) ? t('operatorChat.placeholder') : isWatcherPinnedChat(chat) ? t('watcherPinned.placeholder') : t('chat.commandPlaceholder')));
}

export function syncArchiveMenuUi(chat = null) {
  syncArchivedChatSendUi(chat);
  const btn = document.getElementById('chat-archive-menu-btn');
  if (!btn) return;
  const archived = Boolean(String(chat?.archivedAt || '').trim());
  const blocked = !archived && isForkSubtreeBusy(chats, chat?.id, hasLiveHarnessWork);
  const check = /** @type {HTMLButtonElement | null} */ (document.getElementById('chat-check-archive-menu-btn'));
  if (check) {
    check.hidden = !chat || archived || !operatorChatActions(chat).archive;
    // Stays clickable: the server refusal costs no model call and names the exact gate.
    // The dimmed state and tooltip only warn ahead of time.
    const family = chat ? collectForkSubtreeIds(chats, chat.id) : new Set();
    const waitMs = Math.max(0, ...chats.filter((entry) => family.has(entry.id)).map((entry) => completionCheckWaitMs(entry)));
    const hint = blocked ? t('settings.archivistCheckUnavailableRunning')
      : waitMs > 0 ? t('settings.archivistCheckUnavailableRecent', { minutes: Math.ceil(waitMs / 60000) }) : '';
    const label = t('settings.archivistCheckArchive');
    check.classList.toggle('chat-toolbar-actions-item--unavailable', Boolean(hint));
    check.setAttribute('aria-disabled', String(Boolean(hint)));
    check.title = hint ? `${label} — ${hint}` : label;
  }
  const key = archived ? 'chat.restore' : (blocked ? 'chat.archiveBusy' : 'chat.archive');
  const label = t(key);
  btn.disabled = blocked;
  // Pinned operator thread: the archive control is not offered at all.
  btn.hidden = !operatorChatActions(chat).archive;
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('data-i18n-title', key);
  btn.setAttribute('data-i18n-aria', key);
  const labelEl = btn.querySelector('.chat-toolbar-action-label');
  if (labelEl) {
    labelEl.setAttribute('data-i18n', key);
    labelEl.textContent = label;
  }
  const icon = btn.querySelector('.mdi');
  if (!icon) return;
  icon.classList.toggle('mdi-archive-arrow-down-outline', !archived);
  icon.classList.toggle('mdi-archive-arrow-up-outline', archived);
}

export async function requestRestoreChat(chatId) {
  if (!chatId) return false;
  const suppressListReloadChatId = String(chatId).trim();
  chatListExplicitReloadGuard.begin([suppressListReloadChatId]);
  try {
    let data = null;
    try {
      data = await api.archiveChat(chatId, false);
    } catch {
      data = null;
    }
    if (!data?.ok) {
      void crAlert(data?.error || t('chat.restoreFailed'));
      return false;
    }
    await loadChatsFromServer({
      forceRefresh: true,
      preferChatId: chatId,
      skipAutoSelect: false,
    });
    await chatArchivePaging.refreshOpen();
    if (chats.some((entry) => entry.id === chatId)) {
      selectChat(chatId, { byUser: true });
    }
    return true;
  } finally {
    chatListExplicitReloadGuard.end([suppressListReloadChatId]);
  }
}
