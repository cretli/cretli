import { createChatWidgetStore } from '../../chat-widgets/store.js';
import { prepareChatSend } from '../../decisions/chat-send.js';
import { getMailboxMessageById } from '../../persist/delegation-mailbox-persist.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { resolveCretliToolContext } from './tool-context.js';
import { resolveScopedChatOrError } from './chat-scope.js';
import { CretliMcpToolError } from './errors.js';
import { mcpToolResult } from './result.js';

export const CHAT_SEND_TOOL = {
  name: 'chat_send', readOnly: false,
  description: 'Propose a message to another existing Cretli chat on any harness, including idle chats absent from ListAgents. Use chat_list or chat_show for the ID. Human confirmation starts or queues a turn. Show the returned cretli-widget line verbatim on its own line. Never claim delivery while pending. Repeat identical arguments to check status.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['chat', 'text', 'idempotency_key'],
    properties: {
      chat: { type: 'string', description: 'Recipient UUID or unique prefix of at least 8 characters.' },
      text: { type: 'string', minLength: 1, maxLength: 4000 },
      idempotency_key: { type: 'string', minLength: 1, maxLength: 128 },
      scope: { type: 'string', enum: ['workspace', 'all'], description: 'Use all only for an explicitly intended cross-project message.' },
    },
  },
  async handler(args, { client, session }) {
    const ctx = resolveCretliToolContext(session);
    const ref = String(args.chat || '').trim().toLowerCase();
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    const key = typeof args.idempotency_key === 'string' ? args.idempotency_key.trim() : '';
    const deps = getBuiltinMcpRuntimeDeps();
    if (!ctx.chatId || !deps.dataDir || !/^[a-f0-9]{8}[a-f0-9-]{0,28}$/.test(ref)
      || !text || text.length > 4000 || !key || key.length > 128) {
      throw new CretliMcpToolError('VALIDATION_ERROR', 'chat_send requires a calling Cretli chat, recipient ID (8+ chars), text (1–4000) and idempotency_key (1–128).');
    }
    const { chat } = await resolveScopedChatOrError(client, session, { chat: ref, scope: args.scope });
    if (!chat.id.toLowerCase().startsWith(ref)) throw new CretliMcpToolError('NOT_FOUND', 'No matching recipient ID.');
    const card = await prepareChatSend(deps.dataDir, ctx, chat.id, text, key, args.scope === 'all');
    const message = card.response?.messageId ? getMailboxMessageById(card.response.messageId) : null;
    const status = message?.status || card.response?.delivery || card.status;
    const result = { chat_id: chat.id, decision_id: card.id, status, message_id: message?.id };
    if (card.status !== 'pending') return mcpToolResult(`chat_send: ${status}`, result);
    const store = deps.chatWidgetStore || createChatWidgetStore({ dataDir: deps.dataDir });
    const widget = store.create({ chatId: ctx.chatId, type: 'decision', props: { decision_id: card.id }, createdBy: 'tool' });
    return mcpToolResult(`Pending human confirmation. Show this line verbatim:\ncretli-widget id=${widget.id}`, result);
  },
};
