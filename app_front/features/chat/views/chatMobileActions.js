/**
 * Chat action drawer, opened with the composer status button, a mobile pull-up gesture or,
 * on desktop, by scrolling further down past the bottom of the chat.
 */
import { localNextSteps } from '../quickReplySteps.js';
import { trustedSteps, pairPreferences, rateReply, showReplies, countReplyClick, chooseReply, sendReplyBatch, forgetReplies } from '../quickReplyFeedback.js';
import { isChatArchived, isForkSubtreeBusy } from '../../../../lib/chat-tree.js';
import { arrow, autoUpdate, computePosition, flip, offset, shift } from '@floating-ui/dom';
import { t } from '../../../i18n/index.js';
import { operatorChatActions } from '../operatorChat.js';
import { hasLiveHarnessWork } from '../chatStatusMeta.js';
import {
  requestArchiveChatConfirmed,
  requestDeleteChat,
  requestRestoreChat,
} from '../services/chatDeleteArchive.js';
import { chats } from '../state/chatRuntimeState.js';
import { apiFetchJson, getChatQuickReplySuggestions, refreshChatQuickReplySuggestions } from '../../../core/api/index.js';
import { registerPickedSkill } from '../../sendBar/sendBarContextPicker.js';
import { navigateSpa } from '../../../app/appShell/spaNavigationBridge.js';
import {
  AI_QUICK_REPLY_ACTION_ICONS,
  AI_QUICK_REPLY_MODE_ICONS,
  applyAiQuickReplyAction,
  describeAiQuickReply,
  getAiQuickReplyItems,
  getAiQuickReplyLayout,
  getCachedAiQuickReplies,
  getChatQuickRepliesConfig,
  getStaticQuickReplyItems,
  insertChatQuickReply,
  learnsQuickReplies,
  loadQuickRepliesWithRetry,
  isChatQuickRepliesAiEnabled,
  resolveAiQuickReplyRowState,
  sendChatQuickReplies,
  setCachedAiQuickReplies,
} from '../chatQuickReplies.js';

/**
 * Whether a touch starts inside a scrollable element nested in the chat (shadow DOM included).
 *
 * @param {TouchEvent} event
 * @param {Element} container the chat scroller itself, which is not a nested scroller
 * @returns {boolean}
 */
export function startsInNestedScroller(event, container) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  for (const node of path) {
    if (node === container) return false;
    if (!(node instanceof Element) || node.scrollHeight <= node.clientHeight + 1) continue;
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return true;
  }
  return false;
}

/**
 * Hold time on a touch screen before an AI chip shows "Why this suggestion?" instead of inserting.
 * Deliberately longer than the multi-select hold: keep holding past the selection to see the reason.
 */
const AI_WHY_LONG_PRESS_MS = 1000;
/** Finger travel (px) that turns a hold into a scroll of the chip row. */
const AI_WHY_MOVE_TOLERANCE_PX = 10;
/** Hold time on any reply chip that starts multi-select (several replies sent together or as a series). */
const MULTI_SELECT_LONG_PRESS_MS = 450;

/**
 * Mount the action drawer behind the chat viewport.
 * @param {{ chat: any, pane: HTMLElement & { _sendBar?: any }, container: HTMLElement, viewportWrap: HTMLElement }} args
 */
