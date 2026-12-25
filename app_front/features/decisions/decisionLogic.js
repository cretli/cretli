import { publishSidebarPref } from '../sidebar/sidebarPrefsSync.js';
/** Gestures are off after the daily cap and on control cards, which must be decided from the opened details. */
export function gesturesAllowed(autonomy) {
  return !autonomy || (autonomy.gesturesLeft > 0 && autonomy.nextIsControl !== true);
}
export function canSwipe(card, autonomy) {
  // A swipe picks one option; a multiple-choice card always needs its ticks and confirm button.
  return gesturesAllowed(autonomy) && card?.status === 'pending' && card.multiple !== true && card.risk === 'low'
    && card.reversible === true && card.humanOnly !== true;
}

export function swipeOption(card, direction, autonomy) {
  if (!canSwipe(card, autonomy)) return null;
  const safe = (option) => option?.risk === 'low' && option.reversible === true;
  if (direction === 'right') return card.options?.find((option) => option.id === card.recommended && safe(option)) || null;
  if (direction === 'left') return card.options?.find((option) => /reject|deny|decline|no|dismiss/i.test(option.id) && safe(option)) || null;
  if (direction === 'up') return card.options?.find((option) => /defer|later|postpone|snooze/i.test(option.id) && safe(option)) || null;
  return null;
}

export function directionForPointer(start, end) {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (Math.abs(dx) < 35 && Math.abs(dy) < 35) return 'tap';
  if (dy < -60 && Math.abs(dy) > Math.abs(dx) && start.onHandle) return 'up';
  if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) return dx > 0 ? 'right' : 'left';
  return null;
}

function priority(card, now) {
  if (card.blocksWork === true || card.blocking === true || ['needs_human', 'permission', 'question', 'plan_approval', 'integration'].includes(card.kind)) return 0;
  const expiry = Date.parse(card.expiresAt || '');
  return Number.isFinite(expiry) && expiry <= now + 60 * 60 * 1000 ? 1 : 2;
}

export const DECISION_SORT_MODE_KEY = 'cretli-decisions-sort-mode';
export const DECISION_SORT_MODES = /** @type {const} */ (['priority', 'newest', 'oldest']);

/**
 * Reads the persisted Decisions sort mode ('priority' | 'newest' | 'oldest'), falling back to 'priority'.
 *
 * @param {{ getItem?: (key: string) => string | null } | null} [storage]
 * @returns {'priority' | 'newest' | 'oldest'}
 */
export function readDecisionSortMode(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    const raw = storage?.getItem?.(DECISION_SORT_MODE_KEY);
    return raw === 'newest' || raw === 'oldest' ? raw : 'priority';
  } catch {
    return 'priority';
  }
}

/**
 * Persists the Decisions sort mode ('priority' | 'newest' | 'oldest').
 *
 * @param {string} mode
 * @param {{ setItem?: (key: string, value: string) => void } | null} [storage]
 */
export function saveDecisionSortMode(mode, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  try {
    const value = mode === 'newest' || mode === 'oldest' ? mode : 'priority';
    storage?.setItem?.(DECISION_SORT_MODE_KEY, value);
  } catch { /* Private browsing may disable storage. */ }
  // Only the real browser storage is synced; tests pass their own stub.
  if (typeof localStorage !== 'undefined' && storage === localStorage) publishSidebarPref('decisionsSortMode');
}

function parseTimestamp(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : null;
}

export function sortDecisions(cards, now = Date.now(), sortMode = 'priority') {
  return [...cards].sort((a, b) => {
    if (sortMode === 'newest' || sortMode === 'oldest') {
      const aTs = parseTimestamp(a.createdAt);
      const bTs = parseTimestamp(b.createdAt);
      if (aTs !== bTs) {
        if (aTs === null) return 1;
        if (bTs === null) return -1;
        return sortMode === 'newest' ? bTs - aTs : aTs - bTs;
      }
      return String(a.id).localeCompare(String(b.id));
    }
    return priority(a, now) - priority(b, now)
      || Date.parse(a.createdAt || '') - Date.parse(b.createdAt || '')
      || String(a.id).localeCompare(String(b.id));
  });
}

export function groupDecisions(cards, now = Date.now(), sortMode = 'priority') {
  const sorted = sortDecisions(cards, now, sortMode);
  const groups = [];
  const byTree = new Map();
  for (const card of sorted) {
    const tree = card.kind === 'integration' && (card.subject?.rootTodoId || card.subject?.treeId || card.subject?.todoRootId);
    const key = tree ? `integration:${tree}` : '';
    if (key && byTree.has(key)) byTree.get(key).cards.push(card);
    else {
      const group = { key: key || card.id, cards: [card], treeId: tree || '' };
      groups.push(group);
      if (key) byTree.set(key, group);
    }
  }
  return groups;
}

