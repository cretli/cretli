import { localLearningEnabled, rankReplies, rankComparedReplies } from './quickReplyFeedback.js';
import { t } from '../../i18n/index.js';
import {
  QUICK_REPLY_AI_ACTION_MODE,
  QUICK_REPLY_AI_ACTION_TYPES,
  QUICK_REPLY_AI_MODES,
  getChatQuickRepliesSettings,
  resolveStaticQuickReplies,
} from '../../../lib/chat-quick-replies.js';

let config = getChatQuickRepliesSettings();

/**
 * @typedef {{ type: string, skill?: string, skillId?: string, path?: string, mode?: 'archive' | 'verify' | 'archivist' | 'smart_merge' }} AiQuickReplyAction
 * @typedef {{ mode: string, label: string, text: string, basis: string, model: string, sources?: Array<{ provider: string, model: string, topic?: string, usd: number | null }>, action?: AiQuickReplyAction }} AiQuickReplySuggestion
 */

/** @type {Map<string, AiQuickReplySuggestion[]>} */
const aiSuggestionsCache = new Map();

/** Material Design icon per suggestion mode (the chip shows it before the label). */
export const AI_QUICK_REPLY_MODE_ICONS = Object.freeze({
  answer: 'mdi-reply-outline',
  next: 'mdi-arrow-right-circle-outline',
  verify: 'mdi-check-decagram-outline',
  idea: 'mdi-lightbulb-on-outline',
  question: 'mdi-help-circle-outline',
});

/** Material Design icon per action type of an `action` suggestion. */
export const AI_QUICK_REPLY_ACTION_ICONS = Object.freeze({
  run_skill: 'mdi-play-circle-outline',
  open_skill: 'mdi-file-document-outline',
  update_docs: 'mdi-book-edit-outline',
  update_skill: 'mdi-file-document-edit-outline',
  create_todo: 'mdi-clipboard-plus-outline',
  archive_chat: 'mdi-archive-check-outline',
  restart_server: 'mdi-restart',
  integrate_todo: 'mdi-source-merge',
});

/**
 * The action of an `action` suggestion from the API, or null when it is unusable on the client
 * (unknown type, `run_skill` without a registry id, `open_skill` without a path).
 *
 * @param {unknown} raw
 * @returns {AiQuickReplyAction | null}
 */
function normalizeAiAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const type = typeof src.type === 'string' ? src.type : '';
  if (!QUICK_REPLY_AI_ACTION_TYPES.includes(type)) return null;
  const str = (value) => (typeof value === 'string' ? value.trim() : '');
  /** @type {AiQuickReplyAction} */
  const action = { type };
  if (str(src.skill)) action.skill = str(src.skill);
  if (str(src.skillId)) action.skillId = str(src.skillId);
  if (str(src.path)) action.path = str(src.path);
  if (type === 'archive_chat') {
    const rawMode = str(src.mode).toLowerCase();
    action.mode = rawMode === 'archivist' || rawMode === 'verify' ? rawMode : 'archive';
  }
  if (type === 'integrate_todo') action.mode = str(src.mode).toLowerCase() === 'verify' ? 'verify' : 'smart_merge';
  if (type === 'run_skill' && (!action.skill || !action.skillId)) return null;
  if (type === 'open_skill' && !action.path) return null;
  return action;
}

/**
 * Normalize one AI suggestion from the API (`items[]` object or legacy string).
 *
 * @param {unknown} raw
 * @param {string} [model]
 * @returns {AiQuickReplySuggestion | null}
 */
function normalizeAiSuggestion(raw, model = '') {
  const src = typeof raw === 'string' ? { text: raw } : raw;
  if (!src || typeof src !== 'object') return null;
  const item = /** @type {Record<string, unknown>} */ (src);
  const text = typeof item.text === 'string' ? item.text.trim() : '';
  if (!text) return null;
  const sources = Array.isArray(item.sources) ? item.sources.filter(row =>
    typeof row?.provider === 'string' && typeof row.model === 'string') : [];
  const attribution = sources.length ? { sources } : {};
  if (sources.length) model = sources.map(row => row.provider + ' · ' + row.model).join(' / ');
  const label = typeof item.label === 'string' && item.label.trim() ? item.label.trim() : text;
  const basis = typeof item.basis === 'string' ? item.basis.trim() : '';
  if (item.mode === QUICK_REPLY_AI_ACTION_MODE) {
    // An action the client cannot carry out is dropped, never shown as a plain reply.
    const action = normalizeAiAction(item.action);
    return action ? { mode: QUICK_REPLY_AI_ACTION_MODE, label, text, basis, model, action, ...attribution } : null;
  }
  const mode = typeof item.mode === 'string' && QUICK_REPLY_AI_MODES.includes(item.mode) ? item.mode : 'answer';
  return { mode, label, text, basis, model, ...attribution };
}

