/**
 * Chats that are being created through the outbox. The temporary row is derived
 * from the stored createChat operation; once the server chat exists it replaces
 * the row, keeping the view, the draft and the scroll position.
 */

import { t } from '../../../i18n/index.js';
import * as api from '../../../core/api/index.js';
import { crAlert, crConfirm } from '../../../lib/crDialogs.js';
import { normalizeSdkMode } from '../../../../lib/sdk/sdk-mode.ts';
import { normalizeSdkUiMode } from '../../../../lib/sdk/sdk-ui-mode.ts';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { ensureChatOutboxStarted, isChatOutboxActive, isLocalChatId, LOCAL_CHAT_PREFIX } from '../chatOutboxSend.js';
import { normalizeNewChatHarness } from './newChatHarnessState.js';
import { notifyWidgetParentPagePinChanged } from './chatWidgetPin.js';
import { mergeCreatedChatRecord, selectNewlyCreatedChat } from './chatCreation.js';
import { renderChatList } from './chatSidebarState.js';
import { notifySidebar } from './chatSidebarHooks.js';
import { chatHost } from './chatHost.js';
import { listChatDraftIds } from '../chatStore.js';
import { readNewChatDraft, writeNewChatDraft } from '../newChatDraft.js';
import { toDictationDraft } from '../../../../lib/voice-dictation-marker.js';

/** The local chat the user was looking at, so a refresh reopens it. */
const OPEN_LOCAL_KEY = 'cretli-chat-outbox-open-local';

function readOpenLocalChat() {
  try {
    return globalThis.sessionStorage?.getItem(OPEN_LOCAL_KEY) || '';
  } catch (_) {
    return '';
  }
}

// Read at load time: the automatic selection after a refresh overwrites it.
let reopenLocalId = readOpenLocalChat();
let subscribed = false;
let running = null;
let rerun = false;
/** Server rows seen in create responses, by chat ID. */
const createdChats = new Map();

/** @param {any} chat the newly selected row */
export function rememberSelectedLocalChat(chat) {
  try {
    if (chat?._localCreate) globalThis.sessionStorage?.setItem(OPEN_LOCAL_KEY, chat.id);
    else globalThis.sessionStorage?.removeItem(OPEN_LOCAL_KEY);
  } catch (_) {
    // Reopening after a refresh is a convenience only.
  }
}

/** Subscribes once and reconciles; a no-op while the flag is off. */
export function startLocalChatSync() {
  if (!isChatOutboxActive()) return;
  const outbox = ensureChatOutboxStarted();
  if (!outbox) return;
  if (!subscribed) {
    subscribed = true;
    outbox.subscribe((event) => {
      // A sign-out on purpose keeps nothing; an expired session gives the text back.
      if (event.lost?.length && (event.type === 'lost' || /401/.test(String(event.reason)))) {
        returnToNewChatDialog(event.lost);
      }
      if (event.type === 'locked') {
        createdChats.clear();
        for (const chat of chats.filter((row) => row._localCreate)) removeLocalRow(chat);
        return;
      }
      if (event.type === 'result') reportRefusedCreate(event.operation);
      if (event.chat?.id) createdChats.set(event.chat.id, event.chat);
      void syncLocalChats();
    });
  }
  void syncLocalChats();
}

/**
 * New chats stored under a session the server no longer accepts were never sent. Their text goes
 * back to the new-chat dialog, after anything already typed there.
 *
 * @param {any[]} operations
 */
function returnToNewChatDialog(operations) {
  const texts = operations
    .map((row) => toDictationDraft(String(row.payload.initialDisplayText || row.payload.initialMessage || '')))
    .filter(Boolean);
  if (!texts.length) return;
  const modal = globalThis.document?.getElementById('chat-new-modal');
  const input = /** @type {HTMLTextAreaElement | null} */ (globalThis.document?.getElementById('chat-new-message-input'));
  if (modal && !modal.hidden && input) {
    input.value = [input.value, ...texts].filter(Boolean).join('\n');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  } else {
    const draft = readNewChatDraft();
    writeNewChatDraft({ ...draft, text: [draft.text, ...texts].filter(Boolean).join('\n') });
  }
  void crAlert(t('chatOutbox.createReturned'));
}

/** A chat created in the background shows its refusal only in its own pane, which is not open. */
function reportRefusedCreate(operation) {
  if (operation?.kind !== 'createChat' || operation.state !== 'rejected') return;
  if (chatRuntime.activeChatId === operation.conversationKey) return;
  const detail = operation.errorCode || t('chat.unknownError');
  void crAlert(t(operation.chatId ? 'chat.newBackgroundStartFailed' : 'chatOutbox.createRefused', { detail }));
}

