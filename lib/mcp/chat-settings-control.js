/**
 * Host side of the builtin MCP tools `chat_settings` (read) and
 * `chat_settings_set` (narrow patch for `autoTitle` and `chatQuickReplies`).
 *
 * Every identity used here comes from the host-built in-process client context
 * (chat id, workspace, harness), never from tool arguments. The catalog gate
 * already refuses writes outside Agent mode and in Scout / operator / triage
 * chats; this module enforces top-level non-delegation, non-widget,
 * non-Watcher chat ownership and strict field allowlists.
 */

import {
  AUTO_TITLE_MODES,
  AUTO_TITLE_PROVIDERS,
  AUTO_TITLE_SOURCES,
  getAutoTitleSettings,
  loadSettings,
  saveSettings,
} from '../persist/settings.js';
import {
  QUICK_REPLY_SUMMARY_MODES,
  getChatQuickRepliesSettings,
  isValidChatQuickRepliesPatch,
  mergeChatQuickRepliesSettings,
} from '../chat-quick-replies.js';
import { listTitleProviders } from '../chat-title-providers.js';
import { isFeedbackTriageReadOnlyChat, isScoutReadOnlyChat } from '../workspace-scout-chat.js';
import { WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE } from '../workspace-watcher-tree-owner.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './builtin/errors.js';

const ALLOWED_PATCH_SECTIONS = new Set(['autoTitle', 'chatQuickReplies']);
const ALLOWED_AUTO_TITLE_KEYS = new Set(['mode', 'source', 'provider', 'model']);

/**
 * @param {string} message
 * @returns {CretliMcpToolError}
 */
function outOfScope(message) {
  return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.OUT_OF_SCOPE, message);
}

/**
 * @param {string} message
 * @returns {CretliMcpToolError}
 */
function validationError(message) {
  return new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, message);
}

/**
 * Refuse callers that may not change chat settings. Returns the chat row.
 *
 * @param {Record<string, any>} context
 * @param {{ findChatById: (id: string) => Promise<Record<string, any> | null>, assertChatInWorkspace: (chat: any, folder: string, file?: string) => any }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function assertChatSettingsWriter(context, deps) {
  const chatId = String(context?.chatId || '').trim();
  const chat = chatId ? await deps.findChatById(chatId) : null;
  if (!chat) throw outOfScope('chat_settings_set needs a Cretli chat session; this caller has none (external clients use the Settings UI).');
  deps.assertChatInWorkspace(chat, String(context?.workspaceFolder || ''), String(context?.workspaceFile || ''));
  if (String(chat.widgetInstallationId || '').trim()) {
    throw outOfScope('chat_settings_set is not available to widget chats.');
  }
  if (String(chat.delegationParentChatId || '').trim() || String(chat.delegationId || '').trim()
    || String(chat.delegationAssignment || '').trim() || String(context?.delegationId || '').trim()) {
    throw outOfScope('chat_settings_set is not available to delegation children (review, implement or fix runs). Ask the parent chat, or the user in Settings.');
  }
  if (isScoutReadOnlyChat(chat) || isFeedbackTriageReadOnlyChat(chat)) {
    throw outOfScope('chat_settings_set is not available to read-only Scout or triage chats.');
  }
  if (String(chat.pickPurpose || '').trim() === WORKSPACE_WATCHER_ORCHESTRATOR_PICK_PURPOSE) {
    throw outOfScope('chat_settings_set is not available to Workspace Watcher cycle chats; settings change only on an explicit user instruction.');
  }
  return chat;
}

/**
 * Validate and apply an `autoTitle` patch onto a mutable settings object.
 *
 * @param {Record<string, any>} settings
 * @param {unknown} incoming
 */
