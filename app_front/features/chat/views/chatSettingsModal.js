/** Chat settings modal: tabs, load, save and title history. */
import * as api from '../../../core/api/index.js';
import { cretliApiFetch } from '../../../lib/cretliApiRequest.js';
import { appLogger } from '../../../core/logging/logger.js';
import { t } from '../../../i18n/index.js';
import { normalizeSdkUiMode } from '../../../../lib/sdk/sdk-ui-mode.ts';
import { isContextAdvisoryEnabled, normalizeContextAdvisoryWarnPercent } from '../../../../lib/sdk/sdk-context-advisory.ts';
import { createVoiceReadOptions } from '../../voice/voiceReadControls.js';
import { getStoredDictationResumeAfterSend, setStoredDictationResumeAfterSend } from '../../sendBar/sendBarMedia.js';
import { getStoredCrejtVoiceDictation, setStoredCrejtVoiceDictation } from '../../voice/crejtVoiceTrigger.js';
import { createChatDecisionsPanel } from '../chatDecisionsPanel.js';
import {
  pendingDecisionsForChat,
  pendingDecisionsLoaded,
  setDecisionAnswered,
  subscribePendingDecisions,
} from '../../decisions/pendingDecisionChats.js';
import { bookmarkStore, openSavedMessage } from '../../bookmarks/bookmarkStore.js';
import { createSavedMessagesPanel } from '../../bookmarks/savedMessagesPanel.js';
import { createSavedMessageActions } from '../../bookmarks/savedMessagesActions.js';
import { writeLocalStorageSafe } from '../chatLocalStorage.js';
import {
  getShowSendFieldEnabled,
  getAutoUpdateChatTitleEnabled,
  isChatDiagEnabled,
  getSdkVerboseLogsEnabled,
  setShowSendFieldEnabled,
  setAutoUpdateChatTitleEnabled,
  SHOW_CHAT_DIAG_KEY,
  SDK_VERBOSE_LOGS_KEY,
} from '../chatSettingsPrefs.js';
import { chatRuntime, chats } from '../state/chatRuntimeState.js';
import { chatHost } from '../services/chatHost.js';
import { isAutoContextCompressionSettingOn } from '../services/chatContextCompression.js';

const CHAT_SETTINGS_TABS = ['chat', 'voice', 'context', 'diagnosis', 'saved', 'decisions'];
/** Tabs whose actions apply at once: they have nothing to save, so the footer only closes. */
const INSTANT_TABS = ['saved', 'decisions'];
/** @type {ReturnType<typeof createSavedMessagesPanel> | null} */
let savedMessagesPanel = null;
/** @type {ReturnType<typeof createChatDecisionsPanel> | null} */
let decisionsPanel = null;

/** Toggle control read through `.checked` (cr-checkbox or native checkbox). */
/** @typedef {HTMLElement & { checked: boolean }} CheckedEl */
/** Field read through `.value` (cr-bar-input, cr-bar-select, textarea, input). */
/** @typedef {HTMLElement & { value: string }} ValueEl */

/**
 * @param {string} tabId
 */
function applyChatSettingsTab(tabId) {
  const nextTab = CHAT_SETTINGS_TABS.includes(tabId) ? tabId : 'chat';
  const modal = document.getElementById('chat-settings-modal');
  if (!modal) return;
  modal.querySelectorAll('[data-chat-settings-tab]').forEach((/** @type {HTMLElement} */ el) => {
    const isMatch = el.dataset.chatSettingsTab === nextTab;
    if (el.getAttribute('role') === 'tab') {
      el.classList.toggle('active', isMatch);
      el.setAttribute('aria-selected', isMatch ? 'true' : 'false');
      return;
    }
    el.hidden = !isMatch;
  });
  const instant = INSTANT_TABS.includes(nextTab);
  const saveBtn = document.getElementById('chat-settings-save');
  if (saveBtn) saveBtn.hidden = instant;
  const cancelBtn = document.getElementById('chat-settings-cancel');
  if (cancelBtn) {
    cancelBtn.dataset.i18n = instant ? 'chat.settingsClose' : 'chat.cancel';
    cancelBtn.textContent = t(cancelBtn.dataset.i18n);
  }
  if (nextTab === 'saved') void savedMessagesPanel?.activate();
}

