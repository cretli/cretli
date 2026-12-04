/** Process fixture for the production legacy history adapter's shared writer lease. */
import { createNativeSubagentService } from '../../lib/native-subagents/service.js';
import { createChatHistoryAdapter } from '../../lib/persist/chat-history-adapter.js';
import { createLegacyHistoryBackend } from '../../lib/persist/chat-history-backend-legacy.js';
import { setTimeout as delay } from 'node:timers/promises';
const producer = process.argv[2];
const service = createNativeSubagentService({
  persistence: createChatHistoryAdapter({ backend: createLegacyHistoryBackend(), kind: 'legacy' }),
  getParent: async (id) => ({ id, workspaceId: 'ws-1' }),
});
for (let index = 0; index < 20; index++) {
  for (let attempt = 0; ; attempt++) {
    try {
      await service.ingest('parent-1', [{ type: 'message', harness: 'fixture', nativeSessionId: 'session-1', nativeAgentId: producer,
        invocationId: 'run-1', nativeMessageId: `message-${index}`, role: 'assistant', text: `${producer}-${index}` }]);
      break;
    } catch (error) {
      if (error.code !== 'LEASE_HELD' || attempt >= 100) throw error;
      await delay(2);
    }
  }
}
