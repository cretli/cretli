/**
 * Chat action drawer, opened with the composer status button or a mobile pull-up gesture.
 */
import { isChatArchived, isForkSubtreeBusy } from '../../../../lib/chat-tree.js';
import { t } from '../../../i18n/index.js';
import { operatorChatActions } from '../operatorChat.js';
import { hasLiveHarnessWork } from '../chatStatusMeta.js';
import {
  requestArchiveChatConfirmed,
  requestDeleteChat,
  requestRestoreChat,
} from '../services/chatDeleteArchive.js';
import { chats } from '../state/chatRuntimeState.js';
import { getChatQuickReplySuggestions, refreshChatQuickReplySuggestions } from '../../../core/api/index.js';
import { registerPickedSkill } from '../../sendBar/sendBarContextPicker.js';
import { navigateSpa } from '../../../app/appShell/spaNavigationBridge.js';
import {
  AI_QUICK_REPLY_ACTION_ICONS,
  AI_QUICK_REPLY_MODE_ICONS,
  applyAiQuickReplyAction,
  describeAiQuickReply,
  getAiQuickReplyItems,
  getAiQuickReplyLayout,
  getStaticQuickReplyItems,
  insertChatQuickReply,
  isChatQuickRepliesAiEnabled,
  resolveAiQuickReplyRowState,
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

/** Hold time on a touch screen before an AI chip shows "Why this suggestion?" instead of inserting. */
const AI_WHY_LONG_PRESS_MS = 500;
/** Finger travel (px) that turns a hold into a scroll of the chip row. */
const AI_WHY_MOVE_TOLERANCE_PX = 10;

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
  // "Why this suggestion?" bubble for touch screens (desktop uses the chip tooltip). It floats
  // above the AI row, so showing it never changes the drawer height.
  const aiWhy = document.createElement('div');
  aiWhy.className = 'chat-mobile-ai-reply-why';
  aiWhy.setAttribute('role', 'status');
  aiWhy.hidden = true;
  aiReplies.append(aiList, aiRefreshButton, aiWhy);
  const quickReplies = document.createElement('div');
  quickReplies.className = 'chat-mobile-quick-replies';
  quickReplies.setAttribute('role', 'group');
  const actionRow = document.createElement('div');
  actionRow.className = 'chat-mobile-action-row';
  mobileActions.append(statusLabel, aiReplies, quickReplies, actionRow);
  /** AI chip → its suggestion, so a click on an action chip knows the action to carry out. */
  const aiChipItems = new WeakMap();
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
      const iconEl = document.createElement('span');
      const icon = actionType ? AI_QUICK_REPLY_ACTION_ICONS[actionType] : AI_QUICK_REPLY_MODE_ICONS[mode];
      iconEl.className = `mdi ${icon} chat-mobile-quick-reply-ai-icon${actionType ? ' is-action' : ''}`;
      iconEl.setAttribute('aria-hidden', 'true');
      const labelEl = document.createElement('span');
      labelEl.textContent = item.label || item.text;
      button.append(iconEl, labelEl);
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
  let aiSettled = false;
  const renderAiReplies = () => {
    const row = resolveAiQuickReplyRowState({
      enabled: isChatQuickRepliesAiEnabled() && !!chat?.id,
      loading: aiLoading,
      failed: aiFailed,
      settled: aiSettled,
      items: getAiQuickReplyItems(chat),
    });
    const key = JSON.stringify(row);
    if (key === renderedAiReplies) return false;
    renderedAiReplies = key;
    aiReplies.hidden = row.state === 'hidden';
    aiReplies.dataset.state = row.state;
    syncStaticRowHidden();
    aiReplies.setAttribute('aria-label', t('quickReplies.aiRowLabel'));
    aiReplies.setAttribute('aria-busy', row.busy ? 'true' : 'false');
    const refreshLabel = t('quickReplies.aiRefresh');
    aiRefreshButton.title = refreshLabel;
    aiRefreshButton.setAttribute('aria-label', refreshLabel);
    aiRefreshButton.toggleAttribute('disabled', row.busy);
    aiRefreshButton.classList.toggle('is-loading', row.busy);
    hideAiWhy();
    aiList.replaceChildren();
    if (row.state === 'ready') {
      for (const item of row.items) aiList.appendChild(createReplyButton(item));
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
    } else if (row.state === 'empty' || row.state === 'error') {
      const placeholder = document.createElement('span');
      placeholder.className = 'chat-mobile-ai-replies-placeholder';
      placeholder.textContent = t(row.state === 'error' ? 'quickReplies.aiError' : 'quickReplies.aiEmpty');
      aiList.appendChild(placeholder);
    }
    return true;
  };
  // The `single` layout shows one row: static replies first, then the AI chips and the refresh
  // button at its end (never before the static ones). The `rows` layout keeps the AI row above.
  // The "why" bubble then floats above the whole drawer, out of the scrolling chip row.
  function placeAiRow() {
    const single = getAiQuickReplyLayout() === 'single';
    aiReplies.classList.toggle('is-inline', single);
    if (single) {
      if (quickReplies.lastElementChild !== aiReplies) quickReplies.append(aiReplies);
      if (aiWhy.parentElement !== mobileActions) mobileActions.append(aiWhy);
    } else {
      if (aiReplies.parentElement !== mobileActions) mobileActions.insertBefore(aiReplies, quickReplies);
      if (aiWhy.parentElement !== aiReplies) aiReplies.append(aiWhy);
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
    const token = ++aiFetchToken;
    aiLoading = true;
    aiFailed = false;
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
      .then(() => request(chat.id))
      .then((json) => {
        if (token !== aiFetchToken) return;
        if (!json?.ok || !Array.isArray(json.suggestions)) { finish(true); return; }
        setCachedAiQuickReplies(chat.id, json.suggestions, json);
        finish(false);
      }, () => finish(true));
  };
  // The reserved AI row collapses only once the drawer is closed, so nothing jumps while it is open.
  const resetAiRowAfterClose = () => {
    aiFetchToken++;
    aiLoading = false;
    aiFailed = false;
    aiSettled = false;
    renderAiReplies();
  };
  // Long press on an AI chip (touch): show why it was suggested, and swallow the click that
  // may follow so the hold does not also insert the reply.
  /** @type {{ timer: number, x: number, y: number } | null} */
  let aiLongPress = null;
  let suppressAiClick = false;
  function hideAiWhy() {
    aiWhy.hidden = true;
    aiWhy.textContent = '';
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
        aiWhy.textContent = /** @type {HTMLElement} */ (chip).title;
        aiWhy.hidden = false;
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
  // Touching anything else in the drawer dismisses the explanation.
  mobileActions.addEventListener('touchstart', (event) => {
    if (!aiWhy.hidden && !(event.target instanceof Node && aiList.contains(event.target))) hideAiWhy();
  }, { passive: true });
  // The browser's own long-press menu would cover the explanation.
  aiList.addEventListener('contextmenu', (event) => {
    if (event.target instanceof Element && event.target.closest('[data-quick-reply-source="ai"]')) event.preventDefault();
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
    if (!touch || mobileActions.contains(event.target)) { gesture = null; return; }
    // A drag inside a nested scroller (e.g. a plan inside a chat widget) scrolls that element;
    // the pull-up would otherwise preventDefault it once the chat itself sits at the bottom.
    if (startsInNestedScroller(event, container)) { gesture = null; return; }
    gesture = { startY: touch.clientY, anchorY: actionsOpen || isAtBottom() ? touch.clientY : null, committed: false };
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
  mobileActions.addEventListener('click', (event) => {
    if (!(event.target instanceof HTMLElement)) return;
    const replyButton = /** @type {HTMLElement | null} */ (event.target.closest('[data-quick-reply]'));
    if (replyButton) {
      if (suppressAiClick && replyButton.dataset.quickReplySource === 'ai') {
        suppressAiClick = false;
        return;
      }
      const actionItem = aiChipItems.get(replyButton);
      if (actionItem) {
        // Action chips never send automatically: they insert a request, register a skill, open a file or open completion check.
        if (applyAiQuickReplyAction(pane._sendBar, actionItem, {
          registerSkill: registerPickedSkill,
          navigate: navigateSpa,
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
    // Always ask first here: a stray swipe-and-tap must not archive or delete a chat silently.
    if (action === 'delete') {
      requestDeleteChat(id, { forceConfirm: true });
    } else if (isChatArchived(chat)) {
      void requestRestoreChat(id);
    } else if (!isForkSubtreeBusy(chats, id, hasLiveHarnessWork)) {
      void requestArchiveChatConfirmed(id, { forceConfirm: true });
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
