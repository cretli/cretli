import { createHash } from 'node:crypto';
import { createDecision } from './decision-store.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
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

export async function prepareChatSend(dataDir, ctx, target, body, key, all) {
  const [sender, recipient] = await Promise.all([getChatByIdAsync(ctx.chatId), getChatByIdAsync(target)]);
  if (!available(sender) || !isChatInWorkspace(sender, ctx.workspaceFolder, ctx.workspaceFile)
    || !available(recipient) || sender.id === recipient.id) {
    throw new CretliMcpToolError('VALIDATION_ERROR', 'Two distinct active chats are required.');
  }
  const cross = !isChatInWorkspace(recipient, ctx.workspaceFolder, ctx.workspaceFile);
  if (cross && !all) throw new CretliMcpToolError('OUT_OF_SCOPE', 'Use scope=all to propose a message to another project.');
  const lang = resolveCommunicationLanguage();
  const t = (name, vars = {}) => msgLang(lang, `decisions.chatSend.${name}`, vars);
  const project = String(recipient.workspaceFolder || recipient.workspaceFile || '').split(/[\\/]/).filter(Boolean).pop();
  const label = `“${String(recipient.title || '').slice(0, 120)}” (${target.slice(0, 8)} · ${recipient.agentTransport || 'sdk'} · ${project || target})`;
  const hash = createHash('sha256').update(key).digest('hex');
  const destination = chatDestination(recipient);
  const card = await createDecision(dataDir, {
    kind: 'chat_send', workspaceFolder: ctx.workspaceFolder, producer: ctx.chatId,
    subject: { chatId: ctx.chatId, updatedAt: hash, target, destination, source: chatDestination(sender) },
    dedupeKey: `chat_send:${ctx.chatId}:${hash}`,
    title: t('title', { target: label }), summary: body,
    why: t(cross ? 'cross' : 'local'), allowOther: false, onTimeout: 'nothing',
    options: [
      { id: 'send', label: t('send'), effect: t('effect') },
      { id: 'cancel', label: t('cancel'), effect: t('cancelEffect') },
    ],
  });
  if (card.subject.target !== target || card.summary !== body || card.subject.destination !== destination) {
    throw new CretliMcpToolError('CONFLICT', 'This idempotency_key already identifies another message.');
  }
  return card;
}

export async function resolveChatSend(card, optionId) {
  if (optionId === 'cancel') return { ok: true, response: { delivery: 'cancelled' } };
  if (optionId !== 'send') return { ok: false, reason: 'unknown_option' };
  const { chatId, target, destination, source } = card.subject;
  const [sender, recipient] = await Promise.all([getChatByIdAsync(chatId), getChatByIdAsync(target)]);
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