/** Serialized: a change during a pass runs one more pass. */
export function syncLocalChats() {
  if (running) {
    rerun = true;
    return running;
  }
  running = (async () => {
    do {
      rerun = false;
      await reconcileLocalChats();
    } while (rerun);
  })().catch((error) => {
    if (error?.code !== 'locked' && error?.code !== 'stale-session') {
      console.warn('[chat-outbox] local chats not synced:', error);
    }
  }).finally(() => { running = null; });
  return running;
}

async function reconcileLocalChats() {
  const outbox = ensureChatOutboxStarted();
  if (!outbox) return;
  const rows = (await outbox.list()).filter((row) => row.kind === 'createChat');
  let added = false;
  for (const row of rows) {
    if (!row.chatId) added = ensureLocalRow(row) || added;
  }
  if (added) paintList();
  for (const chat of chats.filter((row) => row._localCreate)) {
    const conversation = await outbox.getConversation(chat.id);
    if (conversation?.chatId) await adoptServerChat(chat, conversation.chatId);
    else if (!conversation) dropDiscardedRow(chat);
  }
  await adoptWithoutLocalRow(outbox, rows);
  // Without a message there is no history entry that would ever prove this one. The
  // operation stays until its temporary row has been replaced.
  for (const row of rows) {
    if (!row.chatId || row.state !== 'accepted' || row.payload.initialMessage) continue;
    if (!chats.some((chat) => chat.id === row.conversationKey)) await outbox.markReconciled(row.operationId);
  }
}

/**
 * The server chat may be known before this tab ever had a temporary row: it was
 * confirmed elsewhere before the first read, possibly with the operation already
 * removed. The stored draft and selection under the temporary ID still move.
 */
async function adoptWithoutLocalRow(outbox, rows) {
  if (outbox.isLocked()) return;
  const reopen = reopenLocalId;
  const ids = new Set([
    ...rows.map((row) => row.conversationKey),
    ...listChatDraftIds(LOCAL_CHAT_PREFIX),
    ...(reopen ? [reopen] : []),
  ]);
  for (const id of ids) {
    if (chats.some((chat) => chat.id === id)) continue;
    const chatId = (await outbox.getConversation(id))?.chatId;
    if (chatId) moveDraft(id, chatId, chatHost.readChatDraft(id));
  }
  if (!reopen) return;
  reopenLocalId = '';
  if (chats.some((chat) => chat.id === reopen)) {
    selectNewlyCreatedChat(reopen);
    return;
  }
  const chatId = (await outbox.getConversation(reopen))?.chatId;
  const source = chatId ? await findServerChat(chatId) : null;
  if (!source) return;
  insertServerChat(source, chatId);
  paintList();
  selectNewlyCreatedChat(chatId);
}

/**
 * Appends the temporary draft to the server chat's one. Another tab may already
 * have moved an earlier version of the same text, which is not repeated.
 */
function moveDraft(localId, chatId, draft) {
  chatHost.writeChatDraft(localId, '');
  if (!draft) return;
  const current = chatHost.readChatDraft(chatId);
  let merged = draft;
  if (current && !draft.startsWith(current)) {
    merged = current.endsWith(draft) ? current : `${current}\n${draft}`;
  }
  chatHost.writeChatDraft(chatId, merged);
  const openInput = chats.find((row) => row.id === chatId)?.pane?._sendBar?.input;
  if (openInput) openInput.value = merged;
}

/** @returns {Record<string, any>} the runtime row of the server chat */
function insertServerChat(source, chatId, transport) {
  let target = chats.find((row) => row.id === chatId);
  if (!target) {
    target = { ...source };
    target.agentTransport = normalizeNewChatHarness(target.agentTransport || transport);
    target.sdkMode = normalizeSdkMode(target.sdkMode);
    target.sdkUiMode = normalizeSdkUiMode(target.sdkUiMode);
    chats.push(target);
  } else if (target !== source) {
    mergeCreatedChatRecord(target, source);
  }
  return target;
}