function initDecisionsTab() {
  const root = document.getElementById('chat-settings-tab-decisions');
  if (!root) return;
  decisionsPanel = createChatDecisionsPanel({
    root,
    getChatId: () => String(chatRuntime.activeChatId || ''),
    getDecisions: pendingDecisionsForChat,
    isLoaded: pendingDecisionsLoaded,
    subscribe: subscribePendingDecisions,
    onAnswer: (chatId, decisionId) => {
      void import('../chatDecisionDialog.js').then((mod) => mod.openChatDecisionDialog({ chatId, decisionId }));
    },
    onArchived: (decisionId) => setDecisionAnswered(decisionId),
    onRefresh: () => window.dispatchEvent(new CustomEvent('cr-decisions-changed')),
  });
  window.addEventListener('cr-lang-changed', decisionsPanel.render);
}

function initSavedMessagesTab() {
  const root = document.getElementById('chat-settings-tab-saved');
  if (!root) return;
  const actions = createSavedMessageActions({
    getComposer: () => {
      const chat = chats.find((c) => c.id === chatRuntime.activeChatId);
      const sendBar = /** @type {any} */ (chat?.pane)?._sendBar;
      return sendBar ? { chatId: chat.id, sendBar } : null;
    },
    writeDraft: (chatId, text) => chatHost.writeChatDraft(chatId, text),
    openMessage: openSavedMessage,
    dismissPanel: closeChatSettingsModal,
    isPanelDocked: () => false,
  });
  savedMessagesPanel = createSavedMessagesPanel({
    root,
    store: bookmarkStore,
    getCurrentChatId: () => String(chatRuntime.activeChatId || ''),
    isVisible: () => !root.hidden && Boolean(chatRuntime.chatSettingsModalApi?.isOpen()),
    onOpen: actions.open,
    onRecall: actions.recall,
    onCheck: actions.check,
  });
}

export function initChatSettingsTabs() {
  const tabBar = document.getElementById('chat-settings-tabs');
  if (!tabBar) return;
  initSavedMessagesTab();
  initDecisionsTab();
  tabBar.querySelectorAll('[data-chat-settings-tab]').forEach((/** @type {HTMLElement} */ btn) => {
    btn.addEventListener('click', () => {
      applyChatSettingsTab(btn.dataset.chatSettingsTab || 'chat');
    });
  });
  applyChatSettingsTab('chat');
}

/**
 * Open the settings modal for the active chat (name, Send-field option).
 */