export function setChatQuickRepliesSettings(value) {
  config = getChatQuickRepliesSettings({ chatQuickReplies: value });
}

export function getChatQuickRepliesConfig() {
  return config;
}

/**
 * Whether the AI suggestion row is shown (and fetched). The `staticOnly` layout hides it, so no
 * suggestions are requested from the API.
 *
 * @returns {boolean}
 */
export function isChatQuickRepliesAiEnabled() {
  return config.enabled && config.aiSuggestions.enabled && config.aiSuggestions.layout !== 'staticOnly';
}

/**
 * Placement of AI suggestions: `rows` (own row above the static replies), `single` (one row,
 * static replies first and AI suggestions at its end) or `staticOnly` (no AI row).
 *
 * @returns {'rows' | 'single' | 'staticOnly'}
 */
export function getAiQuickReplyLayout() {
  return config.aiSuggestions.layout;
}

export function getDefaultQuickReplies() {
  return ['continue', 'yes', 'no', 'implement', 'check'].map((key) => t(`quickReplies.defaults.${key}`));
}

/**
 * Resolve static quick replies for a chat (per-workspace override if configured, else global).
 *
 * @param {string | { workspaceId?: string, workspaceFile?: string, workspaceFolder?: string } | null | undefined} [chat]
 * @returns {string[]}
 */
export function getChatQuickReplies(chat = null) {
  return resolveStaticQuickReplies(config, chat, getDefaultQuickReplies());
}

/**
 * Store cached AI suggestions for a chat id. Prefers the API `items` (mode, label, text, basis);
 * a plain `suggestions` string list (older servers) becomes `answer` items without a basis.
 *
 * @param {string} chatId
 * @param {unknown[]} suggestions
 * @param {{ items?: unknown[], meta?: { model?: string, provider?: string } } | null} [details]
 */
export function setCachedAiQuickReplies(chatId, suggestions, details = null) {
  if (!chatId) return;
  const model = typeof details?.meta?.model === 'string' ? details.meta.model : '';
  const source = Array.isArray(details?.items) && details.items.length ? details.items : suggestions;
  const items = (Array.isArray(source) ? source : [])
    .map((raw) => normalizeAiSuggestion(raw, model))
    .filter(Boolean);
  if (!items.length) {
    aiSuggestionsCache.delete(chatId);
    return;
  }
  const provider = details?.meta?.provider;
  if (provider && model && provider !== 'local' && learnsQuickReplies()) {
    for (const item of items) {
      if (item && !item.sources) item.sources = [{ provider, model, usd: null }];
    }
  }
  aiSuggestionsCache.set(chatId, /** @type {AiQuickReplySuggestion[]} */ (items));
}

/**
 * @param {string | null | undefined} chatId
 * @returns {AiQuickReplySuggestion[]}
 */
export function getCachedAiQuickReplies(chatId) {
  if (!chatId) return [];
  return aiSuggestionsCache.get(chatId) || [];
}

/**
 * Static quick replies for the fixed row. They never depend on AI suggestions, so the row keeps
 * its order while suggestions load or change.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @returns {Array<{ text: string, source: 'static' }>}
 */
export function getStaticQuickReplyItems(chat) {
  if (!config.enabled) return [];
  return getChatQuickReplies(chat).map((text) => ({ text, source: /** @type {'static'} */ ('static') }));
}

/**
 * AI suggestions for the separate AI row. Suggestions that duplicate a static reply are dropped
 * (the static chip stays where it is), so both rows never show the same text twice.
 *
 * @param {Record<string, any> | null | undefined} chat
 * @param {unknown[] | null} [aiSuggestions] defaults to the cached suggestions of the chat
 * @returns {Array<AiQuickReplySuggestion & { source: 'ai' }>}
 */
export function getAiQuickReplyItems(chat, aiSuggestions = null, visible = []) {
  if (!isChatQuickRepliesAiEnabled()) return [];
  const ai = Array.isArray(aiSuggestions)
    ? aiSuggestions.map((raw) => normalizeAiSuggestion(raw)).filter(Boolean)
    : getCachedAiQuickReplies(chat?.id);
  const seen = new Set(getChatQuickReplies(chat).map((text) => text.trim().toLowerCase()));
  /** @type {Array<AiQuickReplySuggestion & { source: 'ai' }>} */
  const out = [];
  for (const item of /** @type {AiQuickReplySuggestion[]} */ (ai)) {
    const norm = item.action ? JSON.stringify([item.text, item.action]) : item.text.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({ ...item, source: /** @type {'ai'} */ ('ai') });
    if (config.aiSuggestions.provider !== 'compare' && out.length >= config.aiSuggestions.count) break;
  }
  if (!learnsQuickReplies() || !chat) return out;
  return config.aiSuggestions.provider === 'compare' ? rankComparedReplies(chat, out, visible) : rankReplies(chat, out);
}