function applyAutoTitlePatch(settings, incoming) {
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw validationError('autoTitle must be a plain object.');
  }
  const obj = /** @type {Record<string, any>} */ (incoming);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_AUTO_TITLE_KEYS.has(key)) {
      throw validationError(`Field autoTitle.${key} is not writable here (allowed: ${[...ALLOWED_AUTO_TITLE_KEYS].join(', ')}).`);
    }
  }
  if (Object.hasOwn(obj, 'mode')) {
    if (typeof obj.mode !== 'string' || !AUTO_TITLE_MODES.includes(obj.mode)) {
      throw validationError(`Unknown autoTitle.mode (allowed: ${AUTO_TITLE_MODES.join(', ')}).`);
    }
  }
  if (Object.hasOwn(obj, 'source')) {
    if (typeof obj.source !== 'string' || !AUTO_TITLE_SOURCES.includes(obj.source)) {
      throw validationError(`Unknown autoTitle.source (allowed: ${AUTO_TITLE_SOURCES.join(', ')}).`);
    }
  }
  if (Object.hasOwn(obj, 'provider')) {
    if (typeof obj.provider !== 'string' || !AUTO_TITLE_PROVIDERS.includes(obj.provider)) {
      throw validationError(`Unknown autoTitle.provider (allowed: ${AUTO_TITLE_PROVIDERS.join(', ')}).`);
    }
  }
  if (Object.hasOwn(obj, 'model')) {
    if (typeof obj.model !== 'string' || obj.model.length > 200 || /[\r\n]/.test(obj.model)) {
      throw validationError('autoTitle.model must be a single-line string of at most 200 characters.');
    }
  }
  const next = { ...(settings.autoTitle && typeof settings.autoTitle === 'object' ? settings.autoTitle : {}) };
  if (Object.hasOwn(obj, 'mode')) next.mode = obj.mode;
  if (Object.hasOwn(obj, 'source')) {
    if (obj.source === 'server') delete next.source;
    else next.source = obj.source;
  }
  if (Object.hasOwn(obj, 'provider')) {
    if (obj.provider === 'auto') delete next.provider;
    else next.provider = obj.provider;
  }
  if (Object.hasOwn(obj, 'model')) {
    if (obj.model.trim()) next.model = obj.model.trim();
    else delete next.model;
  }
  settings.autoTitle = next;
}

/**
 * @param {Record<string, any>} context host-trusted in-process client context
 * @param {string} op get | patch
 * @param {Record<string, any>} args
 * @param {{
 *   findChatById: (id: string) => Promise<Record<string, any> | null>,
 *   assertChatInWorkspace: (chat: any, folder: string, file?: string) => any,
 *   loadSettingsFn?: typeof loadSettings,
 *   saveSettingsFn?: typeof saveSettings,
 * }} deps
 * @returns {Promise<Record<string, any>>}
 */
export async function runChatSettingsControl(context, op, args, deps) {
  const readSettings = deps.loadSettingsFn || loadSettings;
  const writeSettings = deps.saveSettingsFn || saveSettings;
  if (op === 'get') {
    const settings = readSettings();
    return {
      ok: true,
      autoTitle: getAutoTitleSettings(settings),
      chatQuickReplies: getChatQuickRepliesSettings(settings),
      allowed: {
        autoTitleModes: AUTO_TITLE_MODES,
        autoTitleSources: AUTO_TITLE_SOURCES,
        autoTitleProviders: AUTO_TITLE_PROVIDERS,
        quickReplySummaryModes: QUICK_REPLY_SUMMARY_MODES,
      },
    };
  }
  if (op !== 'patch') throw validationError('Unknown chat settings operation.');

  await assertChatSettingsWriter(context, deps);
  const incoming = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const keys = Object.keys(incoming);
  if (keys.length === 0) {
    throw validationError('Provide at least one of: autoTitle, chatQuickReplies.');
  }
  for (const key of keys) {
    if (!ALLOWED_PATCH_SECTIONS.has(key)) {
      throw validationError(`Field "${key}" is not writable via chat_settings_set (allowed: autoTitle, chatQuickReplies).`);
    }
  }

  const settings = readSettings();
  const before = {
    autoTitle: getAutoTitleSettings(settings),
    chatQuickReplies: getChatQuickRepliesSettings(settings),
  };

  /** @type {string[]} */
  const changed = [];
  if (Object.hasOwn(incoming, 'autoTitle')) {
    applyAutoTitlePatch(settings, incoming.autoTitle);
    changed.push('autoTitle');
  }
  if (Object.hasOwn(incoming, 'chatQuickReplies')) {
    if (!isValidChatQuickRepliesPatch(incoming.chatQuickReplies)) {
      throw validationError('Invalid chatQuickReplies patch.');
    }
    settings.chatQuickReplies = mergeChatQuickRepliesSettings(
      getChatQuickRepliesSettings(settings),
      incoming.chatQuickReplies,
    );
    // Snapshot the available integrations on opt-in. Adding a key later must
    // not silently start sending existing conversations to another provider.
    const ai = settings.chatQuickReplies.aiSuggestions;
    if (incoming.chatQuickReplies.aiSuggestions?.provider === 'compare' && !ai.comparison) {
      const available = listTitleProviders(settings, { httpOnly: true }).filter(row => row.available);
      ai.comparison = available
        .filter(row => row.id !== 'claude' || !available.some(other => other.id === 'claude-api'))
        .map(row => ({ provider: row.id, model: row.id === 'ollama' && ai.model ? ai.model : row.defaultModel }));
      if (!ai.comparison.length) throw validationError('No available comparison providers.');
    }
    changed.push('chatQuickReplies');
  }

  writeSettings(settings);
  const after = {
    autoTitle: getAutoTitleSettings(settings),
    chatQuickReplies: getChatQuickRepliesSettings(settings),
  };
  return {
    ok: true,
    changed,
    before,
    after,
    autoTitle: after.autoTitle,
    chatQuickReplies: after.chatQuickReplies,
  };
}