export function openChatSettingsModal() {
  const chat = chatRuntime.activeChatId ? chats.find((c) => c.id === chatRuntime.activeChatId) : null;
  if (!chat) return;
  const modal = document.getElementById('chat-settings-modal');
  const modalDialog = modal?.querySelector('.chat-settings-dialog');
  const titleInput = /** @type {ValueEl | null} */ (document.getElementById('chat-settings-title-input'));
  const showSendFieldCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-show-send-field'));
  const autoUpdateTitleCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-auto-update-title'));
  const showDiagCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-show-diag'));
  const sdkVerboseLogsCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-sdk-verbose-logs'));
  const sdkUiModeSelect = /** @type {(ValueEl & { options: Array<{ value: string, label: string }> }) | null} */ (document.getElementById('chat-settings-sdk-ui-mode'));
  const sdkSystemPromptInput = /** @type {ValueEl | null} */ (document.getElementById('chat-settings-sdk-system-prompt'));
  const autoContextCompressionEnabledCheckbox = /** @type {CheckedEl | null} */ (document.getElementById(
    'chat-settings-auto-context-compression-enabled'
  ));
  const autoContextCompressionThresholdInput = /** @type {ValueEl | null} */ (document.getElementById(
    'chat-settings-auto-context-compression-threshold'
  ));
  const contextAdvisoryEnabledCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-context-advisory-enabled'));
  const contextAdvisoryWarnPercentInput = /** @type {ValueEl | null} */ (document.getElementById(
    'chat-settings-context-advisory-warn-percent'
  ));
  const contextSummaryResetCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-context-summary-reset'));
  const sessionMetaEl = document.getElementById('chat-settings-session-meta');
  if (!modal || !titleInput) return;
  titleInput.value = chat.title || '';
  titleInput.dataset.baseTitle = chat.title || '';
  void refreshChatTitleHistorySection(chat);
  void refreshChatModuleSection(chat);
  if (showSendFieldCheckbox) {
    showSendFieldCheckbox.checked = getShowSendFieldEnabled();
  }
  if (autoUpdateTitleCheckbox) {
    autoUpdateTitleCheckbox.checked = getAutoUpdateChatTitleEnabled();
  }
  if (showDiagCheckbox) {
    showDiagCheckbox.checked = isChatDiagEnabled();
  }
  if (sdkVerboseLogsCheckbox) {
    sdkVerboseLogsCheckbox.checked = getSdkVerboseLogsEnabled();
  }
  if (sdkUiModeSelect) {
    sdkUiModeSelect.options = [
      { value: 'full', label: t('chat.sdkUiModeFull') },
      { value: 'compact', label: t('chat.sdkUiModeCompact') },
    ];
    sdkUiModeSelect.value = normalizeSdkUiMode(chat.sdkUiMode);
  }
  if (sdkSystemPromptInput) {
    sdkSystemPromptInput.value = typeof chat.sdkSystemPrompt === 'string' ? chat.sdkSystemPrompt : '';
    const sdkPromptRow = /** @type {HTMLElement | null} */ (sdkSystemPromptInput.closest('cr-form-field'));
    if (sdkPromptRow) sdkPromptRow.hidden = chat.agentTransport !== 'sdk';
  }
  if (autoContextCompressionEnabledCheckbox) {
    autoContextCompressionEnabledCheckbox.checked = isAutoContextCompressionSettingOn(chat);
  }
  const claudeCompactionHint = document.getElementById('chat-settings-auto-context-compression-claude-hint');
  if (claudeCompactionHint) claudeCompactionHint.hidden = chat.agentTransport !== 'claude';
  if (autoContextCompressionThresholdInput) {
    autoContextCompressionThresholdInput.value = String(
      chatHost.normalizeAutoContextCompressionThreshold(chat.autoContextCompressionThreshold)
    );
  }
  if (contextAdvisoryEnabledCheckbox) {
    contextAdvisoryEnabledCheckbox.checked = isContextAdvisoryEnabled(chat);
  }
  if (contextAdvisoryWarnPercentInput) {
    contextAdvisoryWarnPercentInput.value = String(
      normalizeContextAdvisoryWarnPercent(chat.contextAdvisoryWarnPercent)
    );
  }
  if (contextSummaryResetCheckbox) {
    contextSummaryResetCheckbox.checked = chatHost.shouldResetAfterContextCompression(chat);
  }
  const updateTitleHint = document.getElementById('chat-settings-update-title-hint');
  if (updateTitleHint) updateTitleHint.textContent = '';
  if (sessionMetaEl) {
    const chatId = chat.id ? String(chat.id) : '—';
    const sessionId = chat.cursorSessionId ? String(chat.cursorSessionId) : '—';
    const agentId = chat.sdkAgentId
      ? String(chat.sdkAgentId)
      : (chat.model ? String(chat.model) : (chat.agentTransport ? String(chat.agentTransport) : '—'));
    sessionMetaEl.hidden = false;
    const chatIdValueEl = document.getElementById('chat-settings-chat-id-value');
    const sessionIdValueEl = document.getElementById('chat-settings-session-id-value');
    const agentIdValueEl = document.getElementById('chat-settings-agent-id-value');
    if (chatIdValueEl) chatIdValueEl.textContent = chatId;
    if (sessionIdValueEl) sessionIdValueEl.textContent = sessionId;
    if (agentIdValueEl) agentIdValueEl.textContent = agentId;
  }
  const voiceReadMount = document.getElementById('chat-settings-voice-read');
  if (voiceReadMount && !chatRuntime.chatSettingsVoiceRead) {
    chatRuntime.chatSettingsVoiceRead = createVoiceReadOptions();
    voiceReadMount.replaceChildren(chatRuntime.chatSettingsVoiceRead.root);
  }
  chatRuntime.chatSettingsVoiceRead?.refresh();
  const resumeDictationCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-resume-dictation'));
  if (resumeDictationCheckbox) {
    resumeDictationCheckbox.checked = getStoredDictationResumeAfterSend();
  }
  const crejtVoiceCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-crejtvoice-dictation'));
  if (crejtVoiceCheckbox) crejtVoiceCheckbox.checked = getStoredCrejtVoiceDictation();
  applyChatSettingsTab('chat');
  decisionsPanel?.render();
  chatRuntime.chatSettingsModalApi?.open();
  if (modalDialog instanceof HTMLElement) {
    modalDialog.scrollTop = 0;
  }
  const formEl = modal.querySelector('.chat-settings-form');
  if (formEl instanceof HTMLElement) {
    formEl.scrollTop = 0;
  }
  chatRuntime.chatDiagnosticsApi.renderChatDiagnosis(chat);
  titleInput.focus();
}