export function learnsQuickReplies() {
  return localLearningEnabled() && isChatQuickRepliesAiEnabled() && (config.aiSuggestions.provider === 'compare'
    || (config.aiSuggestions.tone === 'mine' && config.aiSuggestions.learnFromHistory));
}

/**
 * "Why this suggestion?" text for an AI chip: mode (or action type and its target), basis and
 * model, one per line.
 *
 * @param {{ mode?: string, basis?: string, model?: string, sources?: AiQuickReplySuggestion["sources"], action?: AiQuickReplyAction }} item
 * @returns {string}
 */
export function describeAiQuickReply(item) {
  const lines = [t('quickReplies.aiWhyTitle')];
  const actionType = item?.mode === QUICK_REPLY_AI_ACTION_MODE && item.action
    && QUICK_REPLY_AI_ACTION_TYPES.includes(item.action.type) ? item.action.type : '';
  if (actionType) {
    lines.push(t('quickReplies.aiWhyAction', { type: t(`quickReplies.aiActions.${actionType}`) }));
    const target = item.action?.path || item.action?.skill || '';
    if (target) lines.push(t('quickReplies.aiWhyTarget', { target }));
  } else {
    const mode = item?.mode && QUICK_REPLY_AI_MODES.includes(item.mode) ? item.mode : 'answer';
    lines.push(t('quickReplies.aiWhyMode', { mode: t(`quickReplies.aiModes.${mode}`) }));
  }
  if (item?.basis) lines.push(t('quickReplies.aiWhyBasis', { basis: item.basis }));
  if (item?.model) lines.push(t('quickReplies.aiWhyModel', { model: item.model }));
  for (const source of item?.sources || []) {
    const cost = Number.isFinite(source.usd) ? source.usd.toFixed(6) + ' USD' : '—';
    lines.push(source.provider + ' · ' + t('quickReplies.generationCost', { cost }));
  }
  return lines.join('\n');
}

// A dropped connection can reject fetch before the server returns a provider issue.
// Retry only the initial GET while the same drawer is still open.
export async function loadQuickRepliesWithRetry(request, isCurrent, delayMs = 900) {
  try {
    return await request();
  } catch (error) {
    if (!(error instanceof TypeError) || !isCurrent()) throw error;
    await new Promise(resolve => setTimeout(resolve, delayMs));
    if (!isCurrent()) throw error;
    return request();
  }
}

/**
 * Decide what the AI quick-reply row shows. Pure: no DOM, no fetch.
 *
 * - `hidden`: AI suggestions are off, or nothing was requested yet and there is no cache
 *   (no space is reserved).
 * - `ready`: suggestions exist (a cache is shown at once, even while a newer fetch runs).
 * - `loading`: a fetch is in flight and there is nothing cached for this chat.
 * - `error` / `empty`: the last fetch failed / returned nothing; the row keeps its height
 *   with a quiet placeholder until the drawer closes (the caller then clears `settled`).
 *
 * @param {{ enabled: boolean, loading?: boolean, failed?: boolean, settled?: boolean, items?: Array<{ text: string, source: string }> }} input
 * @returns {{ state: 'hidden' | 'loading' | 'ready' | 'empty' | 'error', items: Array<{ text: string, source: string }>, busy: boolean }}
 */
export function resolveAiQuickReplyRowState({ enabled, loading = false, failed = false, settled = false, items = [] }) {
  if (!enabled) return { state: 'hidden', items: [], busy: false };
  const list = Array.isArray(items) ? items : [];
  const busy = loading === true;
  if (list.length) return { state: 'ready', items: list, busy };
  if (busy) return { state: 'loading', items: [], busy };
  if (failed) return { state: 'error', items: [], busy };
  if (settled) return { state: 'empty', items: [], busy };
  return { state: 'hidden', items: [], busy };
}

/**
 * Use the regular composer input and send paths, including draft persistence and queuing.
 *
 * @param {any} sendBar
 * @param {string} reply
 * @param {{ submit?: boolean }} [options] `submit: false` never sends, whatever `sendImmediately` says
 * @returns {boolean}
 */
