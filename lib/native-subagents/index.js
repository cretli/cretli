/** Process-wide native subagent service (lazy singleton over the chat store). */
import path from 'node:path';
import { createNativeSubagentService } from './service.js';
import { getChatByIdAsync } from '../persist/chats-persist.js';
import { isChatArchived } from '../chat-tree.js';
import { createClaudeNativeSubagentAdapter } from '../claude/claude-native-subagents.ts';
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
      return { id: chat.id, workspaceId: chat.workspaceId || '', workspaceFolder: chat.workspaceFolder || '', archived: isChatArchived(chat), claudeSessionId: chat.claudeSessionId || '', claudeSessionAuthMode: chat.claudeSessionAuthMode || '', codexThreadId: chat.codexThreadId || '', agentTransport: chat.agentTransport || '' };
    },
  });
  singleton.registerAdapter(createClaudeNativeSubagentAdapter());
  singleton.registerAdapter(createCodexNativeSubagentAdapter());
  return singleton;
}

/** Explicit projection purge; ordinary parent history deletion already removes it atomically. */
export async function purgeNativeSubagentsForChat(chatId, dataDir) {
  return getNativeSubagentService({ dataDir }).purgeParent(chatId);
}