export function closeChatSettingsModal() {
  chatRuntime.chatSettingsModalApi?.close();
}

/**
 * Saves chat settings from the modal (PATCH) and closes the modal.
 */
function setChatSettingsTitleHint(text, clearAfterMs = 4000) {
  const hint = document.getElementById('chat-settings-update-title-hint');
  if (!hint) return;
  hint.textContent = text;
  if (text && clearAfterMs > 0) {
    setTimeout(() => {
      if (hint.textContent === text) hint.textContent = '';
    }, clearAfterMs);
  }
}

function isChatSettingsModalOpenFor(chatId) {
  const modal = document.getElementById('chat-settings-modal');
  return !!(modal && !modal.hidden && chatId && chatId === chatRuntime.activeChatId);
}

/**
 * Load the chat's project modules and populate the module selector (explicit
 * chat choice overrides the project default). Hidden when the project has no
 * modules configured.
 * @param {any} chat
 */
async function refreshChatModuleSection(chat) {
  const row = document.getElementById('chat-settings-module-row');
  const select = /** @type {(ValueEl & { options: Array<{ value: string, label: string }> }) | null} */ (
    document.getElementById('chat-settings-module-select')
  );
  const hint = document.getElementById('chat-settings-module-hint');
  if (!row || !select) return;
  row.hidden = true;
  if (hint) hint.textContent = '';
  if (!chat?.id) return;
  try {
    const res = await cretliApiFetch(`/api/chats/${encodeURIComponent(chat.id)}/module-context`);
    if (!res.ok) return;
    const data = await res.json().catch(() => null);
    if (!data || !isChatSettingsModalOpenFor(chat.id)) return;
    const modules = Array.isArray(data.availableModules) ? data.availableModules : [];
    if (modules.length === 0) return;
    const defaultMod = data.defaultModuleId ? modules.find((m) => m.id === data.defaultModuleId) : null;
    const defaultLabel = defaultMod
      ? t('chat.projectModuleDefaultNamed', { name: defaultMod.name })
      : t('chat.projectModuleDefault');
    const options = [
      { value: '', label: defaultLabel },
      ...modules.map((mod) => ({ value: mod.id, label: `${mod.name} (${mod.id})` })),
    ];
    const current = typeof chat.moduleId === 'string' ? chat.moduleId.trim() : '';
    if (current && !modules.some((m) => m.id === current)) {
      options.push({ value: current, label: `${current} (${t('chat.projectModuleMissing')})` });
    }
    select.options = options;
    select.value = current;
    select.dataset.baseModuleId = current;
    if (hint) {
      if (data.module && data.resolvedPath) {
        hint.textContent = data.isWorktree
          ? t('chat.projectModuleWorktreeHint', { path: data.resolvedPath })
          : t('chat.projectModulePathHint', { path: data.resolvedPath });
      } else {
        hint.textContent = t('chat.projectModuleHint');
      }
    }
    row.hidden = false;
  } catch {
    // Keep hidden when module context cannot be loaded.
  }
}

const TITLE_REASON_KEYS = {
  first: 'chat.titleReasonFirst',
  continuous: 'chat.titleReasonContinuous',
  quick_replies: 'chat.titleReasonQuickReplies',
  regenerate: 'chat.titleReasonRegenerate',
  rename: 'chat.titleReasonRename',
  backfill: 'chat.titleReasonBackfill',
};

/**
 * Builds the "Title history" timeline (newest first) + lock checkbox for the open settings modal.
 * @param {object} chat
 * @param {{ title?: string, titleSource?: string, history?: Array<object> } | null} [loaded] already fetched response
 */