export function insertChatQuickReply(sendBar, reply, options = {}) {
  const input = sendBar?.input;
  if (!input || input.disabled || input.readOnly) return false;
  input.value = input.value ? `${input.value}${/\s$/.test(input.value) ? '' : ' '}${reply}` : reply;
  input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  if (config.sendImmediately && options.submit !== false) {
    sendBar.submit();
  } else {
    sendBar.focusInput();
    input.setSelectionRange?.(input.value.length, input.value.length);
  }
  return true;
}

/**
 * Send several quick replies at once, regardless of the "send immediately" setting.
 * - `joined`: one message, the replies separated by new lines;
 * - `series`: one message per reply, in order. A busy chat queues them (the send path queues by
 *   default), an idle one sends the first and queues the rest behind the running turn.
 * The user's own draft is kept and restored afterwards.
 *
 * @param {any} sendBar
 * @param {string[]} replies
 * @param {{ mode?: 'joined' | 'series' }} [options]
 * @returns {number} how many messages the send bar accepted
 */
export function sendChatQuickReplies(sendBar, replies, options = {}) {
  const input = sendBar?.input;
  const texts = (Array.isArray(replies) ? replies : []).map((text) => String(text || '').trim()).filter(Boolean);
  if (!input || input.disabled || input.readOnly || !texts.length || typeof sendBar.submit !== 'function') return 0;
  const messages = options.mode === 'series' ? texts : [texts.join('\n')];
  const draft = input.value;
  let accepted = 0;
  for (const message of messages) {
    input.value = message;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    sendBar.submit();
    // The send bar clears the input only when it took the message; a refusal ends the series.
    if (input.value === message) break;
    accepted += 1;
  }
  if (draft) {
    input.value = draft;
    input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  }
  return accepted;
}

/**
 * Carry out the click on an `action` suggestion. An action that names a real operation runs it
 * (behind the usual confirmation); the rest only prepare a draft:
 * - `archive_chat` in `archive` mode archives the chat through `deps.archiveChat` (confirmation
 *   dialog included), in `archivist` mode opens the completion check;
 * - `integrate_todo` opens the agent picker that integrates the chat's linked todo through
 *   `deps.integrateTodo`;
 * - `restart_server` restarts the server through `deps.restartServer` (its dialog lists the
 *   affected chats and asks for the mode);
 * - `open_skill` opens the skill's `SKILL.md` in the Files panel (no message is inserted);
 * - `run_skill` registers the skill like the context picker (so the next send carries its
 *   `selectedSkillIds`) and inserts the `@<skill> …` text;
 * - the other types insert their request text.
 * The draft is never sent automatically, even with "send immediately" on.
 *
 * @param {any} sendBar
 * @param {AiQuickReplySuggestion} item
 * @param {{
 *   registerSkill: (name: string, id: string) => unknown,
 *   navigate: (intent: object, options?: object) => unknown,
 *   checkCompletion?: () => unknown,
 *   archiveChat?: () => unknown,
 *   restartServer?: () => unknown,
 *   integrateTodo?: (mode: 'smart_merge' | 'verify') => unknown,
 * }} deps
 * @returns {boolean} whether the click did something (the caller then closes the drawer)
 */
export function applyAiQuickReplyAction(sendBar, item, deps) {
  const action = item?.action;
  if (!action) return false;
  if (action.type === 'open_skill') {
    if (!action.path) return false;
    void deps.navigate({ panel: 'files', query: { path: action.path } }, { explicit: true });
    return true;
  }
  if (action.type === 'integrate_todo') {
    if (typeof deps.integrateTodo !== 'function') return false;
    void deps.integrateTodo(action.mode === 'verify' ? 'verify' : 'smart_merge');
    return true;
  }
  if (action.type === 'restart_server') {
    if (typeof deps.restartServer !== 'function') return false;
    void deps.restartServer();
    return true;
  }
  if (action.type === 'archive_chat' && action.mode === 'archive') {
    if (typeof deps.archiveChat !== 'function') return false;
    void deps.archiveChat();
    return true;
  }
  if (action.type === 'archive_chat' && action.mode === 'archivist') {
    if (typeof deps.checkCompletion !== 'function') return false;
    void deps.checkCompletion();
    return true;
  }
  const input = sendBar?.input;
  if (!input || input.disabled || input.readOnly) return false;
  if (action.type === 'run_skill' && action.skill && action.skillId) deps.registerSkill(action.skill, action.skillId);
  return insertChatQuickReply(sendBar, item.text, { submit: false });
}