/**
 * Key of the (possibly collapsed) group that renders a card, or '' when the card is not listed.
 *
 * @param {Array<Record<string, any>>} cards
 * @param {string} cardId
 * @returns {string}
 */
export function groupKeyOfCard(cards, cardId) {
  const group = groupDecisions(cards.filter((card) => card.status === 'pending'))
    .find((entry) => entry.cards.some((card) => card.id === cardId));
  return group ? group.key : '';
}

/**
 * Collects searchable text tokens from a decision card or history item (id, title,
 * summary, question, rationale, kind, project, linked subject/todo/chat/relation IDs, and options).
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {string}
 */
function decisionSearchHaystack(card) {
  if (!card || typeof card !== 'object') return '';
  const parts = [
    card.id,
    card.title,
    card.summary,
    card.question,
    card.why,
    card.kind,
    card.projectName,
    card.optionId,
  ];
  if (card.subject && typeof card.subject === 'object') {
    for (const value of Object.values(card.subject)) {
      if (typeof value === 'string' || typeof value === 'number') parts.push(value);
    }
  }
  if (Array.isArray(card.todos)) {
    for (const todo of card.todos) {
      if (!todo || typeof todo !== 'object') continue;
      parts.push(todo.id, todo.title);
    }
  }
  if (card.relations && typeof card.relations === 'object') {
    for (const key of ['todoIds', 'supersedes', 'supersededBy']) {
      if (Array.isArray(card.relations[key])) parts.push(...card.relations[key]);
    }
    if (Array.isArray(card.relations.refs)) {
      for (const ref of card.relations.refs) {
        if (ref && typeof ref === 'object') parts.push(ref.type, ref.id);
      }
    }
  }
  if (Array.isArray(card.options)) {
    for (const option of card.options) {
      if (option && typeof option === 'object') parts.push(option.id, option.label, option.effect);
    }
  }
  return parts.filter((value) => value !== null && value !== undefined && value !== '').join(' ').toLowerCase();
}

/**
 * Free-text search over decision cards or history items. Every whitespace-separated token must
 * appear (case-insensitively) in the card's id, text fields, options, or linked subject/relation IDs.
 *
 * @param {Array<Record<string, any>>} cards
 * @param {string} query
 * @returns {Array<Record<string, any>>}
 */
export function filterDecisionsBySearch(cards, query) {
  const list = Array.isArray(cards) ? cards : [];
  const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return list;
  return list.filter((card) => {
    const haystack = decisionSearchHaystack(card);
    return tokens.every((token) => haystack.includes(token));
  });
}

export function attachIntegrationRoots(cards, todos) {
  const byId = new Map((todos || []).map((item) => [item.id, item]));
  const rootId = (id) => {
    let current = byId.get(id);
    const seen = new Set();
    while (current?.parentId && byId.has(current.parentId) && !seen.has(current.parentId)) {
      seen.add(current.parentId);
      current = byId.get(current.parentId);
    }
    return current?.id || '';
  };
  return cards.map((card) => card.kind === 'integration' ? {
    ...card, subject: { ...card.subject, rootTodoId: rootId(card.subject?.todoId) },
  } : card);
}

export function createDecisionQueue(send, { delay = 5000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const pending = new Map();
  function enqueue(card, optionId, reason = '', meta = {}) {
    /** @type {any} */
    const entry = { card, optionId, reason, enqueuedAt: Date.now(), delay, ...meta };
    entry.timer = setTimer(() => { pending.delete(card.id); void send(entry, false); }, delay);
    pending.set(card.id, entry);
    return entry;
  }
  function undo(id) {
    const entry = pending.get(id);
    if (!entry) return false;
    clearTimer(entry.timer);
    pending.delete(id);
    return true;
  }
  /** Ends the undo window early: the human asked to send without waiting. */
  function sendNow(id) {
    const entry = pending.get(id);
    if (!entry) return false;
    clearTimer(entry.timer);
    pending.delete(id);
    void send(entry, false);
    return true;
  }
  function flush() {
    for (const [id, entry] of pending) {
      clearTimer(entry.timer);
      pending.delete(id);
      void send(entry, true);
    }
  }
  return { enqueue, undo, sendNow, flush, pending };
}

export function decisionRequestInit(entry, keepalive) {
  return {
    method: 'POST', keepalive, headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(entry.selectedTodoId && entry.optionId === 'start' ? { selectedTodoId: entry.selectedTodoId } : {}),
      optionId: entry.optionId, expectedRevision: entry.card.revision,
      ...(entry.optionId === '__multi__' && Array.isArray(entry.optionIds) ? { optionIds: entry.optionIds } : {}),
      reason: entry.reason, workspaceFolder: entry.card.workspaceFolder,
      gesture: entry.gesture === true, detailsOpened: entry.detailsOpened === true, openedMs: entry.openedMs,
      // Audit marker of a spoken answer; the server only adds voice refusals for it, never permissions.
      ...(entry.source === 'voice' ? { source: 'voice' } : {}),
    }),
  };
}

