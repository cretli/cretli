/**
 * Auto-title dispatcher: one server-side hook called when a harness run finishes.
 * Wired into the shared room kernel (claude/codex/opencode/openrouter/deepseek/qwen/codebuddy)
 * and the Cursor SDK room — not per harness and not on every history append.
 *
 * Supports 'first' (only chats whose title is still the placeholder) and 'continuous' (also
 * refreshes auto-generated titles while respecting manual locks and service rate limits).
 * When source is 'quick_replies' and AI quick replies are active, the combined quick-reply
 * analysis owns title updates so only one HTTP request runs; otherwise it falls back here. A
 * subscription title provider (which that HTTP-only analysis cannot use) is also handled here.
 */

import { getChatByIdAsync } from './persist/chats-persist.js';
import { getAutoTitleSettings, loadSettings } from './persist/settings.js';
import { getChatQuickRepliesSettings } from './chat-quick-replies.js';
import { normalizeSdkRunStatus } from './sdk/sdk-run-outcome.ts';
import { getChatTitleService } from './chat-title-service.js';
import { needsStandaloneTitle } from './chat-title-providers.js';
import { resolveQuickReplyProvider } from './chat-quick-reply-suggestions.js';

/**
 * @param {Record<string, any> | null | undefined} chat
 * @param {{ mode?: string }} [options]
 * @returns {string} reason this chat is not auto-titled, or '' when eligible
 */
export function getAutoTitleSkipReason(chat, options = {}) {
  if (!chat) return 'not_found';
  if (chat.isTemporary === true || chat.forkKind === 'title' || chat.forkKind === 'summary') return 'temporary';
  if (chat.delegationId || chat.delegationParentChatId) return 'delegation';
  if (chat.archivedAt) return 'archived';
  if (options?.mode === 'continuous') {
    if (chat.titleSource === 'manual') return 'manual';
    if (chat.titleSource !== 'default' && chat.titleSource !== 'auto') return 'not_default';
    return '';
  }
  if (chat.titleSource !== 'default') return 'not_default';
  return '';
}

/**
 * @param {{
 *   service?: { requestTitle: Function },
 *   loadChat?: (id: string) => Record<string, any> | null | Promise<Record<string, any> | null>,
 *   getSettings?: () => { mode: string, source?: string, provider?: string },
 *   getQuickRepliesSettings?: () => ReturnType<typeof getChatQuickRepliesSettings>,
 *   resolveSharedProvider?: () => { ok?: boolean },
 *   defer?: (fn: () => void) => void,
 *   log?: (msg: string) => void,
 * }} [deps]
 */
export function createChatTitleDispatcher(deps = {}) {
  const getService = () => deps.service || getChatTitleService();
  const loadChat = deps.loadChat || ((id) => getChatByIdAsync(id));
  const getSettings = deps.getSettings || (() => getAutoTitleSettings());
  const getQuickRepliesSettings = deps.getQuickRepliesSettings || (() => getChatQuickRepliesSettings(loadSettings()));
  const resolveSharedProvider = deps.resolveSharedProvider || (() => resolveQuickReplyProvider());
  // History is flushed on the same tick as the run-finished event; run after it.
  const defer = deps.defer || ((fn) => setTimeout(fn, 0));
  const log = deps.log || ((m) => console.warn(`[chat-title] ${m}`));

  return {
    /**
     * @param {string} chatId
     * @param {Record<string, unknown>} [payload] sdkRunFinished payload
     * @returns {Promise<boolean>} whether a title job was scheduled
     */
    async noteRunFinished(chatId, payload = {}) {
      const id = String(chatId || '').trim();
      if (!id) return false;
      if (normalizeSdkRunStatus(payload?.status) !== 'completed') return false;
      try {
        // source 'agent': the agent names the chat itself via MCP chat_set_title; no server job.
        const settings = getSettings();
        if (settings.mode === 'off' || settings.source === 'agent') return false;
        if (settings.source === 'quick_replies') {
          const qr = getQuickRepliesSettings();
          if (qr.enabled && qr.aiSuggestions.enabled
            && !needsStandaloneTitle(settings.provider, resolveSharedProvider)) return false;
        }
        const mode = settings.mode;
        if (getAutoTitleSkipReason(await loadChat(id), { mode })) return false;
        defer(() => {
          // Re-check at run time: a rename or lock may have happened in between.
          Promise.resolve(loadChat(id)).then((fresh) => {
            if (getAutoTitleSkipReason(fresh, { mode })) return undefined;
            const reason = mode === 'continuous' && fresh.titleSource === 'auto' ? 'continuous' : 'first';
            return getService().requestTitle(id, { reason });
          }).catch((err) => {
            log(`dispatch failed chatId=${id}: ${err?.message || err}`);
          });
        });
        return true;
      } catch (err) {
        log(`dispatch error chatId=${id}: ${err?.message || err}`);
        return false;
      }
    },
  };
}

const defaultDispatcher = createChatTitleDispatcher();

/**
 * Hook for rooms: `room.chatId` + the broadcast payload. Never throws.
 *
 * @param {{ chatId?: string } | null | undefined} room
 * @param {Record<string, unknown> | null | undefined} payload
 * @returns {Promise<boolean>}
 */
export async function noteRoomRunFinishedForAutoTitle(room, payload) {
  if (!room?.chatId || !payload || payload.type !== 'sdkRunFinished') return false;
  return defaultDispatcher.noteRunFinished(room.chatId, payload).catch(() => false);
}
