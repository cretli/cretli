/**
 * The runtime instance of the sidebar archive pager.
 */
import * as api from '../../../core/api/index.js';
import { chatArchiveBatch } from '../chatArchiveBatch.js';
import { createChatArchivePager } from '../chatArchivePager.js';
import { chatRuntime, chats, removedChatIds } from '../state/chatRuntimeState.js';

export const chatArchivePaging = createChatArchivePager({
  fetchPage: (query) => api.getChatArchivePage(query),
  fetchByIds: (ids) => api.getChatsByIds(ids),
  getChats: () => chats,
  getActiveChatId: () => chatRuntime.activeChatId,
  isRemoved: (chatId) => removedChatIds.has(chatId),
  isBusy: () => chatArchiveBatch.isPending(),
});
