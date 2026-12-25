import { permissionSource, requestProjectPermission } from './project-permissions.js';
import { getChatByIdAsync, updateChatAsync } from '../persist/chats-persist.js';
import { isClosedWorkspaceWatcherCycleChat } from '../persist/workspace-watchers-persist.js';
import { msgLang } from '../messages.js';
import { resolveCommunicationLanguage } from '../communication-language.js';
import { isChatInWorkspace } from '../mcp/builtin/tool-context.js';
import { CretliMcpToolError } from '../mcp/builtin/errors.js';

export function chatDestination(chat) {
  return JSON.stringify([chat.workspaceFolder || '', chat.workspaceFile || '', chat.agentTransport || 'sdk']);
}

function available(chat) {
  return chat && !chat.archivedAt && !isClosedWorkspaceWatcherCycleChat(chat.id);
}

/** An archived recipient can still be messaged: the human then restores it together with the send. */
function restorable(chat) {
  return chat && Boolean(chat.archivedAt) && !isClosedWorkspaceWatcherCycleChat(chat.id);
}

export async function prepareChatSend(dataDir, ctx, target, body, key, all) {
  const [sender, recipient] = await Promise.all([permissionSource('chat_send', ctx), getChatByIdAsync(target)]);
  if (!sender
    || !(available(recipient) || restorable(recipient)) || sender.id === recipient.id) {
    throw new CretliMcpToolError('VALIDATION_ERROR', 'Two distinct active chats are required.');
  }
  const cross = !isChatInWorkspace(recipient, ctx.workspaceFolder, ctx.workspaceFile);
  if (cross && !all) throw new CretliMcpToolError('OUT_OF_SCOPE', 'Use scope=all to propose a message to another project.');
  const lang = resolveCommunicationLanguage();
  const t = (name, vars = {}) => msgLang(lang, `decisions.chatSend.${name}`, vars);
  const project = String(recipient.workspaceFolder || recipient.workspaceFile || '').split(/[\\/]/).filter(Boolean).pop();
  const label = `“${String(recipient.title || '').slice(0, 120)}” (${target.slice(0, 8)} · ${recipient.agentTransport || 'sdk'} · ${project || target})`;
  const archived = restorable(recipient);
  const destination = chatDestination(recipient);
  return requestProjectPermission(dataDir, ctx, sender, key, {
    kind: 'chat_send',
    subject: { target, destination, source: chatDestination(sender) },
    title: t('title', { target: label }), summary: body,
    why: archived ? `${t(cross ? 'cross' : 'local')} ${t('archived')}` : t(cross ? 'cross' : 'local'),
    options: [
      archived
        ? { id: 'restore_send', label: t('restoreSend'), effect: t('restoreEffect') }
        : { id: 'send', label: t('send'), effect: t('effect') },
      { id: 'cancel', label: t('cancel'), effect: t('cancelEffect') },
    ],
  });
}

export async function resolveChatSend(card, optionId) {
  if (optionId !== 'send' && optionId !== 'restore_send') return { ok: false, reason: 'unknown_option' };
  const { chatId, target, destination, source } = card.subject;
  let [sender, recipient] = await Promise.all([getChatByIdAsync(chatId), getChatByIdAsync(target)]);
  if (!available(sender) || chatId === target || chatDestination(sender) !== source
    || !recipient || chatDestination(recipient) !== destination) return { ok: false, reason: 'stale' };
  if (optionId === 'restore_send' && restorable(recipient)) {
    // The store restores the whole fork subtree of the chat in one write.
    if (!await updateChatAsync(target, { archived: false })) return { ok: false, reason: 'restore_failed' };
    [sender, recipient] = await Promise.all([getChatByIdAsync(chatId), getChatByIdAsync(target)]);
  }
  if (!available(sender) || !available(recipient) || chatId === target
    || chatDestination(sender) !== source || chatDestination(recipient) !== destination) {
    return { ok: false, reason: 'stale' };
  }
  const { enqueueMailboxMessage } = await import('../delegation-mailbox.js');
  const result = await enqueueMailboxMessage({
    fromChatId: chatId, toChatId: target, kind: 'peer', body: card.summary,
    extraInstructions: destination, idempotencyKey: `chat_send:${card.id}`,
  });
  if (!result.ok || !result.message) return { ok: false, reason: result.error || 'delivery_failed' };
  const { id, status, error } = result.message;
  return { ok: true, response: { messageId: id, delivery: status, text: error || '' } };
}