async function refreshChatTitleHistorySection(chat, loaded = null) {
  const listEl = document.getElementById('chat-settings-title-history-list');
  const lockCheckbox = document.getElementById('chat-settings-title-lock');
  if (!listEl || !chat?.id) return;
  const data = loaded || await api.getChatTitleHistory(chat.id).catch(() => null);
  if (!isChatSettingsModalOpenFor(chat.id)) return;
  if (!data || !data.ok) return;
  if (typeof data.titleSource === 'string' && data.titleSource) chat.titleSource = data.titleSource;
  if (lockCheckbox) lockCheckbox.checked = chat.titleSource === 'manual';
  const history = Array.isArray(data.history) ? [...data.history].reverse() : [];
  listEl.textContent = '';
  if (history.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'chat-settings-title-history-empty';
    empty.textContent = t('chat.titleHistoryEmpty');
    listEl.appendChild(empty);
    return;
  }
  const currentTitle = typeof data.title === 'string' ? data.title : (chat.title || '');
  const firstTitleIndex = history.findIndex((entry) => entry?.kind !== 'summary');
  const chip = (text, modifier = '') => {
    const el = document.createElement('span');
    el.className = `chat-settings-title-history-chip${modifier ? ` chat-settings-title-history-chip--${modifier}` : ''}`;
    el.textContent = text;
    return el;
  };
  history.forEach((entry, index) => {
    // Card layout: a wrapping head row (time, chips, action) above the full-width title,
    // so a long title can never be squeezed into a zero-width flex column.
    const li = document.createElement('li');
    li.className = 'chat-settings-title-history-item';
    const head = document.createElement('div');
    head.className = 'chat-settings-title-history-head';
    const at = document.createElement('time');
    at.className = 'chat-settings-title-history-at';
    const when = new Date(entry.at);
    if (!Number.isNaN(when.getTime())) {
      at.dateTime = when.toISOString();
      at.textContent = when.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
    }
    head.appendChild(at);
    const body = document.createElement('div');
    body.className = 'chat-settings-title-history-text';
    if (entry.kind === 'summary') {
      li.classList.add('chat-settings-title-history-item--summary');
      head.appendChild(chip(t('chat.titleHistorySummaryEntry')));
      body.textContent = entry.summary || '';
      li.append(head, body);
      listEl.appendChild(li);
      return;
    }
    body.textContent = entry.title || '';
    head.appendChild(chip(t(entry.source === 'manual' ? 'chat.titleSourceManual' : 'chat.titleSourceAuto')));
    const reasonKey = TITLE_REASON_KEYS[entry.reason];
    if (reasonKey) head.appendChild(chip(t(reasonKey)));
    const spacer = document.createElement('span');
    spacer.className = 'chat-settings-title-history-spacer';
    head.appendChild(spacer);
    if (index === firstTitleIndex && entry.title === currentTitle) {
      li.classList.add('chat-settings-title-history-item--current');
      head.appendChild(chip(t('chat.titleHistoryCurrent'), 'current'));
    } else if (entry.title) {
      const restore = document.createElement('cr-bar-button');
      restore.className = 'chat-settings-title-history-restore';
      restore.textContent = t('chat.titleHistoryRestore');
      restore.addEventListener('click', () => {
        void restoreChatTitleFromHistory(chat, entry.title, restore);
      });
      head.appendChild(restore);
    }
    li.append(head, body);
    if (entry.summary) {
      const summaryLine = document.createElement('div');
      summaryLine.className = 'chat-settings-title-history-summary';
      summaryLine.textContent = entry.summary;
      li.appendChild(summaryLine);
    }
    listEl.appendChild(li);
  });
}

async function restoreChatTitleFromHistory(chat, title, button) {
  if (button) button.disabled = true;
  try {
    const res = await api.patchChat(chat.id, { title });
    if (!res?.ok) return;
    chat.title = title;
    chat.titleSource = 'manual';
    const titleInput = document.getElementById('chat-settings-title-input');
    if (titleInput) {
      titleInput.value = title;
      titleInput.dataset.baseTitle = title;
    }
    chatHost.renderChatList();
    chatHost.updateChatBarSelect();
    setChatSettingsTitleHint(t('chat.titleHistoryRestored'));
    await refreshChatTitleHistorySection(chat);
  } finally {
    if (button) button.disabled = false;
  }
}

