/**
 * Sidebar chat row DOM model (Lit migration stage 6.3).
 * Builds the `<li class="sidebar-chat-item">` contract HTML for Lit row render().
 */

import { MAX_SIDEBAR_NEST_INDENT } from './sidebarChatDragBlock.js';
import { resolvePersistedLocalChatHarnessDisplay, resolvePersistedLocalChatUnavailableMessage } from '../chat/persistedLocalChatState.js';
import { renderTreeContinuationHtml } from './sidebarSubchatGroups.js';
import { formatSidebarChatTitle, getWatcherChatKind } from './sidebarWatcherChat.js';
import { highlightSidebarSearchMatchHtml } from './sidebarSearch.js';

/**
 * @param {object} chat
 * @param {string} activeChatId
 * @param {Record<string, any>} opts
 * @param {object} deps
 * @returns {string}
 */
export function buildSidebarChatRowHtml(chat, activeChatId, opts, deps) {
  if (!chat?.id) return '';
  const level = Math.max(0, Number(opts.level) || 0);
  const indentLevel = Math.min(MAX_SIDEBAR_NEST_INDENT, level);
  const isLastChild = level > 0 && opts.isLastChild === true;
  const parentId = typeof opts.parentId === 'string' ? opts.parentId : '';
  const subchatSummary = opts.subchatSummary || null;
  const archived = opts.archived === true;
  const inArchiveList = opts.inArchiveList === true;
  const hasPinAction = !archived && deps.canPinChatToUrl();
  const escapeHtml = deps.escapeHtml;
  const t = deps.t;
  const localHarnessDisplay = resolvePersistedLocalChatHarnessDisplay(chat);
  const pushPreview = chat._pushPreview && typeof chat._pushPreview.text === 'string'
    ? chat._pushPreview.text.trim()
    : '';
  const harness = String(chat.agentTransport || 'sdk').trim().toLowerCase();
  const resolveHarnessIcon = deps.resolveSidebarHarnessIcon;
  const harnessIcon = typeof resolveHarnessIcon === 'function' ? resolveHarnessIcon(chat) : '';
  const harnessIconHtml = harnessIcon
    ? '<img src="/harness-icons/' + harnessIcon + '" alt="" loading="lazy" decoding="async">'
    : '';
  const harnessLabel = localHarnessDisplay.blocked
    ? localHarnessDisplay.label
    : ({
      sdk: 'Cursor SDK',
      'cursor-sdk': 'Cursor SDK',
      openrouter: 'OpenRouter',
      opencode: 'OpenCode',
      codebuddy: 'CodeBuddy',
      deepseek: 'DeepSeek',
      mistral: 'Mistral',
      zai: 'Z.AI SDK',
      mimo: 'MiMo',
      antigravity: 'Antigravity',
      codex: 'Codex',
      qwen: 'Qwen',
      claude: 'Claude',
    })[harness] || 'Cursor SDK';
  const harnessModifier = localHarnessDisplay.blocked
    ? 'local'
    : (harness === 'cursor-sdk' ? 'sdk' : (['sdk', 'openrouter', 'opencode', 'codebuddy', 'deepseek', 'mistral', 'zai', 'mimo', 'antigravity', 'codex', 'qwen', 'claude'].includes(harness) ? harness : 'sdk'));
  const harnessTitle = localHarnessDisplay.blocked ? resolvePersistedLocalChatUnavailableMessage(chat, t) : harnessLabel;
  // Flat view: which workspace the chat belongs to (marker + name).
  const resolveWorkspaceLineHtml = /** @type {any} */ (deps).resolveWorkspaceLineHtml;
  const workspaceLineHtml = typeof resolveWorkspaceLineHtml === 'function'
    ? resolveWorkspaceLineHtml(chat)
    : '';
  const actionHtml = typeof deps.renderChatActionButtonsHtml === 'function'
    ? deps.renderChatActionButtonsHtml(chat, { archived })
    : '';
  const ariaSetSize = Number.isFinite(Number(opts.ariaSetSize)) && Number(opts.ariaSetSize) > 0
    ? Math.round(Number(opts.ariaSetSize))
    : 0;
  const ariaPosInSet = Number.isFinite(Number(opts.ariaPosInSet)) && Number(opts.ariaPosInSet) > 0
    ? Math.round(Number(opts.ariaPosInSet))
    : 0;
  const archiveLogicalIndex = Number.isFinite(Number(opts.archiveLogicalIndex))
    ? Math.max(0, Math.round(Number(opts.archiveLogicalIndex)))
    : -1;
  const watcherKind = getWatcherChatKind(chat);
  const showWatcherBadge = Boolean(watcherKind && level === 0);
  const displayTitle = formatSidebarChatTitle(chat);
  const matchedFormerTitle = typeof opts.matchedFormerTitle === 'string' ? opts.matchedFormerTitle.trim() : '';
  const searchQuery = typeof opts.searchQuery === 'string' ? opts.searchQuery : '';
  const historyMatchHtml = matchedFormerTitle
    ? '<span class="sidebar-chat-item-history-match" title="'
      + escapeHtml(t('sidebar.matchedFormerTitle') + ' ' + matchedFormerTitle)
      + '"><span class="mdi mdi-history" aria-hidden="true"></span>'
      + '<span class="sidebar-chat-item-history-match-text">'
      + escapeHtml(t('sidebar.matchedFormerTitle'))
      + ' '
      + highlightSidebarSearchMatchHtml(matchedFormerTitle, searchQuery, escapeHtml)
      + '</span></span>'
    : '';
  const watcherBadgeTitle = watcherKind === 'scout'
    ? t('sidebar.scoutChatTitle')
    : (watcherKind === 'watcher' ? t('sidebar.watcherChatTitle') : '');
  const watcherIcon = watcherKind === 'scout' ? 'mdi-radar' : 'mdi-robot-outline';
  return (
    '<li data-agent-nav class="sidebar-chat-item'
    + (chat.id === activeChatId ? ' is-active' : '')
    + (level > 0 ? ' is-child' : '')
    + (isLastChild ? ' is-last-child' : '')
    + (archived ? ' is-archived' : '')
    + (hasPinAction ? ' has-pin-actions' : '')
    + (pushPreview ? ' has-push-preview' : '')
    + (workspaceLineHtml ? ' has-workspace-line' : '')
    + (historyMatchHtml ? ' has-history-match' : '')
    + (watcherKind ? ' is-watcher' + (watcherKind === 'scout' ? ' is-watcher--scout' : '') : '')
    + '" role="option" aria-selected="'
    + (chat.id === activeChatId ? 'true' : 'false')
    + '" data-chat-id="'
    + escapeHtml(chat.id)
    + '" data-nest-level="'
    + String(level)
    + '" data-parent-id="'
    + escapeHtml(parentId)
    + '"'
    + (watcherKind ? ' data-watcher-kind="' + escapeHtml(watcherKind) + '"' : '')
    + (inArchiveList ? ' data-archived="1"' : '')
    + (inArchiveList && archiveLogicalIndex >= 0
      ? ' data-archive-logical-index="' + String(archiveLogicalIndex) + '"'
      : '')
    + (inArchiveList && ariaSetSize > 0 ? ' aria-setsize="' + String(ariaSetSize) + '"' : '')
    + (inArchiveList && ariaPosInSet > 0 ? ' aria-posinset="' + String(ariaPosInSet) + '"' : '')
    + (indentLevel > 0 ? ' style="--sidebar-nest-level:' + String(indentLevel) + '"' : '')
    + ' tabindex="'
    + (chat.id === activeChatId ? '0' : '-1')
    + '">'
    + renderTreeContinuationHtml(opts.continuationLevels)
    + '<span class="sidebar-chat-item-state sidebar-chat-item-state--idle" title="" aria-hidden="true"></span>'
    + '<span class="sidebar-chat-item-harness sidebar-chat-item-harness--'
    + harnessModifier
    + '" title="'
    + escapeHtml(harnessTitle)
    + '" aria-hidden="true">'
    + harnessIconHtml
    + '</span>'
    + '<span class="sidebar-chat-item-main">'
    + '<span class="sidebar-chat-item-title">'
    + (showWatcherBadge
      ? '<span class="sidebar-chat-item-watcher-badge sidebar-chat-item-watcher-badge--'
        + escapeHtml(watcherKind)
        + '" role="img" title="'
        + escapeHtml(watcherBadgeTitle)
        + '" aria-label="'
        + escapeHtml(watcherBadgeTitle)
        + '"><span class="mdi '
        + watcherIcon
        + '" aria-hidden="true"></span></span>'
      : '')
    + '<span class="sidebar-chat-item-title-text">'
    + escapeHtml(displayTitle)
    + '</span>'
    + (archived
      ? '<span class="sidebar-chat-item-temp-badge" title="'
        + escapeHtml(t('chatUi.archivedChat'))
        + '">'
        + escapeHtml(t('chatUi.archivedBadge'))
        + '</span>'
      : '')
    + (chat.isTemporary
      ? '<span class="sidebar-chat-item-temp-badge" title="' + escapeHtml(t('sidebar.tempAgentTitle')) + '">'
        + escapeHtml(t('sidebar.tempBadge')) + '</span>'
      : '')
    + (chat.todoId
      ? '<span class="sidebar-chat-item-todo-badge" title="' + escapeHtml(t('sidebar.todoTitle')) + '">Todo</span>'
      : '')
    + (chat.onWorktree
      ? '<span class="sidebar-chat-item-worktree-badge" role="img" title="'
        + escapeHtml(t('sidebar.worktreeTitle'))
        + '" aria-label="'
        + escapeHtml(t('sidebar.worktreeTitle'))
        + '"><span class="mdi mdi-source-branch" aria-hidden="true"></span></span>'
      : '')
    + (chat.widgetPinnedUrl
      ? '<span class="sidebar-chat-item-pin-badge" title="' + escapeHtml(t('sidebar.pinnedUrlTitle')) + '">URL</span>'
      : '')
    // Filled in place by patchSidebarChatRowVisualState when a wake-up is scheduled.
    + '<span class="sidebar-chat-item-wakeup-badge mdi mdi-alarm" hidden></span>'
    + '</span>'
    + (workspaceLineHtml
      ? '<span class="sidebar-chat-item-workspace">' + workspaceLineHtml + '</span>'
      : '')
    + historyMatchHtml
    + (pushPreview && !archived
      ? '<span class="sidebar-chat-item-preview" title="'
        + escapeHtml(pushPreview)
        + '">'
        + escapeHtml(pushPreview)
        + '</span>'
      : '')
    + '</span>'
    + (subchatSummary && !archived
      ? '<span class="sidebar-chat-item-subchat-summary" data-summary-label="'
        + escapeHtml(subchatSummary.label)
        + '" title="'
        + escapeHtml(subchatSummary.title)
        + '" aria-label="'
        + escapeHtml(subchatSummary.title)
        + '">'
        + escapeHtml(subchatSummary.label)
        + '</span>'
      : '')
    + '<span class="sidebar-chat-item-awaiting sidebar-chat-item-awaiting--idle" hidden'
    + ' data-status-tone="idle" data-status-label="" data-activity-key="" data-status-outcome="">'
    + '</span>'
    + actionHtml
    + '</li>'
  );
}

/**
 * @param {string} chatId
 * @param {(value: string) => string} escapeHtml
 * @returns {string}
 */
export function buildSidebarChatRowHostHtml(chatId, escapeHtml) {
  const id = String(chatId || '').trim();
  if (!id) return '';
  return '<cr-sidebar-chat-row chat-id="' + escapeHtml(id) + '"></cr-sidebar-chat-row>';
}
