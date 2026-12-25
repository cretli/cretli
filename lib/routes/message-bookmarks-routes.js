/**
 * Saved chat messages API. Contract: docs/message-bookmarks.md.
 *
 * Owner only: widget sessions, MCP integration tokens and Companion devices are refused, because the saved
 * list spans every project of this server.
 */

import { guardAsyncRoutes } from '../http-async-guard.js';
import { broadcastMessageBookmarksChanged } from '../chat-list-updates.js';
import { isChatArchived } from '../chat-tree.js';
import { isChatInScope } from '../chat-catalog.js';
import { unwrapHistoryEntry, readEventField } from '../mcp/builtin/chat-history-format.js';
import { isSavedHistorySeq } from '../chat-message-ref.js';
import { loadChatsAsync } from '../persist/chats-persist.js';
import { getChatHistoryEvent } from '../persist/chat-history-service.js';
import {
  getMessageBookmark,
  listMessageBookmarks,
  onMessageBookmarksChanged,
  removeMessageBookmark,
  saveMessageBookmark,
  updateMessageBookmarkNote,
} from '../persist/message-bookmarks-persist.js';

export const BOOKMARK_LIST_LIMIT = 200;

/** @param {Record<string, unknown>} rec @returns {'user' | 'assistant' | ''} */
function messageVariant(rec) {
  if (rec.kind === 'localUser') return 'user';
  const event = /** @type {any} */ (rec.event);
  if (rec.kind !== 'sdk' || !event) return '';
  if (event.type === 'assistant') return 'assistant';
  return '';
}

/**
 * The history log coalesces a streamed answer into the row of its first fragment, so one row holds the
 * whole message.
 *
 * @param {string} chatId
 * @param {number} seq
 * @returns {Promise<{ variant: 'user' | 'assistant', text: string } | null | ''>}
 *   null = no such event, '' = not a user/agent message
 */
async function readMessage(chatId, seq) {
  const found = /** @type {any} */ (await getChatHistoryEvent(chatId, seq));
  if (!found?.event) return null;
  const { rec } = unwrapHistoryEntry(found.event);
  const variant = messageVariant(rec);
  const text = variant ? readEventField(rec, 'text') : '';
  return text.trim() ? { variant: /** @type {'user' | 'assistant'} */ (variant), text } : '';
}

/** @param {Record<string, any>} bookmark @param {Record<string, any>} chat */
function toCard(bookmark, chat) {
  return {
    ...bookmark,
    chatTitle: String(chat.title || ''),
    workspaceFolder: String(chat.workspaceFolder || ''),
    workspaceFile: String(chat.workspaceFile || ''),
    archived: isChatArchived(chat),
  };
}

/** @param {import('express').Request & Record<string, any>} req */
function isOwnerRequest(req) {
  return !req.widgetAccess && !req.mcpIntegration && !req.companionDevice;
}

/** @param {import('express').Express} app */
export function registerMessageBookmarksRoutes(app) {
  guardAsyncRoutes(app);
  onMessageBookmarksChanged(broadcastMessageBookmarksChanged);

  const ownerOnly = (req, res, next) => (isOwnerRequest(req)
    ? next()
    : res.status(403).json({ ok: false, error: 'forbidden', code: 'forbidden' }));

  const chatsById = async () => new Map((await loadChatsAsync()).map((chat) => [chat.id, chat]));

  /**
   * GET /api/message-bookmarks?scope=chat|project|all&chatId=&q=
   * `chatId` names the current chat: `chat` lists only it, `project` every chat of its project.
   * `marks` always carries every saved seq of that chat (for the star buttons), whatever the filter is.
   */
  app.get('/api/message-bookmarks', ownerOnly, async (req, res) => {
    const scope = ['chat', 'project', 'all'].includes(String(req.query.scope)) ? String(req.query.scope) : 'all';
    const chatId = String(req.query.chatId || '').trim();
    const query = String(req.query.q || '').trim().toLowerCase().slice(0, 200);
    const chats = await chatsById();
    const current = chatId ? chats.get(chatId) : null;
    if (scope !== 'all' && !current) {
      return res.status(404).json({ ok: false, error: 'Chat not found', code: 'chat_not_found' });
    }
    const projectScope = current
      ? { workspaceFolder: current.workspaceFolder || '', workspaceFile: current.workspaceFile || '' }
      : null;
    const hasProject = Boolean(projectScope?.workspaceFolder || projectScope?.workspaceFile);
    const { revision, items } = listMessageBookmarks();
    const marks = [];
    const matches = [];
    for (const item of items) {
      // A bookmark whose chat no longer exists is never returned.
      const chat = chats.get(item.chatId);
      if (!chat) continue;
      if (!chatId || item.chatId === chatId) marks.push({ id: item.id, seq: item.seq });
      if (scope === 'chat' && item.chatId !== chatId) continue;
      // A chat without a project must not match every other chat.
      if (scope === 'project' && item.chatId !== chatId && !(hasProject && isChatInScope(chat, projectScope))) continue;
      if (query && !`${chat.title || ''}\n${item.text}\n${item.note}`.toLowerCase().includes(query)) continue;
      matches.push(toCard(item, chat));
    }
    return res.json({
      ok: true, revision, marks, total: matches.length, items: matches.slice(0, BOOKMARK_LIST_LIMIT),
    });
  });

  /** POST /api/message-bookmarks { chatId, seq, note? } — idempotent. */
  app.post('/api/message-bookmarks', ownerOnly, async (req, res) => {
    const chatId = String(req.body?.chatId || '').trim();
    const seq = req.body?.seq;
    if (!chatId || typeof seq !== 'number' || !isSavedHistorySeq(seq)) {
      return res.status(400).json({ ok: false, error: 'chatId and a positive integer seq are required', code: 'invalid_argument' });
    }
    const chat = (await chatsById()).get(chatId);
    if (!chat) return res.status(404).json({ ok: false, error: 'Chat not found', code: 'chat_not_found' });
    const message = await readMessage(chatId, seq);
    if (message === null) {
      return res.status(404).json({ ok: false, error: 'No saved message with this seq', code: 'message_not_found' });
    }
    if (message === '') {
      return res.status(400).json({ ok: false, error: 'Only user and agent messages can be saved', code: 'not_a_message' });
    }
    const saved = saveMessageBookmark({ chatId, seq, ...message, note: req.body?.note });
    if (saved.ok === false) return res.status(409).json({ ok: false, error: saved.code, code: saved.code });
    return res.status(saved.created ? 201 : 200).json({
      ok: true, created: saved.created, revision: saved.revision, bookmark: toCard(saved.bookmark, chat),
    });
  });

  /** PATCH /api/message-bookmarks/:id { note } */
  app.patch('/api/message-bookmarks/:id', ownerOnly, async (req, res) => {
    if (typeof req.body?.note !== 'string') {
      return res.status(400).json({ ok: false, error: 'note is required', code: 'invalid_argument' });
    }
    const current = getMessageBookmark(req.params.id);
    const chat = current ? (await chatsById()).get(current.chatId) : null;
    const bookmark = chat ? updateMessageBookmarkNote(req.params.id, req.body.note) : null;
    if (!bookmark) return res.status(404).json({ ok: false, error: 'Not found', code: 'bookmark_not_found' });
    return res.json({ ok: true, bookmark: toCard(bookmark, chat) });
  });

  /** DELETE /api/message-bookmarks/:id — idempotent. */
  app.delete('/api/message-bookmarks/:id', ownerOnly, (req, res) => {
    const removed = removeMessageBookmark(req.params.id);
    return res.json({ ok: true, removed });
  });
}