/** "Update title": server-side regenerate, nothing is injected into the conversation. */
export async function regenerateActiveChatTitle(button) {
  const chat = chatRuntime.activeChatId ? chats.find((c) => c.id === chatRuntime.activeChatId) : null;
  if (!chat) {
    setChatSettingsTitleHint(t('chat.noActiveChat'));
    return;
  }
  if (button) button.disabled = true;
  setChatSettingsTitleHint(t('chat.titleRegenerating'), 0);
  try {
    const res = await api.regenerateChatTitle(chat.id);
    if (res?.ok && res.chat) {
      chat.title = res.chat.title;
      chat.titleSource = res.chat.titleSource || 'auto';
      const titleInput = document.getElementById('chat-settings-title-input');
      if (titleInput && isChatSettingsModalOpenFor(chat.id)) {
        // Only replace the field when the user has not started editing it.
        if (titleInput.value === (titleInput.dataset.baseTitle ?? '')) titleInput.value = chat.title;
        titleInput.dataset.baseTitle = chat.title;
      }
      chatHost.renderChatList();
      chatHost.updateChatBarSelect();
      setChatSettingsTitleHint(t('chat.titleRegenerated'));
      await refreshChatTitleHistorySection(chat);
    } else if (res?.reason === 'no_generator') {
      setChatSettingsTitleHint(t('chat.titleRegenerateUnavailable'), 8000);
    } else if (res?.status === 'skipped') {
      setChatSettingsTitleHint(t('chat.titleRegenerateSkipped', { reason: res.reason || '' }), 8000);
    } else {
      setChatSettingsTitleHint(t('chat.titleRegenerateFailed'), 8000);
    }
  } catch (err) {
    appLogger.log('api-error', 'POST /api/chats/' + chat.id + '/regenerate-title', String(err));
    setChatSettingsTitleHint(t('chat.titleRegenerateFailed'), 8000);
  } finally {
    if (button) button.disabled = false;
  }
}

export async function applyActiveChatTitleLock(checkbox) {
  const chat = chatRuntime.activeChatId ? chats.find((c) => c.id === chatRuntime.activeChatId) : null;
  if (!chat) return;
  const wanted = checkbox.checked === true;
  const res = await api.setChatTitleLock(chat.id, wanted).catch(() => null);
  if (!res?.ok || !res.chat) {
    checkbox.checked = !wanted;
    return;
  }
  chat.titleSource = res.chat.titleSource;
  chatHost.renderChatList();
  setChatSettingsTitleHint(t('chat.titleLockSaved'));
}

/**
 * Server `chatsChanged` reason:'title' (auto title, another tab/device, MCP rename). The list reload
 * is handled by the live sync; here the open settings modal is refreshed without overwriting
 * text the user is typing.
 */
export function handleServerTitleChanged(chatId) {
  if (!chatId || !isChatSettingsModalOpenFor(chatId)) return;
  const chat = chats.find((c) => c.id === chatId);
  if (!chat) return;
  void api.getChatTitleHistory(chatId).then((data) => {
    if (!data?.ok || !isChatSettingsModalOpenFor(chatId)) return;
    const serverTitle = typeof data.title === 'string' ? data.title : '';
    const titleInput = document.getElementById('chat-settings-title-input');
    if (titleInput && serverTitle !== (titleInput.dataset.baseTitle ?? '')) {
      const untouched = titleInput.value === (titleInput.dataset.baseTitle ?? '');
      if (untouched) {
        titleInput.value = serverTitle;
      } else {
        setChatSettingsTitleHint(t('chat.titleChangedElsewhere'), 8000);
      }
      titleInput.dataset.baseTitle = serverTitle;
    }
    return refreshChatTitleHistorySection(chat, data);
  }).catch(() => {});
}

