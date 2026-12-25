import './cr-decision-stack.js';
import { t } from '../../i18n/index.js';
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { whenViewContextScopedAccessAllowed } from '../../app/appShell/viewContextBridge.js';
import { isTodoAllWorkspacesScope, todoWorkspaceQuery } from '../todo/todoWorkspaceScope.js';
import { filterTodosByHiddenWorkspaces, resolveTodoWorkspaceMeta } from '../todo/todoWorkspaceGroups.js';
import { attachIntegrationRoots, decisionProjectLabel, reviewPendingCount } from './decisionLogic.js';

let revision = -1;
let loading = false;
let refreshQueued = false;
/** Workspace query of the last load (null before the first one picked its scope). */
let loadedQuery = null;
/** Backlog review mode: the panel shows one triage card at a time (server head of `?review=1`). */
let reviewMode = false;
/** Card the next render should reveal (set by "Open in the app" from car mode). */
let focusCardId = '';

/** @param {string} cardId */
export function focusDecisionCard(cardId) {
  focusCardId = String(cardId || '');
  // A card is revealed in the list, so a pending backlog review gives way to it.
  if (focusCardId && reviewMode) { reviewMode = false; decisionStack()?.setReview(null); }
  applyFocus();
  // A card that never shows up (resolved meanwhile) must not hijack a later refresh.
  const pending = focusCardId;
  if (pending) setTimeout(() => { if (focusCardId === pending) focusCardId = ''; }, 10000);
}

function applyFocus() {
  if (!focusCardId) return;
  const stack = /** @type {any} */ (document.querySelector('cr-decision-stack'));
  if (!stack?.focusCard) return;
  const wanted = focusCardId;
  // Kept until the card element is rendered: the first refresh after a workspace switch may not list it yet.
  void stack.focusCard(wanted).then((done) => { if (done && focusCardId === wanted) focusCardId = ''; });
}

/**
 * Query of the decision reads: every enabled workspace when the sidebar picker is on "All workspaces",
 * otherwise the active one.
 */
function decisionsScopeQuery() {
  return isTodoAllWorkspacesScope() ? '?scope=all' : todoWorkspaceQuery();
}

/**
 * Stamps the project name, icon and colour from the sidebar workspace catalog; a card whose workspace
 * is not in the catalog keeps the folder-name fallback.
 *
 * @param {Array<Record<string, any>>} cards
 */
function attachDecisionProjects(cards) {
  return cards.map((card) => {
    if (!card?.workspaceFolder && !card?.workspaceFile && !card?.workspaceId) return card;
    let meta = null;
    try { meta = resolveTodoWorkspaceMeta(card); } catch { meta = null; }
    return {
      ...card,
      projectName: String(meta?.workspace ? meta.name : '').trim() || decisionProjectLabel(card),
      projectIcon: String(meta?.icon || ''),
      projectColor: String(meta?.color || ''),
    };
  });
}

/**
 * Cards visible under the current sidebar scope: in "All workspaces" the workspaces hidden in the
 * workspace menu are dropped, like in Chats and Todo.
 *
 * @param {Array<Record<string, any>>} cards
 */
function scopeDecisionCards(cards) {
  const visible = isTodoAllWorkspacesScope() ? filterTodosByHiddenWorkspaces(cards) : cards;
  return attachDecisionProjects(visible);
}

/** @returns {any} */
function decisionStack() {
  return document.querySelector('cr-decision-stack');
}

/**
 * Updates the "Backlog review (N)" shortcut in the Todo toolbar; hidden when nothing waits for review.
 *
 * @param {number} count
 */
let lastReviewCount = 0;
function updateTodoReviewShortcut(count = lastReviewCount) {
  lastReviewCount = count;
  const button = document.getElementById('todo-review-backlog-btn');
  if (!button) return;
  button.textContent = t('decisions.review.shortcut', { count });
  button.hidden = count <= 0;
}

/**
 * Loads the review head and the daily card limit. The server decides which card is shown and enforces the
 * limit; the panel only displays them.
 *
 * @param {string} query workspace query string ('' or '?…')
 */
async function loadReview(query) {
  const separator = query ? '&' : '?';
  const [headRes, policyRes] = await Promise.all([
    cretliApiFetch(`/api/decisions${query}${separator}review=1`, { cache: 'no-store' }),
    cretliApiFetch('/api/decisions/policy', { cache: 'no-store' }).catch(() => null),
  ]);
  if (!headRes.ok) throw new Error(`HTTP ${headRes.status}`);
  const head = await headRes.json();
  let dailyLimit = null;
  if (policyRes?.ok) {
    const limit = Number((await policyRes.json().catch(() => ({})))?.policy?.triageDailyLimit);
    dailyLimit = Number.isFinite(limit) ? limit : null;
  }
  const card = Array.isArray(head.items) ? scopeDecisionCards(head.items)[0] || null : null;
  return { card, pending: Number(head.review?.pending) || (card ? 1 : 0), dailyLimit };
}

/**
 * Switches the Decisions panel to the one-at-a-time backlog review (or back to the list).
 *
 * @param {boolean} [active]
 */
export function setDecisionsReviewMode(active = true) {
  reviewMode = Boolean(active);
  const stack = decisionStack();
  if (reviewMode) stack?.setReview({ card: null, pending: 0, dailyLimit: null, loading: true });
  else stack?.setReview(null);
  // The sidebar picker ("All workspaces" / active only, hidden workspaces) decides which cards are shown.
  window.addEventListener('cretli:sidebar-scope-changed', () => {
    decisionStack()?.markLoading?.();
    void refreshDecisionsPanel();
  });
  void refreshDecisionsPanel();
}

