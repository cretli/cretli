/**
 * Wiring between the chat composer and the durable outbox.
 *
 * New chats use it unless the browser opted out; messages only when their flag is set. A message takes this path only when the
 * server advertises chat operations for the chat's transport and that harness
 * stores the request id in history; everything else keeps the existing path.
 */

import { getChatAgentTransport } from '../../../lib/agent-transport.js';
import { getChatOutbox } from './chatOutbox.js';
import { CHAT_OUTBOX_USED_KEY } from './chatOutboxSchema.js';
import { onOutboxProof } from './chatOutboxProof.js';

export const CHAT_OUTBOX_FLAG_KEY = 'cretli-chat-outbox-send';
/** `0` sends new chats straight to the server again. */
export const CHAT_OUTBOX_CREATE_KEY = 'cretli-chat-outbox-create';
const SUPPORTED_VERSION = 1;
/** Harnesses whose history record carries the request id, needed to reconcile by operationId. */
const HISTORY_ID_TRANSPORTS = new Set(['sdk', 'claude', 'codex', 'qwen', 'codebuddy', 'deepseek', 'opencode']);
/** An accepted entry nobody reconciled is dropped after this; the server already has it. */
const ACCEPTED_KEEP_MS = 60_000;

let started = false;

/** Whether messages in existing chats go through the outbox. */
export function isChatOutboxEnabled() {
  try {
    return globalThis.localStorage?.getItem(CHAT_OUTBOX_FLAG_KEY) === '1';
  } catch (_) {
    return false;
  }
}

/** Whether new chats go through the outbox. Widgets have no owner session, which it requires. */
export function isChatCreateOutboxEnabled() {
  if (globalThis.document?.body?.classList.contains('embed-mode')) return false;
  try {
    return globalThis.localStorage?.getItem(CHAT_OUTBOX_CREATE_KEY) !== '0';
  } catch (_) {
    return false;
  }
}

/** A chat still being created has no socket, so all its messages wait in the outbox. */
export function canStoreChatMessage(chat) {
  return isChatOutboxEnabled() || (chat?._localCreate === true && isChatCreateOutboxEnabled());
}

/**
 * True while there may be something to show or reconcile: the outbox is in use, or this
 * browser stored operations before it was turned off.
 */
export function isChatOutboxActive() {
  if (isChatOutboxEnabled() || isChatCreateOutboxEnabled()) return true;
  try {
    return globalThis.localStorage?.getItem(CHAT_OUTBOX_USED_KEY) === '1';
  } catch (_) {
    return false;
  }
}

/** Starts the tab's outbox once; a no-op while there is nothing to do. */
export function ensureChatOutboxStarted() {
  if (!isChatOutboxActive()) return null;
  const outbox = getChatOutbox();
  if (!started) {
    started = true;
    onOutboxProof((operationId) => { void reconcileOutboxProof(outbox, operationId); });
    void outbox.start();
  }
  return outbox;
}

/** @param {ReturnType<typeof getChatOutbox>} outbox @param {string} operationId */
export async function reconcileOutboxProof(outbox, operationId) {
  try {
    await outbox.noteAccepted(operationId);
    await outbox.markReconciled(operationId);
  } catch (error) {
    if (error?.code !== 'locked' && error?.code !== 'stale-session') {
      console.warn('[chat-outbox] reconcile failed:', error);
    }
  }
}

/** @param {any} chat @returns {boolean} whether this chat's messages can go through the outbox */
export function canUseChatOutbox(chat) {
  if (!isChatOutboxEnabled()) return false;
  const outbox = ensureChatOutboxStarted();
  const capability = outbox?.getCapability();
  if (!chat?.id || capability?.version !== SUPPORTED_VERSION) return false;
  const transport = getChatAgentTransport(chat);
  return HISTORY_ID_TRANSPORTS.has(transport) && capability.messageTransports.includes(transport);
}

/** Chats that only exist in the outbox use their conversation key as a temporary ID. */
export const LOCAL_CHAT_PREFIX = 'local:';
export const isLocalChatId = (id) => String(id || '').startsWith(LOCAL_CHAT_PREFIX);

/**
 * Same negotiation as for messages, before a chat exists. False also means "server
 * unreachable and no session known here": the direct path then reports it.
 *
 * @param {string} harness
 * @param {{ hasFiles?: boolean }} [options] stored files need a verified session
 */
export async function canCreateThroughChatOutbox(harness, { hasFiles = false } = {}) {
  if (!isChatCreateOutboxEnabled()) return false;
  const outbox = ensureChatOutboxStarted();
  const capability = await outbox?.prepareCreate({ allowUnverified: !hasFiles });
  const transport = getChatAgentTransport({ agentTransport: harness });
  return capability?.version === SUPPORTED_VERSION
    && HISTORY_ID_TRANSPORTS.has(transport) && capability.messageTransports.includes(transport);
}

/** Rows of one chat that the user should still see; stale accepted ones are removed. */
export async function listChatOutboxRows(outbox, chatId, now = Date.now()) {
  const rows = await outbox.list(isLocalChatId(chatId) ? { conversationKey: chatId } : { chatId });
  const visible = [];
  for (const row of rows) {
    if (row.state === 'accepted' && now - row.updatedAt > ACCEPTED_KEEP_MS) {
      await outbox.markReconciled(row.operationId).catch(() => {});
    } else if (row.kind === 'sendMessage'
      // A create shows while the chat is only local, or while its first message is not confirmed.
      || (row.state !== 'accepted' && (isLocalChatId(chatId) || row.payload.initialMessage))) {
      visible.push(row);
    }
  }
  return visible;
}

/** Messages a voluntary logout would delete; 0 while the flag is off. */
export async function countUnsentChatMessages() {
  const outbox = ensureChatOutboxStarted();
  if (!outbox || !(await outbox.verifySession())) return 0;
  return outbox.countUnsent();
}