export function saveChatSettings() {
  const chat = chatRuntime.activeChatId ? chats.find((c) => c.id === chatRuntime.activeChatId) : null;
  if (!chat) {
    closeChatSettingsModal();
    return;
  }
  const titleInput = document.getElementById('chat-settings-title-input');
  if (!titleInput) return;
  const newTitle = (titleInput.value || '').trim();
  const payload = {};
  // Compare with the title the field was filled with, not the live one: an auto title that landed
  // while the modal was open must not be overwritten by a stale, untouched field.
  const baseTitle = titleInput.dataset.baseTitle ?? (chat.title || '');
  if (newTitle !== baseTitle && newTitle !== (chat.title || '')) payload.title = newTitle;
  const sdkUiModeSelect = document.getElementById('chat-settings-sdk-ui-mode');
  const nextSdkUiMode = normalizeSdkUiMode(sdkUiModeSelect?.value);
  if (nextSdkUiMode !== normalizeSdkUiMode(chat.sdkUiMode)) {
    payload.sdkUiMode = nextSdkUiMode;
  }
  const moduleRow = document.getElementById('chat-settings-module-row');
  const moduleSelect = /** @type {ValueEl | null} */ (document.getElementById('chat-settings-module-select'));
  if (moduleRow && !moduleRow.hidden && moduleSelect && chatHost.isChatSettingsControlOnVisibleTab(moduleSelect)) {
    const nextModuleId = String(moduleSelect.value || '').trim();
    const baseModuleId = String(moduleSelect.dataset.baseModuleId || '').trim();
    if (nextModuleId !== baseModuleId) {
      payload.moduleId = nextModuleId || null;
    }
  }
  const sdkSystemPromptInput = document.getElementById('chat-settings-sdk-system-prompt');
  if (
    sdkSystemPromptInput
    && chat.agentTransport === 'sdk'
    && chatHost.isChatSettingsControlOnVisibleTab(sdkSystemPromptInput)
  ) {
    const nextPrompt = sdkSystemPromptInput.value.trim();
    const prevPrompt = typeof chat.sdkSystemPrompt === 'string' ? chat.sdkSystemPrompt.trim() : '';
    if (nextPrompt !== prevPrompt) {
      payload.sdkSystemPrompt = nextPrompt || null;
    }
  }
  const showSendFieldCheckbox = document.getElementById('chat-settings-show-send-field');
  const autoUpdateTitleCheckbox = document.getElementById('chat-settings-auto-update-title');
  if (showSendFieldCheckbox && chatHost.isChatSettingsControlOnVisibleTab(showSendFieldCheckbox)) {
    setShowSendFieldEnabled(showSendFieldCheckbox.checked);
    chatHost.applySendFieldPreference();
  }
  if (autoUpdateTitleCheckbox && chatHost.isChatSettingsControlOnVisibleTab(autoUpdateTitleCheckbox)) {
    setAutoUpdateChatTitleEnabled(autoUpdateTitleCheckbox.checked);
    const globalAutoUpdateTitleCheckbox = document.getElementById('auto-update-chat-title-checkbox');
    if (globalAutoUpdateTitleCheckbox) globalAutoUpdateTitleCheckbox.checked = autoUpdateTitleCheckbox.checked;
  }
  const resumeDictationCheckbox = document.getElementById('chat-settings-resume-dictation');
  if (resumeDictationCheckbox && chatHost.isChatSettingsControlOnVisibleTab(resumeDictationCheckbox)) {
    setStoredDictationResumeAfterSend(!!resumeDictationCheckbox.checked);
  }
  const crejtVoiceCheckbox = /** @type {CheckedEl | null} */ (document.getElementById('chat-settings-crejtvoice-dictation'));
  if (crejtVoiceCheckbox && chatHost.isChatSettingsControlOnVisibleTab(crejtVoiceCheckbox)) {
    setStoredCrejtVoiceDictation(!!crejtVoiceCheckbox.checked);
  }
  const showDiagCheckbox = document.getElementById('chat-settings-show-diag');
  if (showDiagCheckbox && chatHost.isChatSettingsControlOnVisibleTab(showDiagCheckbox)) {
    writeLocalStorageSafe(
      SHOW_CHAT_DIAG_KEY,
      showDiagCheckbox.checked ? 'true' : 'false',
      'saveChatSettings.showDiag'
    );
    const activeChat = chatRuntime.activeChatId ? chats.find((c) => c.id === chatRuntime.activeChatId) : null;
    if (activeChat) {
      chatRuntime.chatDiagnosticsApi.syncChatDiagEnabled(activeChat);
    }
  }
  const sdkVerboseLogsCheckbox = document.getElementById('chat-settings-sdk-verbose-logs');
  if (sdkVerboseLogsCheckbox && chatHost.isChatSettingsControlOnVisibleTab(sdkVerboseLogsCheckbox)) {
    writeLocalStorageSafe(
      SDK_VERBOSE_LOGS_KEY,
      sdkVerboseLogsCheckbox.checked ? 'true' : 'false',
      'saveChatSettings.sdkVerboseLogs'
    );
  }
  const autoContextCompressionEnabledCheckbox = document.getElementById(
    'chat-settings-auto-context-compression-enabled'
  );
  if (
    autoContextCompressionEnabledCheckbox
    && chatHost.isChatSettingsControlOnVisibleTab(autoContextCompressionEnabledCheckbox)
  ) {
    const enabled = autoContextCompressionEnabledCheckbox.checked === true;
    if (enabled !== isAutoContextCompressionSettingOn(chat)) {
      payload.autoContextCompressionEnabled = enabled;
    }
  }
  const autoContextCompressionThresholdInput = document.getElementById(
    'chat-settings-auto-context-compression-threshold'
  );
  if (
    autoContextCompressionThresholdInput
    && chatHost.isChatSettingsControlOnVisibleTab(autoContextCompressionThresholdInput)
  ) {
    const threshold = chatHost.normalizeAutoContextCompressionThreshold(autoContextCompressionThresholdInput.value);
    if (threshold !== chatHost.normalizeAutoContextCompressionThreshold(chat.autoContextCompressionThreshold)) {
      payload.autoContextCompressionThreshold = threshold;
    }
  }
  const contextAdvisoryEnabledCheckbox = document.getElementById('chat-settings-context-advisory-enabled');
  if (contextAdvisoryEnabledCheckbox && chatHost.isChatSettingsControlOnVisibleTab(contextAdvisoryEnabledCheckbox)) {
    const enabled = contextAdvisoryEnabledCheckbox.checked !== false;
    if (enabled !== isContextAdvisoryEnabled(chat)) {
      payload.contextAdvisoryEnabled = enabled;
    }
  }
  const contextAdvisoryWarnPercentInput = document.getElementById(
    'chat-settings-context-advisory-warn-percent'
  );
  if (
    contextAdvisoryWarnPercentInput
    && chatHost.isChatSettingsControlOnVisibleTab(contextAdvisoryWarnPercentInput)
  ) {
    const warnPercent = normalizeContextAdvisoryWarnPercent(contextAdvisoryWarnPercentInput.value);
    if (warnPercent !== normalizeContextAdvisoryWarnPercent(chat.contextAdvisoryWarnPercent)) {
      payload.contextAdvisoryWarnPercent = warnPercent;
    }
  }
  const contextSummaryResetCheckbox = document.getElementById('chat-settings-context-summary-reset');
  if (contextSummaryResetCheckbox && chatHost.isChatSettingsControlOnVisibleTab(contextSummaryResetCheckbox)) {
    const resetEnabled = contextSummaryResetCheckbox.checked === true;
    if (resetEnabled !== chatHost.shouldResetAfterContextCompression(chat)) {
      payload.autoContextCompressionReset = resetEnabled;
    }
  }

  if (Object.keys(payload).length === 0) {
    closeChatSettingsModal();
    return;
  }
  appLogger.log('api-request', 'PATCH /api/chats/' + chat.id + ' (' + t('chat.settings') + ')', payload);
  api.patchChat(chat.id, payload).then((data) => {
    appLogger.log('api-response', 'PATCH /api/chats/' + chat.id + ' (' + t('chat.settings') + ')', data);
    if (!data.ok) return;
    if (payload.title !== undefined) {
      chat.title = newTitle;
      appLogger.log('chat-title', 'settings (manual change):', newTitle);
      chatHost.updateChatBarSelect();
    }
    if (payload.sdkUiMode !== undefined) {
      chat.sdkUiMode = nextSdkUiMode;
      chat._sdkRichView?.setUiMode?.(nextSdkUiMode);
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'moduleId')) {
      if (payload.moduleId) chat.moduleId = payload.moduleId;
      else delete chat.moduleId;
      window.dispatchEvent(new CustomEvent('cr-chat-module-changed', { detail: { chatId: chat.id } }));
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'sdkSystemPrompt')) {
      if (payload.sdkSystemPrompt) chat.sdkSystemPrompt = payload.sdkSystemPrompt;
      else delete chat.sdkSystemPrompt;
    }
    if (payload.autoContextCompressionEnabled !== undefined) {
      chat.autoContextCompressionEnabled = payload.autoContextCompressionEnabled;
      if (!chat.autoContextCompressionEnabled) {
        chat._autoContextCompressionPending = false;
      }
    }
    if (payload.autoContextCompressionThreshold !== undefined) {
      chat.autoContextCompressionThreshold = payload.autoContextCompressionThreshold;
    }
    if (payload.autoContextCompressionReset !== undefined) {
      chat.autoContextCompressionReset = payload.autoContextCompressionReset;
    }
    if (payload.contextAdvisoryEnabled !== undefined) {
      if (payload.contextAdvisoryEnabled === false) chat.contextAdvisoryEnabled = false;
      else delete chat.contextAdvisoryEnabled;
    }
    if (payload.contextAdvisoryWarnPercent !== undefined) {
      chat.contextAdvisoryWarnPercent = payload.contextAdvisoryWarnPercent;
    }
    chatRuntime.chatDiagnosticsApi?.updateChatContextMeter?.(
      chat,
      chatRuntime.chatDiagnosticsApi.resolveContextMeterModelId(chat, chat?.model || 'auto'),
    );
    closeChatSettingsModal();
  }).catch((err) => {
    appLogger.log('api-error', 'PATCH /api/chats/' + chat.id + ' (' + t('chat.settings') + ')', String(err));
  });
}