export function bindDecisionFlush(queue, page, visibility) {
  const onPageHide = () => queue.flush();
  const onVisibility = () => { if (visibility.visibilityState === 'hidden') queue.flush(); };
  page.addEventListener('pagehide', onPageHide);
  visibility.addEventListener('visibilitychange', onVisibility);
  return () => {
    page.removeEventListener('pagehide', onPageHide);
    visibility.removeEventListener('visibilitychange', onVisibility);
  };
}

export function formatDuration(msValue) {
  if (!Number.isFinite(msValue)) return '–';
  const sec = Math.round(msValue / 1000);
  return sec < 60 ? `${sec}s` : sec < 3600 ? `${Math.round(sec / 60)}m` : `${(sec / 3600).toFixed(1)}h`;
}
export function formatPercent(ratio) {
  return Number.isFinite(ratio) ? `${Math.round(ratio * 100)}%` : '–';
}

/**
 * Formats a decision's `createdAt` ISO timestamp for compact display on cards (relative + clock time
 * within 24 hours, short calendar date + time when older) along with a full localized tooltip.
 *
 * @param {string | null | undefined} iso
 * @param {{ now?: number, locale?: string }} [options]
 * @returns {{ label: string, title: string }}
 */
export function formatDecisionTimestamp(iso, { now = Date.now(), locale = 'en' } = {}) {
  const ts = parseTimestamp(iso);
  if (ts === null) return { label: '', title: '' };
  const date = new Date(ts);
  const nowDate = new Date(now);
  const loc = locale === 'pl' ? 'pl-PL' : locale || 'en-US';
  let title = date.toISOString();
  try {
    title = new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch { /* Fallback to ISO string if Intl options are unsupported. */ }
  const diffSec = Math.round((ts - now) / 1000);
  const absSec = Math.abs(diffSec);
  let clock = '';
  try {
    clock = new Intl.DateTimeFormat(loc, { hour: '2-digit', minute: '2-digit' }).format(date);
  } catch { clock = ''; }
  if (absSec < 24 * 60 * 60) {
    let rel = '';
    try {
      const rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'auto', style: 'short' });
      if (absSec < 60) rel = rtf.format(0, 'minute');
      else if (absSec < 3600) rel = rtf.format(Math.round(diffSec / 60), 'minute');
      else rel = rtf.format(Math.round(diffSec / 3600), 'hour');
    } catch { rel = ''; }
    const label = rel && clock ? `${rel} · ${clock}` : (rel || clock || title);
    return { label, title };
  }
  const sameYear = date.getFullYear() === nowDate.getFullYear();
  let shortDate = title;
  try {
    shortDate = new Intl.DateTimeFormat(loc, {
      day: 'numeric',
      month: 'short',
      ...(sameYear ? {} : { year: 'numeric' }),
      hour: '2-digit',
      minute: '2-digit',
    }).format(date);
  } catch { /* Fallback to title. */ }
  return { label: shortDate, title };
}

/**
 * Returns the originating chat id of a decision card, if any.
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {string}
 */
export function decisionOriginChatId(card) {
  return String(card?.subject?.chatId || card?.origin?.chatId || '').trim();
}

/**
 * Returns a human-readable project/workspace label for a decision card.
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {string}
 */