export function mountChatMobileOverscrollActions({ chat, pane, container, viewportWrap }) {
  const mobileActions = document.createElement('div');
  mobileActions.className = 'chat-mobile-overscroll-actions';
  mobileActions.setAttribute('aria-label', t('logs.moreActionsAria'));
  mobileActions.inert = true;
  const statusLabel = document.createElement('div');
  statusLabel.className = 'chat-mobile-menu-status';
  // Column order (top to bottom): AI row, static row, actions. The drawer is anchored to the
  // bottom, so height changes of the AI row never move the static chips below it.
  const aiReplies = document.createElement('div');
  aiReplies.className = 'chat-mobile-ai-replies';
  aiReplies.setAttribute('role', 'group');
  aiReplies.hidden = true;
  const aiList = document.createElement('div');
  aiList.className = 'chat-mobile-ai-replies-list';
  const aiRefreshButton = document.createElement('cr-icon-button');
  aiRefreshButton.className = 'chat-mobile-ai-replies-refresh';
  aiRefreshButton.dataset.aiQuickReplyRefresh = '';
  const aiRefreshIcon = document.createElement('span');
  aiRefreshIcon.className = 'mdi mdi-refresh';
  aiRefreshIcon.setAttribute('aria-hidden', 'true');
  aiRefreshButton.append(aiRefreshIcon);
  aiReplies.append(aiList, aiRefreshButton);
  const quickReplies = document.createElement('div');
  quickReplies.className = 'chat-mobile-quick-replies';
  quickReplies.setAttribute('role', 'group');
  const actionRow = document.createElement('div');
  actionRow.className = 'chat-mobile-action-row';
  // Multi-select bar: shown while at least one chip is selected by a long press.
  const multiBar = document.createElement('div');
  multiBar.className = 'chat-mobile-quick-multi';
  multiBar.setAttribute('role', 'group');
  multiBar.hidden = true;
  const multiCount = document.createElement('span');
  multiCount.className = 'chat-mobile-quick-multi-count';
  multiCount.setAttribute('role', 'status');
  const appendMultiButton = (action, icon, label, title, variant) => {
    const button = document.createElement('cr-bar-button');
    if (variant) button.setAttribute('variant', variant);
    button.dataset.quickMulti = action;
    button.title = title;
    const iconEl = document.createElement('span');
    iconEl.className = `mdi ${icon}`;
    iconEl.setAttribute('aria-hidden', 'true');
    const labelEl = document.createElement('span');
    labelEl.textContent = label;
    button.append(iconEl, labelEl);
    multiBar.appendChild(button);
  };
  multiBar.appendChild(multiCount);
  appendMultiButton('series', 'mdi-playlist-play', t('quickReplies.multiSeries'), t('quickReplies.multiSeriesTitle'));
  appendMultiButton('joined', 'mdi-message-text-outline', t('quickReplies.multiJoined'), t('quickReplies.multiJoinedTitle'));
  appendMultiButton('cancel', 'mdi-close', t('quickReplies.multiCancel'), t('quickReplies.multiCancel'));
  mobileActions.append(statusLabel, multiBar, aiReplies, quickReplies, actionRow);
  /** Selected reply texts in the order they were picked. */
  /** @type {string[]} */
  let multiSelected = [];
  /** Chip the last multi-select hold toggled; a longer hold on it reverts that and shows the reason. */
  let multiToggledChip = null;
  const syncMultiSelect = () => {
    const present = new Set();
    for (const chip of mobileActions.querySelectorAll('[data-quick-reply]')) {
      const picked = multiSelected.includes(/** @type {HTMLElement} */ (chip).dataset.quickReply || '')
        && !aiChipItems.has(chip);
      chip.classList.toggle('is-selected', picked);
      chip.setAttribute('aria-pressed', picked ? 'true' : 'false');
      if (picked) present.add(/** @type {HTMLElement} */ (chip).dataset.quickReply);
    }
    multiSelected = multiSelected.filter((text) => present.has(text));
    multiBar.hidden = multiSelected.length === 0;
    mobileActions.classList.toggle('is-multi-select', multiSelected.length > 0);
    multiCount.textContent = t('quickReplies.multiCount', { count: multiSelected.length });
  };
  const toggleMultiSelect = (chip) => {
    const text = chip.dataset.quickReply || '';
    if (!text || aiChipItems.has(chip)) return;
    if (!multiSelected.includes(text) && learnsQuickReplies()) countReplyClick(chat, chipSources.get(chip));
    multiSelected = multiSelected.includes(text) ? multiSelected.filter((item) => item !== text) : [...multiSelected, text];
    syncMultiSelect();
  };
  const clearMultiSelect = () => {
    if (!multiSelected.length) return;
    multiSelected = [];
    syncMultiSelect();
  };
  /** AI chip → its suggestion, so a click on an action chip knows the action to carry out. */
  const aiChipItems = new WeakMap();
  const chipSources = new WeakMap();
  const createReplyButton = (item) => {
    const button = document.createElement('cr-bar-button');
    button.dataset.quickReply = item.text;
    button.dataset.quickReplySource = item.source;
    button.title = item.text;
    if (item.source === 'ai') {
      // The chip shows the short label; a click inserts the full text (or runs the action click).
      const actionType = item.mode === 'action' && AI_QUICK_REPLY_ACTION_ICONS[item.action?.type] ? item.action.type : '';
      const mode = actionType ? 'action' : (AI_QUICK_REPLY_MODE_ICONS[item.mode] ? item.mode : 'answer');
      button.dataset.quickReplyMode = mode;
      if (actionType) {
        button.dataset.quickReplyAction = actionType;
        aiChipItems.set(button, item);
      }
      button.title = describeAiQuickReply(item);
      chipSources.set(button, item.sources);
      const iconEl = document.createElement('span');
      const icon = actionType ? AI_QUICK_REPLY_ACTION_ICONS[actionType] : AI_QUICK_REPLY_MODE_ICONS[mode];
      iconEl.className = `mdi ${icon} chat-mobile-quick-reply-ai-icon${actionType ? ' is-action' : ''}`;
      iconEl.setAttribute('aria-hidden', 'true');
      const labelEl = document.createElement('span');
      labelEl.textContent = item.label || item.text;
      button.append(iconEl);
      for (const source of item.sources || []) {
        const { provider, model, usd } = source;
        const logo = { 'claude-api': 'claude', claude: 'claude', openai: 'codex', codex: 'codex',
          deepseek: 'deepseek', ollama: 'ollama', openrouter: 'openrouter', qwen: 'qwen' }[provider];
        const badge = document.createElement(logo ? 'img' : 'span');
        if (badge instanceof HTMLImageElement) {
          badge.src = '/harness-icons/' + logo + '.svg';
          badge.width = badge.height = 15;
          badge.alt = provider === 'ollama' ? 'Ollama' : provider;
        } else {
          badge.textContent = provider;
        }
        badge.title = provider + ' · ' + model + ' · ' + t('quickReplies.generationCost', {
          cost: Number.isFinite(usd) ? usd.toFixed(6) + ' USD' : '—',
        });
        button.append(badge);
      }
      button.append(labelEl);
    } else {
      button.textContent = item.text;
    }
    return button;
  };
  let renderedReplies = '';
  let renderedAiReplies = '';
  let aiFetchToken = 0;
  // AI fetch lifecycle of the current drawer opening; reset when the drawer has closed.
  let aiLoading = false;
  let aiFailed = false;
  let failedProviders = [];
  /** @type {{ label: string, kind: string, tab: string, status: number } | null} */
  let aiIssue = null;
  let aiErrorKey = 'quickReplies.aiError';
  let aiSettled = false;
  let localOnly = false;
  function readyLocalStep() {
    const ai = getChatQuickRepliesConfig().aiSuggestions;
    if (!learnsQuickReplies() || !ai.smartPair || ai.provider !== 'compare'
      || hasLiveHarnessWork(chat) || isChatArchived(chat)) return '';
    const trusted = trustedSteps(chat);
    if (!trusted.length) return '';
    let prediction;
    const steps = localNextSteps(container, chat, ai, [], getStaticQuickReplyItems(chat).map(item => item.text), true, value => { prediction = value; });
    return steps.length && trusted.includes(prediction.id) ? prediction.id : '';
  }
  let lastPreferences = '';
  let publishQueue = Promise.resolve();
  function publishPreferences() {
    const ai = getChatQuickRepliesConfig().aiSuggestions;
    if (!chat.id || !ai.smartPair || ai.provider !== 'compare' || !Array.isArray(ai.comparison)) return;
    try {
      const url = '/api/chats/' + encodeURIComponent(chat.id) + '/quick-replies/preferences';
      const trusted = trustedSteps(chat);
      const body = JSON.stringify({ models: pairPreferences(chat, ai.comparison), ...(trusted.length ? { trusted } : {}) });
      if (lastPreferences === url + body) return;
      lastPreferences = url + body;
      publishQueue = publishQueue.then(async () => {
        await apiFetchJson(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }, 'quickReplyPreferences');
      }).catch(() => { lastPreferences = ''; });
    } catch { /* Local storage can be disabled. */ }
  }
  const renderAiReplies = () => {
    const enabled = isChatQuickRepliesAiEnabled() && !!chat?.id;
    const items = getAiQuickReplyItems(chat, null, Array.from(aiReplies.querySelectorAll('[data-quick-reply]'),
      button => button.getAttribute('data-quick-reply')));
    let prediction = null;
    if (enabled && aiSettled && !aiLoading && !hasLiveHarnessWork(chat) && !isChatArchived(chat)
      && !getCachedAiQuickReplies(chat.id).some(item => item.mode === 'answer' || item.action)) {
      items.push(...localNextSteps(container, chat, getChatQuickRepliesConfig().aiSuggestions, items,
        getStaticQuickReplyItems(chat).map(item => item.text), learnsQuickReplies(),
        aiFailed || (!items.length && !localOnly) ? null : value => { prediction = value; }));
    }
    const row = resolveAiQuickReplyRowState({ enabled, loading: aiLoading, failed: aiFailed, settled: aiSettled, items });
    if (!learnsQuickReplies()) forgetReplies(chat);
    else if (!mobileActions.inert && (!aiLoading || row.items.length)) {
      showReplies(chat, row.items, publishPreferences, prediction);
      publishPreferences();
    }
    const key = JSON.stringify([row, localOnly, failedProviders, aiIssue, aiFailed, aiErrorKey]);
    if (key === renderedAiReplies) return false;
    renderedAiReplies = key;
    aiReplies.hidden = row.state === 'hidden';
    aiReplies.dataset.state = row.state;
    syncStaticRowHidden();
    aiReplies.setAttribute('aria-label', t('quickReplies.aiRowLabel'));
    aiReplies.setAttribute('aria-busy', row.busy ? 'true' : 'false');
    const refreshLabel = t(aiFailed ? 'quickReplies.aiRetry' : 'quickReplies.aiRefresh');
    aiRefreshButton.title = refreshLabel;
    aiRefreshButton.setAttribute('aria-label', refreshLabel);
    aiRefreshButton.toggleAttribute('disabled', row.busy);
    aiRefreshButton.classList.toggle('is-loading', row.busy);
    hideAiWhy();
    aiList.replaceChildren();
    if (aiFailed && row.state !== 'hidden') {
      const warning = document.createElement('span');
      warning.className = 'chat-mobile-ai-replies-placeholder';
      warning.setAttribute('role', 'status');
      const message = aiIssue?.kind === 'forbidden' || aiIssue?.status === 403 ? 'quickReplies.aiForbidden'
        : aiIssue?.kind === 'auth' ? 'quickReplies.aiAuthError'
        : aiIssue?.kind === 'missingKey' ? 'quickReplies.aiMissingKey'
        : aiIssue?.kind === 'subscription' ? 'quickReplies.aiSubscription'
        : aiIssue?.kind === 'limit' ? 'quickReplies.aiLimitError' : 'quickReplies.aiProviderError';
      warning.textContent = aiIssue ? t(message, {
        provider: aiIssue.status ? `${aiIssue.label} (${aiIssue.status})` : aiIssue.label,
      }) : t(aiErrorKey);
      aiList.appendChild(warning);
      const retry = document.createElement('cr-bar-button');
      retry.dataset.aiQuickReplyRefresh = '';
      retry.textContent = refreshLabel;
      aiList.appendChild(retry);
      const settings = document.createElement('cr-bar-button');
      settings.textContent = t('quickReplies.aiSettings');
      settings.addEventListener('click', () => {
        void navigateSpa({ panel: 'settings', settingsTab: aiIssue?.tab || 'chat-quick-replies' }, { explicit: true });
      });
      aiList.appendChild(settings);
    }
    if (row.state === 'ready') {
      for (const item of row.items) aiList.appendChild(createReplyButton(item));
      if (localOnly) {
        const more = document.createElement('cr-bar-button');
        more.dataset.aiQuickReplyRefresh = '';
        more.textContent = t('quickReplies.showMoreAi');
        aiList.appendChild(more);
      }
    } else if (row.state === 'loading') {
      // Skeletons are decorative and not clickable; screen readers get one status text instead.
      for (let i = 0; i < 3; i++) {
        const skeleton = document.createElement('span');
        skeleton.className = 'chat-mobile-ai-reply-skeleton';
        skeleton.setAttribute('aria-hidden', 'true');
        aiList.appendChild(skeleton);
      }
      const status = document.createElement('span');
      status.className = 'cr-visually-hidden';
      status.setAttribute('role', 'status');
      status.textContent = t('quickReplies.aiLoading');
      aiList.appendChild(status);
    } else if (row.state === 'empty') {
      const placeholder = document.createElement('span');
      placeholder.className = 'chat-mobile-ai-replies-placeholder';
      placeholder.textContent = t('quickReplies.aiEmpty');
      aiList.appendChild(placeholder);
    }
    if (failedProviders.length && !aiLoading && !aiFailed) {
      const warning = document.createElement('span');
      warning.className = 'chat-mobile-ai-replies-placeholder';
      warning.textContent = t('quickReplies.partialFailure', { providers: failedProviders.join(', ') });
      aiList.appendChild(warning);
    }
    syncMultiSelect();
    return true;
  };
  // The `single` layout shows one row: static replies first, then the AI chips and the refresh
  // button at its end (never before the static ones). The `rows` layout keeps the AI row above.
  function placeAiRow() {
    const single = getAiQuickReplyLayout() === 'single';
    aiReplies.classList.toggle('is-inline', single);
    if (single) {
      if (quickReplies.lastElementChild !== aiReplies) quickReplies.append(aiReplies);
    } else {
      if (aiReplies.parentElement !== mobileActions) mobileActions.insertBefore(aiReplies, quickReplies);
    }
  }
  function syncStaticRowHidden() {
    const hasStatic = !!quickReplies.querySelector(':scope > [data-quick-reply]');
    const hostsAi = aiReplies.parentElement === quickReplies && !aiReplies.hidden;
    quickReplies.hidden = !hasStatic && !hostsAi;
  }
  const refreshQuickReplies = () => {
    placeAiRow();
    const aiChanged = renderAiReplies();
    const items = getStaticQuickReplyItems(chat);
    quickReplies.setAttribute('aria-label', t('quickReplies.title'));
    const key = JSON.stringify(items);
    if (key === renderedReplies) {
      syncStaticRowHidden();
      return aiChanged;
    }
    renderedReplies = key;
    // Replace only the static chips: in the `single` layout the AI row lives at the row's end.
    for (const el of quickReplies.querySelectorAll(':scope > [data-quick-reply]')) el.remove();
    quickReplies.prepend(...items.map(createReplyButton));
    syncMultiSelect();
    syncStaticRowHidden();
    return true;
  };
  // Re-anchor the open drawer after its height changed (the AI row appeared or collapsed).
  // A running open animation is retargeted instead of being cut short.
  const syncOpenSlide = () => {
    if (actionsOpen) setSlide(getOpenDistance(), slideAnimating);
  };
  /** @param {(chatId: string) => Promise<any>} request */
  const fetchAiQuickReplies = (request = getChatQuickReplySuggestions) => {
    if (!isChatQuickRepliesAiEnabled() || !chat?.id) return;
    const localStep = request === getChatQuickReplySuggestions ? readyLocalStep() : '';
    localOnly = false;
    const token = ++aiFetchToken;
    const id = chat.id;
    aiErrorKey = 'quickReplies.aiError';
    aiLoading = true;
    aiFailed = false;
    aiIssue = null;
    // The caller (drawer open or the refresh button) re-anchors the slide after this render.
    renderAiReplies();
    const finish = (failed) => {
      if (token !== aiFetchToken) return;
      aiLoading = false;
      aiFailed = failed;
      aiSettled = true;
      if (renderAiReplies()) syncOpenSlide();
    };
    void Promise.resolve()
      .then(() => request === getChatQuickReplySuggestions
        ? loadQuickRepliesWithRetry(() => getChatQuickReplySuggestions(id, { localStep }), () =>
          token === aiFetchToken && actionsOpen && pane.isConnected && chat.id === id && isChatQuickRepliesAiEnabled())
        : request(id))
      .then(async (json) => {
        if (token !== aiFetchToken || chat.id !== id) return;
        if (json?.source === 'local_step' && (!localStep || readyLocalStep() !== localStep)) {
          json = await getChatQuickReplySuggestions(id);
        }
        while (json?.ok && json.source === 'partial' && json.progress > 0) {
          if (token !== aiFetchToken || chat.id !== id || !isChatQuickRepliesAiEnabled()) return;
          failedProviders = [];
          setCachedAiQuickReplies(id, json.suggestions, json);
          if (renderAiReplies()) syncOpenSlide();
          json = await getChatQuickReplySuggestions(id, { after: json.progress });
        }
        if (token !== aiFetchToken || chat.id !== id) return;
        if (!json?.ok || !Array.isArray(json.suggestions)) { finish(true); return; }
        localOnly = json.source === 'local_step';
        failedProviders = json.meta?.failed || [];
        if (json.source === 'error' || json.source === 'unavailable') {
          aiIssue = json.issue || null;
          if (json.source === 'unavailable') {
            aiErrorKey = json.reason === 'http_only' ? 'quickReplies.aiSubscription' : 'quickReplies.aiUnavailable';
          }
          if (json.suggestions.length) setCachedAiQuickReplies(chat.id, json.suggestions, json);
          finish(true);
          return;
        }
        setCachedAiQuickReplies(chat.id, json.suggestions, json);
        finish(false);
      }).catch(error => {
        if (token !== aiFetchToken) return;
        if (error instanceof TypeError) aiErrorKey = 'quickReplies.aiConnection';
        if (error?.name === 'AbortError') aiErrorKey = 'quickReplies.aiTimeout';
        finish(true);
      });
  };
  // The reserved AI row collapses only once the drawer is closed, so nothing jumps while it is open.
  const resetAiRowAfterClose = () => {
    aiFetchToken++;
    aiLoading = false;
    aiFailed = false;
    aiIssue = null;
    aiSettled = false;
    localOnly = false;
    renderAiReplies();
    clearMultiSelect();
    hideAiWhy();
  };
  // Long press on an AI chip (touch): show why it was suggested, and swallow the click that
  // may follow so the hold does not also insert the reply.
  /** @type {{ timer: number, x: number, y: number } | null} */
  let aiLongPress = null;
  let suppressAiClick = false;
  // "Why this suggestion?" popover. It lives on <body> and is positioned next to the chip, so the
  // drawer's clipping and scrolling rows can never cut it off.
  /** @type {{ el: HTMLElement, stop: () => void } | null} */
  let aiWhyPopover = null;
  function hideAiWhy() {
    if (!aiWhyPopover) return;
    aiWhyPopover.stop();
    aiWhyPopover.el.remove();
    aiWhyPopover = null;
    document.removeEventListener('pointerdown', onOutsideWhy, true);
  }
  function onOutsideWhy(event) {
    if (aiWhyPopover && !(event.target instanceof Node && aiWhyPopover.el.contains(event.target))) hideAiWhy();
  }
  /** @param {HTMLElement} chip */
  function showAiWhy(chip) {
    hideAiWhy();
    const [title, ...lines] = String(chip.title || '').split('\n');
    const el = document.createElement('div');
    el.className = 'chat-ai-reply-why';
    el.setAttribute('role', 'status');
    const titleEl = document.createElement('div');
    titleEl.className = 'chat-ai-reply-why-title';
    titleEl.textContent = title;
    el.appendChild(titleEl);
    for (const line of lines) {
      const lineEl = document.createElement('div');
      lineEl.className = 'chat-ai-reply-why-line';
      lineEl.textContent = line;
      el.appendChild(lineEl);
    }
    const mode = chip.dataset.quickReplyMode;
    if (learnsQuickReplies() && mode !== 'action' && (mode !== 'answer' || chipSources.get(chip)?.length)) {
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', title);
      const controls = document.createElement('div');
      controls.className = 'cr-row';
      el.addEventListener('keydown', event => {
        if (event.key === 'Escape') {
          hideAiWhy();
          chip.focus();
        }
      });
      const done = () => controls.replaceChildren(t('quickReplies.rated'));
      if (chip.dataset.rated) done();
      else for (const [label, delta] of [['rateUp', 1], ['rateDown', -1]]) {
        const button = document.createElement('cr-bar-button');
        button.textContent = t('quickReplies.' + label);
        button.addEventListener('click', () => {
          if (!rateReply(chat, mode, delta, chipSources.get(chip))) {
            controls.replaceChildren(t('quickReplies.qualityUnavailable'));
            return;
          }
          publishPreferences();
          chip.dataset.rated = 'true';
          done();
        });
        controls.append(button);
      }
      el.append(controls);
    }
    const arrowEl = document.createElement('div');
    arrowEl.className = 'chat-ai-reply-why-arrow';
    el.appendChild(arrowEl);
    document.body.appendChild(el);
    const place = () => {
      void computePosition(chip, el, {
        placement: 'top',
        strategy: 'fixed',
        middleware: [offset(10), flip({ padding: 8 }), shift({ padding: 8 }), arrow({ element: arrowEl, padding: 10 })],
      }).then(({ x, y, placement, middlewareData }) => {
        if (aiWhyPopover?.el !== el) return;
        el.style.left = `${x}px`;
        el.style.top = `${y}px`;
        el.dataset.placement = placement;
        const a = middlewareData.arrow;
        arrowEl.style.left = a?.x != null ? `${a.x}px` : '';
        arrowEl.style.top = a?.y != null ? `${a.y}px` : '';
      });
    };
    aiWhyPopover = { el, stop: autoUpdate(chip, el, place) };
    document.addEventListener('pointerdown', onOutsideWhy, true);
  }
  const cancelAiLongPress = () => {
    if (!aiLongPress) return;
    clearTimeout(aiLongPress.timer);
    aiLongPress = null;
  };
  aiList.addEventListener('touchstart', (event) => {
    cancelAiLongPress();
    suppressAiClick = false;
    hideAiWhy();
    const chip = event.target instanceof Element ? event.target.closest('[data-quick-reply-source="ai"]') : null;
    const touch = event.changedTouches[0];
    if (!chip || !touch) return;
    aiLongPress = {
      x: touch.clientX,
      y: touch.clientY,
      timer: window.setTimeout(() => {
        aiLongPress = null;
        suppressAiClick = true;
        // A plain chip was selected by the shorter hold; this longer one asks for the reason instead.
        if (multiToggledChip === chip) {
          multiToggledChip = null;
          toggleMultiSelect(/** @type {HTMLElement} */ (chip));
        }
        showAiWhy(/** @type {HTMLElement} */ (chip));
        navigator.vibrate?.(10);
      }, AI_WHY_LONG_PRESS_MS),
    };
  }, { passive: true });
  aiList.addEventListener('touchmove', (event) => {
    const touch = event.changedTouches[0];
    if (!aiLongPress || !touch) return;
    if (Math.hypot(touch.clientX - aiLongPress.x, touch.clientY - aiLongPress.y) > AI_WHY_MOVE_TOLERANCE_PX) cancelAiLongPress();
  }, { passive: true });
  aiList.addEventListener('touchend', () => {
    cancelAiLongPress();
    if (suppressAiClick) window.setTimeout(() => { suppressAiClick = false; }, 500);
  }, { passive: true });
  aiList.addEventListener('touchcancel', cancelAiLongPress, { passive: true });
  // The browser's own long-press menu would cover the explanation.
  mobileActions.addEventListener('contextmenu', (event) => {
    const chip = event.target instanceof Element && event.target.closest('[data-quick-reply]');
    if (!chip) return;
    event.preventDefault();
    if (chip instanceof HTMLElement && chip.dataset.quickReplySource === 'ai' && !aiLongPress) {
      showAiWhy(chip);
      if (!event.button) aiWhyPopover?.el.querySelector('cr-bar-button')?.focus();
    }
  });
  // Long press on any plain reply chip (touch or mouse) starts multi-select; the click that ends
  // the hold is swallowed so it does not also insert the reply.
  /** @type {{ timer: number, x: number, y: number, chip: HTMLElement } | null} */
  let multiPress = null;
  let suppressMultiClick = false;
  const cancelMultiPress = () => {
    if (!multiPress) return;
    clearTimeout(multiPress.timer);
    multiPress = null;
  };
  mobileActions.addEventListener('pointerdown', (event) => {
    cancelMultiPress();
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    const chip = event.target instanceof Element ? event.target.closest('[data-quick-reply]') : null;
    if (!(chip instanceof HTMLElement) || aiChipItems.has(chip)) return;
    suppressMultiClick = false;
    multiToggledChip = null;
    multiPress = {
      x: event.clientX,
      y: event.clientY,
      chip,
      timer: window.setTimeout(() => {
        multiPress = null;
        suppressMultiClick = true;
        multiToggledChip = chip;
        toggleMultiSelect(chip);
        navigator.vibrate?.(10);
      }, MULTI_SELECT_LONG_PRESS_MS),
    };
  });
  mobileActions.addEventListener('pointermove', (event) => {
    if (multiPress && Math.hypot(event.clientX - multiPress.x, event.clientY - multiPress.y) > AI_WHY_MOVE_TOLERANCE_PX) cancelMultiPress();
  });
  for (const type of ['pointerup', 'pointercancel', 'pointerleave']) mobileActions.addEventListener(type, cancelMultiPress);
  mobileActions.addEventListener('pointerup', () => {
    if (suppressMultiClick) window.setTimeout(() => { suppressMultiClick = false; }, 500);
  });
  refreshQuickReplies();
  const appendActionButton = (action, variant, icon, label) => {
    const button = document.createElement('cr-bar-button');
    if (variant) button.setAttribute('variant', variant);
    button.dataset.chatAction = action;
    const iconEl = document.createElement('span');
    iconEl.className = `mdi ${icon}`;
    iconEl.setAttribute('aria-hidden', 'true');
    const labelEl = document.createElement('span');
    labelEl.className = 'chat-mobile-action-label';
    labelEl.textContent = label;
    button.append(iconEl, labelEl);
    actionRow.appendChild(button);
  };
  appendActionButton('commands', '', 'mdi-lightning-bolt-outline', t('chatComposer.commands'));
  appendActionButton('more', '', 'mdi-dots-horizontal', t('logs.moreActionsTitle'));
  appendActionButton('archive', '', 'mdi-archive-arrow-down-outline', t('chat.archive'));
  appendActionButton('delete', 'danger', 'mdi-delete-outline', t('chat.delete'));
  viewportWrap.appendChild(mobileActions);
  // Pull-up reveal: the chat slides up over actions that sit behind it. A short pull springs
  // back; a long pull (past the commit distance) keeps the actions open.
  const PULL_RESISTANCE = 0.7;
  mobileActions.style.transform = 'translateY(100%)';
  let gesture = null;
  let actionsOpen = false;
  const isAtBottom = () => chat._sdkRichView?.isViewportAtBottom?.() === true;
  // The bar overlaps the chat's bottom padding so the visible gap above the buttons equals
  // GAP_ABOVE_BUTTONS_PX regardless of the padding value in CSS (computed, not hardcoded).
  const GAP_ABOVE_BUTTONS_PX = 10;
  const getBarOverlap = () => Math.max(
    0,
    (parseFloat(getComputedStyle(container).paddingBottom) || 0) - GAP_ABOVE_BUTTONS_PX,
  );
  const getOpenDistance = () => Math.max(0, mobileActions.offsetHeight - getBarOverlap());
  let slidePx = 0;
  let slideFrame = 0;
  let slideAnimating = false;
  const applySlide = (px) => {
    slidePx = px;
    container.style.transform = px ? `translateY(${-px}px)` : '';
    // The action bar rides the chat's bottom edge: it enters from below in step with the slide.
    const barHeight = mobileActions.offsetHeight;
    const openDistance = getOpenDistance();
    // A hidden pane (another chat is active) measures 0px: a pixel offset would then park the
    // bar at translateY(0) and it would show up expanded when the chat is opened again.
    if (px <= 0 || barHeight <= 0 || openDistance <= 0) {
      mobileActions.style.transform = 'translateY(100%)';
      // Fully tucked away: now the reserved AI row may collapse without anything visible jumping.
      if (px <= 0 && !actionsOpen && (aiLoading || aiFailed || aiSettled)) resetAiRowAfterClose();
      return;
    }
    mobileActions.style.transform = `translateY(${barHeight * (1 - px / openDistance)}px)`;
  };
  // One rAF loop writes both transforms in the same frame, so chat and bar cannot drift apart
  // (two independent CSS transitions could finish at different speeds).
  const setSlide = (px, animate) => {
    cancelAnimationFrame(slideFrame);
    container.style.transition = 'none';
    mobileActions.style.transition = 'none';
    slideAnimating = !!animate;
    if (!animate) { applySlide(px); return; }
    const from = slidePx;
    const startedAt = performance.now();
    const step = (now) => {
      const progress = Math.min(1, (now - startedAt) / 200);
      if (progress >= 1) slideAnimating = false;
      applySlide(from + (px - from) * (1 - (1 - progress) ** 3));
      if (progress < 1) slideFrame = requestAnimationFrame(step);
    };
    slideFrame = requestAnimationFrame(step);
  };
  // The bar's offset is derived from its height, so any height change of an open drawer (AI row
  // states, wrapped chips, late fonts) must re-anchor it before paint; otherwise the whole
  // drawer, static chips included, would shift down until the next explicit sync.
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(() => {
      if (actionsOpen && !gesture) syncOpenSlide();
    }).observe(mobileActions);
  }
  const setActionsOpen = (open) => {
    actionsOpen = open;
    cancelAiLongPress();
    hideAiWhy();
    mobileActions.inert = !open;
    viewportWrap.classList.toggle('chat-mobile-actions-open', open);
    if (open) {
      refreshQuickReplies();
      fetchAiQuickReplies();
      refreshArchiveButton();
      chat._sdkRichView?.scrollToBottom({ force: true });
    }
    setSlide(open ? getOpenDistance() : 0, true);
  };
  const refreshArchiveButton = () => {
    mobileActions.querySelector('[data-chat-action="commands"]')?.toggleAttribute('disabled', pane._sendBar?.input?.readOnly === true);
    const archiveButton = mobileActions.querySelector('[data-chat-action="archive"]');
    if (!archiveButton) return;
    // The operator thread has no archive action.
    /** @type {HTMLElement} */ (archiveButton).hidden = !operatorChatActions(chat).archive;
    const archived = isChatArchived(chat);
    archiveButton.querySelector('.chat-mobile-action-label').textContent = t(archived ? 'chat.restore' : 'chat.archive');
    archiveButton.querySelector('.mdi')?.classList.toggle('mdi-archive-arrow-up-outline', archived);
    archiveButton.querySelector('.mdi')?.classList.toggle('mdi-archive-arrow-down-outline', !archived);
  };
  viewportWrap.addEventListener('touchstart', (event) => {
    refreshQuickReplies();
    const touch = event.changedTouches[0];
    if (!touch || mobileActions.contains(/** @type {Node} */ (event.target))) { gesture = null; return; }
    // A drag inside a nested scroller (e.g. a plan inside a chat widget) scrolls that element;
    // the pull-up would otherwise preventDefault it once the chat itself sits at the bottom.
    if (startsInNestedScroller(event, container)) { gesture = null; return; }
    gesture = { startY: touch.clientY, anchorY: actionsOpen || isAtBottom() ? touch.clientY : null, committed: false };
    watchDetachedTouchEnd(event);
  }, { passive: true });
  viewportWrap.addEventListener('touchmove', (event) => {
    const touch = event.changedTouches[0];
    if (!gesture || !touch) return;
    if (gesture.anchorY == null) {
      if (!isAtBottom()) return;
      gesture.anchorY = touch.clientY;
    }
    const height = getOpenDistance();
    const base = actionsOpen ? height : 0;
    const pull = (gesture.anchorY - touch.clientY) * PULL_RESISTANCE;
    // While the bar is open or being pulled the drag belongs to the slide, not to chat scrolling
    // (a small scroll would eat the bottom padding and leave the gap above the buttons shrunk).
    if ((actionsOpen || pull > 0) && event.cancelable) event.preventDefault();
    const shown = Math.max(0, Math.min(height, base + pull));
    if (!actionsOpen && pull <= 0) { setSlide(0, false); return; }
    refreshArchiveButton();
    setSlide(shown, false);
    // Commit once the pull is well past the fully revealed bar.
    const committed = !actionsOpen ? pull >= Math.min(height * 1.35, 90) : pull > -height * 0.5;
    if (committed !== gesture.committed) {
      gesture.committed = committed;
      if (committed && !actionsOpen) navigator.vibrate?.(15);
    }
  }, { passive: false });
  const finishGesture = () => {
    if (!gesture) return;
    const wasCommitted = gesture.committed;
    const moved = gesture.anchorY != null;
    gesture = null;
    if (!moved) return;
    setActionsOpen(actionsOpen ? wasCommitted : wasCommitted);
  };
  // Touch events stay bound to the node the finger landed on. A streaming re-render can remove
  // that node mid-drag, and then they no longer bubble to the viewport: finish the gesture from
  // the node itself, otherwise the drawer stays half open.
  function watchDetachedTouchEnd(startEvent) {
    const target = startEvent.composedPath()[0];
    if (!(target instanceof EventTarget)) return;
    const onEnd = () => {
      target.removeEventListener('touchend', onEnd);
      target.removeEventListener('touchcancel', onEnd);
      if (target instanceof Node && !target.isConnected) finishGesture();
    };
    target.addEventListener('touchend', onEnd, { passive: true });
    target.addEventListener('touchcancel', onEnd, { passive: true });
  }
  viewportWrap.addEventListener('touchend', finishGesture, { passive: true });
  container.addEventListener('click', () => { if (actionsOpen) setActionsOpen(false); });
  // A quick flick can scroll the chat away from the bottom while the bar is open (or being
  // pulled); the bar belongs to the bottom edge only, so tuck it away as soon as that happens.
  container.addEventListener('scroll', () => {
    if (!actionsOpen && slidePx <= 0) return;
    if (isAtBottom()) return;
    gesture = null;
    setActionsOpen(false);
  }, { passive: true });
  // Switching to another chat deactivates this pane: reset the bar at once (no animation) so it
  // is already closed when the user comes back.
  new MutationObserver(() => {
    if (pane.classList.contains('active') || (!actionsOpen && slidePx <= 0)) return;
    gesture = null;
    actionsOpen = false;
    mobileActions.inert = true;
    viewportWrap.classList.remove('chat-mobile-actions-open');
    setSlide(0, false);
  }).observe(pane, { attributes: true, attributeFilter: ['class'] });
  // Typing starts (send bar focused, soft keyboard opens): tuck the action bar away.
  pane.addEventListener('focusin', (event) => {
    if (actionsOpen && event.target instanceof Element && event.target.classList.contains('send-keys-input')) setActionsOpen(false);
  });
  viewportWrap.addEventListener('touchcancel', finishGesture, { passive: true });
  // Desktop counterpart of the pull-up: scrolling further down (mouse wheel or touchpad) while the
  // chat already sits at the bottom slides it up over the drawer; scrolling up closes the drawer.
  // A wheel stream counts as one gesture until it has been idle for WHEEL_IDLE_MS, so touchpad
  // momentum after a commit cannot close or reopen the drawer right away.
  const WHEEL_RESISTANCE = 0.5;
  const WHEEL_IDLE_MS = 220;
  let wheelPull = 0;
  let wheelLocked = false;
  let wheelIdleTimer = 0;
  const endWheelGesture = () => {
    wheelIdleTimer = 0;
    wheelLocked = false;
    if (wheelPull <= 0) return;
    wheelPull = 0;
    if (!actionsOpen) setSlide(0, true);
  };
  viewportWrap.addEventListener('wheel', (event) => {
    if (event.ctrlKey || gesture || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    if (mobileActions.contains(/** @type {Node} */ (event.target))) return;
    if (startsInNestedScroller(/** @type {any} */ (event), container)) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? container.clientHeight : 1;
    const delta = event.deltaY * unit;
    if (!actionsOpen && wheelPull <= 0 && (delta <= 0 || !isAtBottom())) return;
    if (event.cancelable) event.preventDefault();
    clearTimeout(wheelIdleTimer);
    wheelIdleTimer = window.setTimeout(endWheelGesture, WHEEL_IDLE_MS);
    if (wheelLocked) return;
    if (actionsOpen) {
      if (delta < 0) {
        wheelLocked = true;
        setActionsOpen(false);
      }
      return;
    }
    const height = getOpenDistance();
    wheelPull = Math.max(0, wheelPull + delta * WHEEL_RESISTANCE);
    if (wheelPull >= Math.min(height * 1.35, 90)) {
      wheelPull = 0;
      wheelLocked = true;
      refreshArchiveButton();
      setActionsOpen(true);
      return;
    }
    refreshArchiveButton();
    setSlide(Math.min(height, wheelPull), false);
  }, { passive: false });
  mobileActions.addEventListener('click', (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const multiButton = /** @type {HTMLElement | null} */ (event.target.closest('[data-quick-multi]'));
    if (multiButton) {
      const mode = multiButton.dataset.quickMulti;
      if (mode === 'cancel') { clearMultiSelect(); return; }
      if (!learnsQuickReplies()) forgetReplies(chat);
      const sent = sendReplyBatch(chat, multiSelected, mode === 'joined', () =>
        sendChatQuickReplies(pane._sendBar, multiSelected, { mode: mode === 'joined' ? 'joined' : 'series' }));
      if (sent > 0) {
        clearMultiSelect();
        setActionsOpen(false);
      }
      return;
    }
    const replyButton = /** @type {HTMLElement | null} */ (event.target.closest('[data-quick-reply]'));
    if (replyButton) {
      if (suppressMultiClick) {
        suppressMultiClick = false;
        return;
      }
      if (multiSelected.length) {
        // While selecting, a tap toggles the chip; action chips never take part.
        toggleMultiSelect(replyButton);
        return;
      }
      if (suppressAiClick && replyButton.dataset.quickReplySource === 'ai') {
        suppressAiClick = false;
        return;
      }
      const actionItem = aiChipItems.get(replyButton);
      if (actionItem) {
        // Action chips never send a message: they archive the chat (after a cancellable countdown), insert a request, register a skill, open a file or open completion check.
        if (applyAiQuickReplyAction(pane._sendBar, actionItem, {
          registerSkill: registerPickedSkill,
          navigate: navigateSpa,
          integrateTodo: (mode) => {
            const todoId = String(chat?.todoId || '').trim();
            const folder = String(chat?.workspaceFolder || '').trim();
            if (!todoId || !folder) return;
            // The picker is the confirmation: nothing starts until the user chooses an agent.
            void Promise.all([
              import('../../../core/api/index.js'),
              import('../../todo/views/todoRowMenu.js'),
            ]).then(async ([api, menu]) => {
              const data = await api.getTodo(todoId, folder).catch(() => null);
              const item = data?.item || null;
              if (!item?.id) return;
              if (mode === 'verify') menu.openVerifyIntegrationPicker(item);
              else menu.openSmartMergePicker(item, []);
            });
          },
          restartServer: () => {
            // The coordinator's own dialog lists the chats a restart would interrupt and asks to confirm.
            void import('../../../app/serverRestartCoordinator.js').then(({ restartServer }) => restartServer({ source: 'chat-action' }));
          },
          archiveChat: () => {
            // Same guard and cancellable countdown as the drawer's own archive button.
            if (!chat?.id || isChatArchived(chat) || isForkSubtreeBusy(chats, chat.id, hasLiveHarnessWork)) return;
            void requestArchiveChatConfirmed(chat.id, { countdownPane: pane });
          },
          checkCompletion: () => {
            if (!chat?.id || isChatArchived(chat) || !operatorChatActions(chat).archive) return;
            void Promise.all([
              import('../services/chatCompletionCheck.js'),
              import('../services/chatDeleteArchive.js'),
            ]).then(([{ checkChatCompletion }, { finishArchivedChat }]) => {
              void checkChatCompletion(chat.id, finishArchivedChat, { mode: 'immediate' });
            });
          },
        })) {
          setActionsOpen(false);
        }
        return;
      }
      const input = pane._sendBar?.input;
      if (replyButton.dataset.quickReplySource === 'ai' && input && !input.disabled && !input.readOnly) {
        if (learnsQuickReplies()) countReplyClick(chat, chipSources.get(replyButton));
        chooseReply(chat, replyButton.dataset.quickReply);
      }
      if (insertChatQuickReply(pane._sendBar, replyButton.dataset.quickReply)) setActionsOpen(false);
      return;
    }
    const aiRefresh = /** @type {HTMLElement | null} */ (event.target.closest('[data-ai-quick-reply-refresh]'));
    if (aiRefresh) {
      // Regenerates suggestions in place: the drawer stays open and no reply is inserted.
      if (aiRefresh.hasAttribute('disabled')) return;
      fetchAiQuickReplies(refreshChatQuickReplySuggestions);
      syncOpenSlide();
      return;
    }
    const button = /** @type {HTMLElement | null} */ (event.target.closest('[data-chat-action]'));
    if (!button) return;
    const action = button.dataset.chatAction;
    if (action === 'commands') {
      if (pane._sendBar?.input?.readOnly) return;
      setActionsOpen(false);
      pane._sendBar?.setExtraBarVisible?.(true);
      return;
    }
    if (action === 'more') {
      setActionsOpen(false);
      // Deferred: the dropdown closes on any outside click, including this very event bubbling up.
      window.setTimeout(() => document.getElementById('chat-toolbar-more-btn')?.click(), 0);
      return;
    }
    const id = chat.id;
    // A stray swipe-and-tap must not act silently: delete asks first, archive can be cancelled while it counts down.
    if (action === 'delete') {
      requestDeleteChat(id, { forceConfirm: true });
    } else if (isChatArchived(chat)) {
      void requestRestoreChat(id);
    } else if (!isForkSubtreeBusy(chats, id, hasLiveHarnessWork)) {
      void requestArchiveChatConfirmed(id, { countdownPane: pane });
    }
    setActionsOpen(false);
  });
  pane.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || !actionsOpen) return;
    event.preventDefault();
    setActionsOpen(false);
    const trigger = /** @type {HTMLElement | null} */ (pane.querySelector('cr-icon-button.chat-composer-status'));
    trigger?.focus();
  });
  return {
    toggle: () => {
      setActionsOpen(!actionsOpen);
      const firstAction = /** @type {HTMLElement | null} */ (actionRow.querySelector('cr-bar-button'));
      if (actionsOpen) firstAction?.focus();
    },
    setStatus: (meta) => {
      if (statusLabel.textContent !== meta.label) statusLabel.textContent = meta.label;
      statusLabel.title = meta.label;
    },
  };
}
