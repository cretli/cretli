/**
 * Starts the smart merge of a todo from its `integration` decision card: the same agent chat the todo menu opens,
 * but started on the server, so every surface that can answer the card can run it.
 */
import { randomUUID } from 'node:crypto';
import { addChatAsync, deleteChatAsync, getChatByIdAsync } from '../persist/chats-persist.js';
import { linkTodoChat } from '../persist/todos-store.js';
import { buildSmartMergeRequest, rollbackIntegrationRequest } from '../workspace-watcher-integration.js';
import { acquireIntegrationLock, checkIntegrationUnlocked } from '../integration-lock.js';
import { startChatRun } from '../chat-run-service.js';
import { normalizeAgentTransport } from '../agent-transport.js';
import { buildAutomaticRunLabel } from '../prompt-ui-text.js';

const START_TIMEOUT_MS = 60_000;

/** Callback address of this server, set by the routes that own it. */
let serverContext = { baseUrl: () => '', insecureTls: false };

/** @param {{ baseUrl: () => string, insecureTls: boolean }} context */
export function setSmartMergeServerContext(context) {
  serverContext = context;
}

/**
 * The chat runs with the harness and model of the todo's own chat: the card has no picker.
 *
 * @param {{ dataDir: string, workspaceFolder: string, todo: Record<string, any>, deps?: Record<string, any> }} input
 * @returns {Promise<{ ok: boolean, reason?: string, detail?: string, chatId?: string }>}
 */
export async function startSmartMergeFromDecision({ dataDir, workspaceFolder, todo, deps = {} }) {
  if (!checkIntegrationUnlocked({ dataDir, workspaceFolder }).ok) return { ok: false, reason: 'integration_locked' };
  const sourceId = todo.orchestratorChatId || todo.chatId || todo.createdByChatId;
  const source = sourceId ? await (deps.getChat || getChatByIdAsync)(sourceId) : null;
  if (!source) return { ok: false, reason: 'smart_merge_no_chat' };
  const built = await buildSmartMergeRequest({ todoId: todo.id, workspaceFolder, dataDir, ...serverContext, baseUrl: serverContext.baseUrl() });
  if (!built.ok) return { ok: false, reason: 'smart_merge_failed', detail: built.reason };
  let chat = null;
  const rollback = async () => {
    await rollbackIntegrationRequest({ dataDir, workspaceFolder, targetId: built.targetId, todoId: todo.id });
    if (chat) await deleteChatAsync(chat.id);
  };
  try {
    chat = await addChatAsync(randomUUID(), built.title, source.workspaceFile || null, workspaceFolder, source.model || undefined, {
      ...(source.workspaceId ? { workspaceId: source.workspaceId } : {}),
      agentTransport: normalizeAgentTransport(source.agentTransport),
      sdkMode: 'agent',
      todoId: built.targetId,
    });
    for (const linkId of new Set([built.targetId, todo.id])) await linkTodoChat(dataDir, workspaceFolder, linkId, chat.id);
    const acquired = acquireIntegrationLock({ dataDir, workspaceFolder, owner: 'single', todoId: built.targetId, chatId: chat.id });
    if (!acquired.ok) {
      await rollback();
      return { ok: false, reason: 'integration_locked' };
    }
    await (deps.startChatRun || startChatRun)({
      chatId: chat.id, prompt: built.prompt, mode: 'agent',
      displayText: buildAutomaticRunLabel('Integration', [built.title]),
      origin: { kind: 'system', subtype: 'decision' },
      timeouts: { startMs: START_TIMEOUT_MS },
    });
    return { ok: true, chatId: chat.id };
  } catch (error) {
    await rollback();
    return { ok: false, reason: 'smart_merge_failed', detail: String(error?.code || error?.message || error) };
  }
}