/** @param {Record<string, any>} operation @returns {boolean} whether a row was added */
export function ensureLocalRow(operation) {
  const id = operation.conversationKey;
  if (chats.some((row) => row.id === id)) return false;
  const body = operation.payload;
  const stamp = new Date(operation.createdAt).toISOString();
  const message = String(body.initialDisplayText || body.initialMessage || '').trim();
  chats.push({
    id,
    _localCreate: true,
    _firstMessage: message,
    title: body.title || message.slice(0, 60) || t('chatOutbox.newChat'),
    model: body.model,
    workspaceFile: body.workspaceFile,
    workspaceFolder: body.workspaceFolder,
    agentTransport: normalizeNewChatHarness(body.agentTransport),
    sdkMode: normalizeSdkMode(body.sdkMode),
    sdkUiMode: normalizeSdkUiMode(body.sdkUiMode),
    createdAt: stamp,
    updatedAt: stamp,
  });
  return true;
}

/**
 * Stores the intent and shows the chat. Rejects, with nothing stored, when the
 * transaction fails.
 *
 * @param {Record<string, any>} payload body of POST /api/chats
 * @param {{ open: boolean }} options `open` false keeps the current view
 */
export async function createLocalChat(payload, { open, files = [] }) {
  const outbox = ensureChatOutboxStarted();
  const id = `${LOCAL_CHAT_PREFIX}${crypto.randomUUID()}`;
  const record = await outbox.enqueue({
    kind: 'createChat', conversationKey: id, payload, files, allowUnverified: true,
  });
  startLocalChatSync();
  ensureLocalRow(record);
  paintList();
  if (open) selectNewlyCreatedChat(id);
  return chats.find((row) => row.id === id) || null;
}

/** Delete on a temporary row discards the queued intent with its messages. */
export async function discardLocalChat(id) {
  const outbox = ensureChatOutboxStarted();
  if (!outbox || !isLocalChatId(id)) return false;
  if (!(await crConfirm(t('chatOutbox.discardChatConfirm')))) return false;
  const create = (await outbox.list({ conversationKey: id })).find((row) => row.kind === 'createChat');
  if (!create) return false;
  return outbox.discard(create.operationId, { cascade: true });
}

function paintList() {
  renderChatList();
  notifySidebar();
}

function removeLocalRow(chat) {
  const index = chats.indexOf(chat);
  if (index === -1) return;
  chats.splice(index, 1);
  chat.pane?.remove();
  chat.pane = null;
  paintList();
}

function dropDiscardedRow(chat) {
  const wasActive = chatRuntime.activeChatId === chat.id;
  chatHost.writeChatDraft(chat.id, '');
  removeLocalRow(chat);
  if (wasActive) chatHost.chatController?.refreshChatListForWorkspace?.();
}

async function findServerChat(chatId) {
  const known = chats.find((row) => row.id === chatId) || createdChats.get(chatId);
  if (known) return known;
  // The response was seen elsewhere (another tab, or before a refresh).
  const data = await api.getChats().catch(() => null);
  return data?.chats?.find((row) => row.id === chatId) || null;
}

/** Replaces the temporary row without moving a user who is looking elsewhere. */
async function adoptServerChat(local, chatId) {
  const source = await findServerChat(chatId);
  if (!source) return;
  // A message being stored right now must leave the editor before the draft is read.
  if (local._outboxStoring) {
    await local._outboxStoring;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  if (!chats.includes(local)) return;
  const wasActive = chatRuntime.activeChatId === local.id;
  const input = local.pane?._sendBar?.input;
  const draft = input ? input.value : chatHost.readChatDraft(local.id);
  const focus = input && globalThis.document?.activeElement === input
    ? [input.selectionStart, input.selectionEnd]
    : null;
  // The queued messages are all a temporary chat shows, so theirs is the position to keep.
  const scrollTop = local._outboxBar?.shadowRoot?.querySelector('ul')?.scrollTop || 0;
  removeLocalRow(local);

  const target = insertServerChat(source, chatId, local.agentTransport);
  moveDraft(local.id, chatId, draft);
  createdChats.delete(chatId);
  paintList();
  if (local._firstMessage) chatHost.maybeAutoNameNewChat?.(target, local._firstMessage);
  if (target.widgetPinnedUrl) notifyWidgetParentPagePinChanged();
  if (!wasActive) return;
  selectNewlyCreatedChat(chatId);
  const nextInput = target.pane?._sendBar?.input;
  if (focus && nextInput) {
    nextInput.focus();
    nextInput.setSelectionRange?.(focus[0], focus[1]);
  }
  const bar = target._outboxBar;
  if (scrollTop && bar) {
    await bar.refresh();
    await bar.updateComplete;
    const list = bar.shadowRoot?.querySelector('ul');
    if (list) list.scrollTop = scrollTop;
  }
}
