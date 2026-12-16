/** Process-wide native subagent service (lazy singleton over the chat store). */
import path from 'node:path';
import { createNativeSubagentService } from './service.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { isChatArchived } from '../chat-tree.js';
import { createCachedClaudeNativeSubagentAdapter, createClaudeEnvMemo } from './claude-env-cache.js';
import { createCodexNativeSubagentAdapter } from '../codex/codex-native-subagents.ts';

export * from './contract.js';
let singleton = null;
let singletonDir = '';

/** @param {{ dataDir: string }} options */
export function getNativeSubagentService(options) {
  const dir = path.join(options.dataDir, 'native-subagents');
  if (singleton && singletonDir === dir) return singleton;
  singletonDir = dir;
  singleton = createNativeSubagentService({
    getParent: async (id) => {
      const chat = await getChatByIdAsync(id);
      if (!chat) return null;
      return { id: chat.id, workspaceId: chat.workspaceId || '', workspaceFolder: chat.workspaceFolder || '', archived: isChatArchived(chat), claudeSessionId: chat.claudeSessionId || '', claudeSessionAuthMode: chat.claudeSessionAuthMode || '', credentialProfileId: chat.credentialProfileId || '', credentialProfileGeneration: chat.credentialProfileGeneration || 1, codexThreadId: chat.codexThreadId || '', agentTransport: chat.agentTransport || '' };
    },
  });
  // Per-request freshness checks must not re-probe the Claude config home synchronously.
  const claudeEnv = createClaudeEnvMemo();
  claudeEnv.warm();
  singleton.registerAdapter(createCachedClaudeNativeSubagentAdapter({ memo: claudeEnv }));
  singleton.registerAdapter(createCodexNativeSubagentAdapter());
  return singleton;
}

/** Explicit projection purge; ordinary parent history deletion already removes it atomically. */
export async function purgeNativeSubagentsForChat(chatId, dataDir) {
  return getNativeSubagentService({ dataDir }).purgeParent(chatId);
}