export function decisionProjectLabel(card) {
  const name = String(card?.projectName || '').trim();
  if (name) return name;
  const folder = String(card?.workspaceFolder || '').replace(/[\\/]+$/, '');
  if (!folder) return '';
  const parts = folder.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

/** Option id of the free-text "Other answer" (sent with a non-empty `reason`). */
export const OTHER_OPTION_ID = '__other__';

/** Client-only queue id: closes the card without an answer (`POST /api/decisions/:id/dismiss`), never sent as an option. */
export const DISMISS_OPTION_ID = '__dismiss__';

/**
 * True for a pending question an agent asked through `decision_request`, which the human may drop without
 * answering. Host gates, todo gates and Watcher cards are excluded: work waits on them, so they need an answer.
 *
 * @param {Record<string, any> | null | undefined} card
 * @returns {boolean}
 */
export function canAbandonQuestion(card) {
  const chatId = card?.subject?.chatId;
  return Boolean(card?.status === 'pending' && chatId && card.producer === chatId
    && String(card.dedupeKey || '').startsWith('request:'));
}

/** Kind answered one card at a time in the backlog review mode (`GET /api/decisions?review=1`). */
export const REVIEW_KIND = 'triage_proposal';

/**
 * Pending backlog-review cards in a decision list (the count shown on the "Backlog review (N)" shortcuts).
 *
 * @param {Array<Record<string, any>>} cards
 * @returns {number}
 */
export function reviewPendingCount(cards) {
  return (Array.isArray(cards) ? cards : []).filter((card) => card?.kind === REVIEW_KIND && card.status === 'pending').length;
}

/**
 * Options of a review card with the recommended one first; the rest keep the producer order.
 *
 * @param {Record<string, any>} card
 * @returns {Array<Record<string, any>>}
 */
export function reviewOptions(card) {
  const options = Array.isArray(card?.options) ? card.options : [];
  const recommended = options.filter((option) => option.id === card.recommended);
  return [...recommended, ...options.filter((option) => option.id !== card.recommended)];
}

/**
 * i18n key for a failed answer in review mode. The server enforces "one card at a time" (409 when another
 * client answered first or the card changed) and the daily triage card limit; the UI only explains them.
 *
 * @param {number} status HTTP status
 * @param {string} [code] server error code
 * @returns {string}
 */
export function reviewErrorKey(status, code = '') {
  if (code === 'TRIAGE_DAILY_LIMIT') return 'decisions.review.dailyLimitReached';
  if (code === 'DETAILS_REQUIRED') return 'decisions.review.detailsRequired';
  if (status === 409) return 'decisions.review.conflict';
  if (status === 403) return 'decisions.review.forbidden';
  return 'decisions.sendError';
}

const INTEGRATION_REFUSAL_REASONS = new Set(['target_commit_not_on_branch', 'worktree_changes_not_integrated', 'integration_locked', 'smart_merge_no_chat', 'smart_merge_failed']);

/**
 * Formats a failed `POST /api/decisions/:id` response into a clear human-readable message,
 * surfacing the server's error reason/detail instead of hiding it behind a generic fallback.
 *
 * @param {number} status
 * @param {{ code?: string, error?: string, detail?: string } | null | undefined} body
 * @param {(key: string, params?: Record<string, any>) => string} translate
 * @returns {string}
 */
export function formatDecisionSendError(status, body, translate) {
  const code = String(body?.code || '');
  if ((status === 409 || code === 'CONFLICT') && body?.staleReason === 'server_restart') return translate('decisions.staleRestart');
  // The question is still open: the answer was not applied, so the human has to give it again.
  if (code === 'ANSWER_NOT_RECORDED') return translate('decisions.answerNotRecorded');
  if (code === 'ANSWER_EXPIRED') return translate('decisions.answerExpired');
  if (status === 409 || code === 'CONFLICT') return translate('decisions.stale');
  if (status === 404) return translate('decisions.notFound');
  if (status === 403) return translate('decisions.review.forbidden');
  if (code === 'DETAILS_REQUIRED') return translate('decisions.controlCard');
  if (code === 'GESTURE_LIMIT') return translate('decisions.gestureLimit');
  if (code === 'TRIAGE_DAILY_LIMIT') return translate('decisions.review.dailyLimitReached');
  const rawError = String(body?.error || '').trim();
  // Known integration refusals get a plain-language explanation of what to do next.
  if (INTEGRATION_REFUSAL_REASONS.has(rawError)) {
    const friendly = translate(`decisions.integrationRefusal.${rawError}`);
    const extra = String(body?.detail || '').trim();
    return extra ? `${friendly} (${extra})` : friendly;
  }
  const rawDetail = String(body?.detail || '').trim();
  const reason = [rawError, rawDetail].filter(Boolean).join(' — ');
  if (reason) return translate('decisions.sendErrorReason', { reason });
  return translate('decisions.sendError');
}

/** Archiving a pending question has no answer payload. */
export function decisionDismissRequest(card) {
  return {
    url: `/api/decisions/${encodeURIComponent(card.id)}/dismiss`,
    init: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expectedRevision: card.revision, workspaceFolder: card.workspaceFolder }),
    },
  };
}