/** Opens the Decisions panel directly in backlog review mode (Todo toolbar shortcut). */
export async function openDecisionsReview() {
  const { getSharedSpaNavigation } = await import('../../app/appShell/spaNavigationBridge.js');
  await /** @type {any} */ (getSharedSpaNavigation())?.navigate({ panel: 'decisions' }, { explicit: true });
  setDecisionsReviewMode(true);
}

export async function refreshDecisionsPanel() {
  if (loading) { refreshQueued = true; return; }
  loading = true;
  try {
    await whenViewContextScopedAccessAllowed();
    const query = decisionsScopeQuery();
    loadedQuery = query;
    // A background refresh must not run synchronization and automation across every project.
    // The panel router requests the full deck on entry, even during a pending badge read.
    const badgesOnly = query === '?scope=all' && !reviewMode && !focusCardId
      && !document.getElementById('decisions-panel')?.classList.contains('active');
    const response = await cretliApiFetch(`/api/decisions${query}${badgesOnly ? '&view=badges' : ''}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    if (badgesOnly) {
      if (query !== decisionsScopeQuery() || document.getElementById('decisions-panel')?.classList.contains('active')) return;
      const rows = filterTodosByHiddenWorkspaces(data.items);
      decisionStack()?.setBadgeRows(rows);
      updateTodoReviewShortcut(reviewPendingCount(rows));
      return;
    }
    revision = Math.max(revision, Number(data.revision) || 0);
    let cards = scopeDecisionCards(Array.isArray(data.items) ? data.items : []);
    if (cards.some((card) => card.kind === 'integration')) {
      const separator = query ? '&' : '?';
      const todosResponse = await cretliApiFetch(`/api/todos${query}${separator}slim=1`, { cache: 'no-store' });
      if (todosResponse.ok) {
        const todos = await todosResponse.json();
        cards = attachIntegrationRoots(cards, todos.items);
      }
    }
    const stack = /** @type {import('./cr-decision-stack.js').CrDecisionStack | null} */ (document.querySelector('cr-decision-stack'));
    stack?.setCards(cards);
    const reviewCount = reviewPendingCount(cards);
    stack?.setReviewCount(reviewCount);
    updateTodoReviewShortcut(reviewCount);
    if (reviewMode) {
      try {
        const review = await loadReview(query);
        if (reviewMode) stack?.setReview(review);
      } catch {
        if (reviewMode) {
          stack?.setReview({ card: null, pending: 0, dailyLimit: null });
          stack?.setReviewMessage(t('decisions.loadError'), 'error');
        }
      }
    }
    applyFocus();
    stack?.setAutonomy(data.autonomy);
    try {
      const [metricsRes, historyRes] = await Promise.all([
        cretliApiFetch(`/api/decisions/metrics${query}`, { cache: 'no-store' }),
        cretliApiFetch(`/api/decisions/history${query}`, { cache: 'no-store' }),
      ]);
      const history = historyRes.ok ? (await historyRes.json()).items : [];
      stack?.setInsights({ metrics: metricsRes.ok ? (await metricsRes.json()).metrics : null, history: scopeDecisionCards(Array.isArray(history) ? history : []) });
    } catch { /* insights are optional */ }
    // The header badge is synced by cr-decision-stack after each render (same count as the deck).
  } catch {
    const stack = /** @type {import('./cr-decision-stack.js').CrDecisionStack | null} */ (document.querySelector('cr-decision-stack'));
    if (stack) { stack.markLoadFailed(); stack.notice = t('decisions.loadError'); }
  } finally {
    loading = false;
    if (refreshQueued) { refreshQueued = false; void refreshDecisionsPanel(); }
  }
}

export function initDecisionsPanel() {
  const stack = document.querySelector('cr-decision-stack');
  stack?.addEventListener('cr-decisions-refresh', refreshDecisionsPanel);
  stack?.addEventListener('cr-decisions-review-toggle', (event) => {
    setDecisionsReviewMode((/** @type {CustomEvent} */ (event)).detail?.active === true);
  });
  document.getElementById('todo-review-backlog-btn')?.addEventListener('click', () => { void openDecisionsReview(); });
  window.addEventListener('cr-decisions-changed', (event) => {
    if (Number((/** @type {CustomEvent} */ (event)).detail?.revision) > revision) void refreshDecisionsPanel();
  });
  window.addEventListener('focus', () => void refreshDecisionsPanel());
  window.addEventListener('cr-lang-changed', () => updateTodoReviewShortcut());
  // Cards carry a copy of the project name and icon.
  window.addEventListener('cretli-workspace-updated', () => { if (loadedQuery !== null) void refreshDecisionsPanel(); });
  // Boot resolves the view context while the first load waits for it; that load
  // already uses the resolved scope, so only a real scope change reloads.
  window.addEventListener('cretli-view-context-changed', () => {
    if (loadedQuery !== null && decisionsScopeQuery() === loadedQuery) return;
    if (loading && loadedQuery === null) return;
    /** @type {any} */ (document.querySelector('cr-decision-stack'))?.markLoading?.();
    void refreshDecisionsPanel();
  });
  void refreshDecisionsPanel();
}
