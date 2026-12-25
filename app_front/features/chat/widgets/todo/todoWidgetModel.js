/**
 * Pure view model of the `todo` chat widget. DOM-free so the card states can be unit tested in
 * node; the Lit component only renders what this module derives from the lean Todo list.
 */
import { isTodoAwaitingIntegration, isTodoNoCodeIntegrated, resolveTodoIntegrationNextAction } from '../../../../../lib/todo-integration-state.js';
import { canConfirmIntegrationFromMenu, canIntegrateWorktree } from '../../../todo/services/todoIntegrationRules.js';
import { parseScopeRequest } from '../../../../../lib/todo-parallel-scope.js';
import { isFeedbackDerivedTodo } from '../../../../../lib/feedback-marker.js';
import { resolveTodoTrack, resolveTodoMode, TODO_TRACKS, TODO_PRESETS, TODO_PRESET_IDS, TODO_PLANNING, TODO_CHECKING } from '../../../../../lib/todo-track.js';
import { countTodoChildren, findTodoForWidget, hasApprovedTodoAncestor, resolveTodoPlanState } from '../../../../../lib/chat-widgets/types/todo.js';
import { shouldOfferPlanApproval } from '../../../todo/planApprovalVisibility.js';
import { todoStatusLabelKey } from '../../todoMention.js';

export const TODO_WIDGET_DEFAULT_MODE = 'card';
const MODES = new Set(['card', 'list', 'tree']);

const PRIORITY_KEYS = {
  urgent: 'todo.priorityUrgent',
  high: 'todo.priorityHigh',
  normal: 'todo.priorityNormal',
  low: 'todo.priorityLow',
  background: 'todo.priorityBackground',
};

const PLAN_KEYS = {
  none: 'chatWidgets.todo.planNone',
  draft: 'chatWidgets.todo.planDraft',
  approved: 'chatWidgets.todo.planApproved',
};

/** Statuses a human may move to `ready` / `deferred` from the widget (leaves only). */
const READY_FROM = new Set(['idea', 'deferred']);
const DEFER_FROM = new Set(['idea', 'ready']);
const START_FROM = new Set(['idea', 'ready', 'doing']);

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** @param {unknown} mode */
export function normalizeTodoWidgetMode(mode) {
  return MODES.has(String(mode)) ? /** @type {'card' | 'list' | 'tree'} */ (String(mode)) : TODO_WIDGET_DEFAULT_MODE;
}

/**
 * @typedef {{
 *   workspaceName?: string,
 *   workspaceFolder?: string,
 *   workspaceId?: string,
 *   workspaceFile?: string,
 *   crossWorkspace?: boolean,
 *   startBlock?: TodoWidgetCard['startBlock'],
 *   targetId?: string,
 * }} TodoWidgetWorkspaceMeta
 * @typedef {{ found: false, ref: string }} TodoWidgetMissing
 * @typedef {{
 *   found: false,
 *   locked: true,
 *   ref: string,
 *   workspaceName: string,
 *   workspaceFolder: string,
 *   workspaceId: string,
 *   workspaceFile: string,
 * }} TodoWidgetLocked
 * @typedef {{
 *   found: true,
 *   id: string,
 *   title: string,
 *   status: string,
 *   statusKey: string,
 *   priority: string,
 *   priorityKey: string,
 *   plan: 'none' | 'draft' | 'approved',
 *   planKey: string,
 *   approvalExpired: boolean,
 *   scopeRequest: { files: string[], reason?: string } | null,
 *   scopeActions: string[],
 *   planInherited: boolean,
 *   ancestorApproved: boolean,
 *   hasOwnPlan: boolean,
 *   canApprovePlan: boolean,
 *   canBuildPlan: boolean,
 *   progress: { done: number, total: number },
 *   updatedAt: string,
 *   canSetReady: boolean,
 *   canDefer: boolean,
 *   canStartWork: boolean,
 *   track: 'quick' | 'standard' | 'sensitive',
 *   ownTrack: string,
 *   mode: ReturnType<typeof resolveTodoMode>,
 *   parentMode: ReturnType<typeof resolveTodoMode> | null,
 *   parentTrack: string,
 *   isRoot: boolean,
 *   feedback: boolean,
 *   reviewPlanState: string,
 *   integrationState: string,
 *   integrationAction: '' | 'smartMerge' | 'verifyIntegration',
 *   runChatId: string,
 *   activeStart?: { mode: string, chatId: string, startedAt: string } | null,
 *   item: Record<string, any>,
 *   startBlock?: { reason: 'manual' | 'plan' | 'sibling' | 'scope', todoId: string, title: string } | null,
 *   workspaceName: string,
 *   workspaceFolder: string,
 *   workspaceId: string,
 *   workspaceFile: string,
 *   crossWorkspace: boolean,
 * }} TodoWidgetCard
 */

/** @param {unknown} folder */
function normalizeFolder(folder) {
  const value = text(folder).replace(/\\/g, '/');
  return value.replace(/\/+$/, '') || (value ? '/' : '');
}

/**
 * Whether a card should show its project badge: always for true cross-workspace references,
 * and whenever the card's workspace differs from the one currently open in the UI header.
 *
 * @param {TodoWidgetCard | null | undefined} card
 * @param {string} [activeWorkspaceFolder]
 * @returns {boolean}
 */
export function shouldShowWorkspaceBadge(card, activeWorkspaceFolder = '') {
  if (!card || !card.found || !card.workspaceName) return false;
  if (card.crossWorkspace) return true;
  const active = normalizeFolder(activeWorkspaceFolder);
  const target = normalizeFolder(card.workspaceFolder);
  return Boolean(active && target && active !== target);
}

/**
 * Card view of one referenced todo. A deleted or unknown id is a `found: false` card, never an error.
 *
 * @param {Record<string, any>[] | null | undefined} items lean workspace list
 * @param {string} ref full id or unique prefix
 * @param {TodoWidgetWorkspaceMeta} [meta]
 * @returns {TodoWidgetMissing | TodoWidgetCard}
 */
export function buildTodoWidgetCard(items, ref, meta) {
  const list = Array.isArray(items) ? items : [];
  const item = findTodoForWidget(list, ref);
  if (!item) return { found: false, ref: text(ref) };
  const id = text(item.id);
  const status = text(item.status) || 'idea';
  const priority = text(item.priority);
  const plan = resolveTodoPlanState(list, item);
  const ownApproved = Boolean(text(item.plan?.approvedAt));
  const progress = countTodoChildren(list, id);
  // A container's status is derived from its children, so only leaves get status actions.
  const leaf = progress.total === 0;
  const parentId = text(item.parentId) || text(item.parent_id);
  const parent = parentId ? list.find((row) => text(row?.id) === parentId) : null;
  return {
    found: true,
    id,
    title: text(item.title),
    status,
    statusKey: todoStatusLabelKey(status),
    priority,
    priorityKey: PRIORITY_KEYS[priority] || '',
    plan,
    planKey: plan === 'draft' && hasExpiredTodoApproval(item) ? 'chatWidgets.todo.planApprovalExpired' : PLAN_KEYS[plan],
    approvalExpired: plan === 'draft' && hasExpiredTodoApproval(item),
    scopeRequest: leaf ? (item.scopeRequest || parseScopeRequest(item.body)) : null,
    scopeActions: leaf && (item.scopeRequest?.files?.length || parseScopeRequest(item.body)?.files.length) ? ['acceptScope', 'rejectScope'] : [],
    // Approved only through an ancestor (the todo has no own plan).
    planInherited: plan === 'approved' && !ownApproved,
    // Hint next to an own draft: the subtree is already unblocked by an ancestor's approval.
    ancestorApproved: plan === 'draft' && hasApprovedTodoAncestor(list, item),
    hasOwnPlan: Boolean(text(item.plan?.markdown)),
    // Same rule as the Todo panel banner: an own, non-empty, unapproved plan.
    canApprovePlan: shouldOfferPlanApproval(item),
    canBuildPlan: !text(item.plan?.markdown) && !hasApprovedTodoAncestor(list, item) && !isFeedbackDerivedTodo(list, item),
    progress,
    updatedAt: text(item.updatedAt),
    canSetReady: leaf && READY_FROM.has(status),
    canDefer: leaf && DEFER_FROM.has(status),
    // Plan review and execution (here or in a new chat) are offered while the work is still open.
    canStartWork: START_FROM.has(status),
    track: /** @type {'quick' | 'standard' | 'sensitive'} */ (resolveTodoTrack(list, item)),
    // Effective axes (planning × checking) and the preset they match; the track stays for old consumers.
    mode: resolveTodoMode(list, item),
    parentMode: parent ? resolveTodoMode(list, parent) : null,
    ownTrack: TODO_TRACKS.includes(text(item.track)) ? text(item.track)
      : (TODO_PLANNING.includes(text(item.planning)) || TODO_CHECKING.includes(text(item.checking)) ? 'custom' : ''),
    // Effective track the parent chain imposes (a child may only raise it); '' for a root.
    parentTrack: parent ? resolveTodoTrack(list, parent) : '',
    isRoot: !parentId,
    feedback: isFeedbackDerivedTodo(list, item),
    reviewPlanState: text(item.review?.plan?.state) || 'none',
    activeStart: item.activeStart && typeof item.activeStart === 'object' ? item.activeStart : null,
    // A confirmed no-code result reports `state: unconfirmed` with `detail: no_code_changes`; it is
    // finished integration, so the stage bar must not show it as the current step.
    integrationState: isTodoNoCodeIntegrated(item) ? 'no_code_changes'
      : text(item.integrationState) || text(item.integrationSummary?.state) || text(item.integration?.state),
    integrationAction: resolveTodoWidgetIntegrationAction(list, item),
    runChatId: text(item.orchestratorChatId) || text(item.chatId),
    item,
    startBlock: meta?.startBlock && meta.startBlock.todoId && id === meta.targetId ? meta.startBlock : null,
    workspaceName: text(meta?.workspaceName),
    workspaceFolder: text(meta?.workspaceFolder),
    workspaceId: text(meta?.workspaceId),
    workspaceFile: text(meta?.workspaceFile),
    crossWorkspace: meta?.crossWorkspace === true,
  };
}

/**
 * The agent-driven integration step the card can start, by the same rules as the Todo row menu:
 * a live worktree is smart-merged; a finished todo without one only has its result verified.
 * `worktree` comes with the detail read of the card's own todo, so tree rows never offer it.
 *
 * @param {Record<string, any>[]} items
 * @param {Record<string, any>} item
 * @returns {'' | 'smartMerge' | 'verifyIntegration'}
 */
function resolveTodoWidgetIntegrationAction(items, item) {
  if (resolveTodoIntegrationNextAction(item) === 'merge_running') return '';
  if (isTodoNoCodeIntegrated(item)) return '';
  if (canIntegrateWorktree(item)) {
    return text(item.status) === 'done' || isTodoAwaitingIntegration(item) ? 'smartMerge' : '';
  }
  // `worktree` is absent on resolver rows, so wait for the detail read before offering a verify.
  return item.integrationSummary && canConfirmIntegrationFromMenu(item, items) ? 'verifyIntegration' : '';
}

/**
 * @typedef {{ card: TodoWidgetMissing | TodoWidgetLocked | TodoWidgetCard, children: TodoWidgetTreeNode[] }} TodoWidgetTreeNode
 */

/**
 * Root with its subtree, children in `siblingIndex` order. Cycles in corrupt data are cut.
 *
 * @param {Record<string, any>[] | null | undefined} items
 * @param {string} ref
 * @param {TodoWidgetWorkspaceMeta} [meta]
 * @returns {TodoWidgetTreeNode}
 */
export function buildTodoWidgetTree(items, ref, meta) {
  const list = Array.isArray(items) ? items : [];
  /** @type {Map<string, Record<string, any>[]>} */
  const byParent = new Map();
  for (const row of list) {
    const parentId = text(row?.parentId) || text(row?.parent_id);
    if (!parentId) continue;
    const bucket = byParent.get(parentId) || [];
    bucket.push(row);
    byParent.set(parentId, bucket);
  }
  const seen = new Set();
  /** @param {string} id @returns {TodoWidgetTreeNode} */
  const build = (id) => {
    const card = buildTodoWidgetCard(list, id, meta);
    if (!card.found || seen.has(card.id)) return { card, children: [] };
    seen.add(card.id);
    const children = [...(byParent.get(card.id) || [])]
      .sort((a, b) => siblingOrder(a) - siblingOrder(b))
      .map((row) => build(text(row.id)));
    return { card, children };
  };
  return build(text(ref));
}

/**
 * @param {Record<string, any> | null | undefined} entry
 * @returns {TodoWidgetMissing | TodoWidgetLocked | TodoWidgetCard}
 */
export function buildTodoWidgetCardFromEntry(entry) {
  const ref = text(entry?.ref);
  if (entry?.state === 'cross_workspace_locked') {
    return {
      found: false,
      locked: true,
      ref,
      workspaceName: text(entry.workspaceName),
      workspaceFolder: text(entry.workspaceFolder),
      workspaceId: text(entry.workspaceId),
      workspaceFile: text(entry.workspaceFile),
    };
  }
  if (entry?.state !== 'found') return { found: false, ref };
  return buildTodoWidgetCard(entry.items, text(entry.id) || ref, {
    workspaceName: text(entry.workspaceName),
    workspaceFolder: text(entry.workspaceFolder),
    workspaceId: text(entry.workspaceId),
    workspaceFile: text(entry.workspaceFile),
    crossWorkspace: entry.crossWorkspace === true,
    startBlock: entry.startBlock,
    targetId: text(entry.id),
  });
}

/**
 * @param {Record<string, any> | null | undefined} entry
 * @returns {TodoWidgetTreeNode}
 */
export function buildTodoWidgetTreeFromEntry(entry) {
  const ref = text(entry?.ref);
  if (entry?.state !== 'found') {
    return { card: buildTodoWidgetCardFromEntry(entry), children: [] };
  }
  return buildTodoWidgetTree(entry.items, text(entry.id) || ref, {
    workspaceName: text(entry.workspaceName),
    workspaceFolder: text(entry.workspaceFolder),
    workspaceId: text(entry.workspaceId),
    workspaceFile: text(entry.workspaceFile),
    crossWorkspace: entry.crossWorkspace === true,
    startBlock: entry.startBlock,
    targetId: text(entry.id),
  });
}

/** @param {Record<string, any>} row */
function siblingOrder(row) {
  const value = Number(row?.siblingIndex ?? row?.sibling_index);
  return Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

/**
 * Props of a widget instance, or of a presentation-only `cretli-ref todo=` marker.
 *
 * @param {Record<string, any> | null | undefined} props
 * @returns {{ todoIds: string[], mode: 'card' | 'list' | 'tree' }}
 */
export function readTodoWidgetProps(props) {
  const ids = Array.isArray(props?.todo_ids) ? props.todo_ids.map(text).filter(Boolean) : [];
  return { todoIds: ids.slice(0, 20), mode: normalizeTodoWidgetMode(props?.mode) };
}

/**
 * Plan text opened in a card, bound to the todo revision it was read at.
 *
 * @typedef {{
 *   loading?: boolean,
 *   error?: boolean,
 *   markdown?: string,
 *   updatedAt?: string,
 *   listUpdatedAt?: string,
 *   changed?: boolean,
 * }} TodoWidgetPlanEntry
 */

/**
 * The open plan text was read for an older revision than the card now shows.
 *
 * @param {TodoWidgetMissing | TodoWidgetCard} card
 * @param {TodoWidgetPlanEntry | undefined} entry
 */
export function isTodoPlanEntryStale(card, entry) {
  if (!card.found || !entry || entry.loading) return false;
  return text(entry.listUpdatedAt) !== card.updatedAt;
}

/**
 * Approve request of one card. When the plan text is open, the approval must carry the revision of
 * that displayed text (never a newer list revision), and it is refused while that text is loading,
 * failed or older than the card, so a human never approves a plan they did not see.
 *
 * @param {TodoWidgetMissing | TodoWidgetCard} card
 * @param {TodoWidgetPlanEntry | undefined} entry
 * @returns {{ allowed: true, expectedUpdatedAt: string } | { allowed: false, reason: 'unavailable' | 'loading' | 'changed' }}
 */
export function resolvePlanApproveRequest(card, entry) {
  if (!card.found || !card.canApprovePlan) return { allowed: false, reason: 'unavailable' };
  if (!entry) return { allowed: true, expectedUpdatedAt: card.updatedAt };
  if (entry.loading || entry.error) return { allowed: false, reason: 'loading' };
  if (isTodoPlanEntryStale(card, entry)) return { allowed: false, reason: 'changed' };
  return { allowed: true, expectedUpdatedAt: text(entry.updatedAt) || text(entry.listUpdatedAt) };
}

/**
 * Merge a small set of updated todo rows (e.g. `affectedItems` from `PATCH /api/todos/:id?itemOnly=1`)
 * into the widget's current list without re-fetching the whole workspace.
 *
 * @param {Record<string, any>[] | null | undefined} items
 * @param {Record<string, any>[] | null | undefined} updates
 * @returns {Record<string, any>[] | null}
 */
export function mergeTodoWidgetItems(items, updates) {
  if (!Array.isArray(items)) return Array.isArray(updates) ? updates.slice() : null;
  if (!Array.isArray(updates) || !updates.length) return items;
  const byId = new Map();
  for (const row of updates) {
    const id = text(row?.id);
    if (id) byId.set(id, row);
  }
  if (!byId.size) return items;
  let changed = false;
  const next = items.map((row) => {
    const id = text(row?.id);
    const updated = id ? byId.get(id) : undefined;
    if (!updated) return row;
    changed = true;
    byId.delete(id);
    return updated;
  });
  for (const added of byId.values()) {
    next.push(added);
    changed = true;
  }
  return changed ? next : items;
}

/**
 * Round-cap state of the todo's refine/orchestrator loop as the UI reads it
 * (`GET /api/todos/:id/workflow-state`).
 *
 * @typedef {{ roundCap?: boolean, stopReason?: string, parentChatId?: string } | null | undefined} TodoWidgetWorkflow
 * @typedef {'noPlan' | 'draft' | 'reviewPending' | 'reviewPassed' | 'reviewFailed' | 'roundCap' | 'approved' | 'running' | 'done' | 'deferred'} TodoWidgetFlowState
 * @typedef {'buildPlan' | 'reviewPlan' | 'approve' | 'approveAndRun' | 'approveAnyway' | 'run' | 'continue' | 'moreRound' | 'open' | 'openChat'} TodoWidgetPrimaryAction
 * @typedef {{ chatId?: string, status?: string, plan?: string, reviewPlanState?: string } | null | undefined} TodoWidgetStarted
 * @typedef {{ id: 'todo' | 'plan' | 'planReview' | 'approval' | 'execution' | 'integration', status: 'done' | 'current' | 'pending' | 'skipped', progress?: { done: number, total: number } }} TodoWidgetStage
 */

const INTEGRATED_STATES = new Set(['integrated', 'no_code_changes']);
/** Primary actions that hand the todo to an agent; they need the card's own workspace. */
const START_ACTIONS = new Set(['buildPlan', 'buildPlanHere', 'reviewPlan', 'approveAndRun', 'run', 'moreRound']);

/** True for an action the server refuses while the card waits for something (see `startBlock`). */
export function isTodoWidgetActionBlocked(card, action) {
  return Boolean(card.startBlock) && (action === 'startHere' || START_ACTIONS.has(action));
}

/**
 * Next step per track (rows) and flow state (columns). Every cell is exactly one primary action:
 * quick approves and runs in one click, standard approves first and runs separately, sensitive
 * passes a plan review before approval.
 *
 * @type {Record<'quick' | 'standard' | 'sensitive', Record<TodoWidgetFlowState, TodoWidgetPrimaryAction>>}
 */
export const TODO_WIDGET_PRIMARY_TABLE = Object.freeze({
  quick: {
    noPlan: 'buildPlan', draft: 'approveAndRun', reviewPending: 'approveAndRun', reviewPassed: 'approveAndRun',
    reviewFailed: 'reviewPlan', roundCap: 'moreRound', approved: 'run', running: 'continue', done: 'open', deferred: 'open',
  },
  standard: {
    noPlan: 'buildPlan', draft: 'approve', reviewPending: 'approve', reviewPassed: 'approve',
    reviewFailed: 'reviewPlan', roundCap: 'moreRound', approved: 'run', running: 'continue', done: 'open', deferred: 'open',
  },
  sensitive: {
    noPlan: 'buildPlan', draft: 'reviewPlan', reviewPending: 'continue', reviewPassed: 'approveAndRun',
    reviewFailed: 'reviewPlan', roundCap: 'moreRound', approved: 'run', running: 'continue', done: 'open', deferred: 'open',
  },
});

/**
 * @param {TodoWidgetCard} card
 * @param {TodoWidgetWorkflow} [workflow]
 * @returns {TodoWidgetFlowState}
 */
export function resolveTodoFlowState(card, workflow) {
  const allChildrenDone = card.progress.total > 0 && card.progress.done === card.progress.total;
  if (card.status === 'done' || allChildrenDone) return 'done';
  if (card.status === 'deferred') return 'deferred';
  if (card.status === 'doing' && card.plan !== 'draft') return 'running';
  if (card.plan === 'approved') return 'approved';
  if (card.plan === 'none') return 'noPlan';
  if (workflow?.roundCap) return 'roundCap';
  switch (card.reviewPlanState) {
    case 'pending': return 'reviewPending';
    case 'passed':
    case 'manual': return 'reviewPassed';
    case 'failed': return 'reviewFailed';
    default: return 'draft';
  }
}

/**
 * Stage bar: Todo → Plan → Plan review (sensitive only) → Approval → Execution x/y → Integration.
 *
 * @param {TodoWidgetCard} card
 * @param {TodoWidgetFlowState} state
 * @returns {TodoWidgetStage[]}
 */
export function buildTodoWidgetStages(card, state) {
  const approved = card.plan === 'approved';
  const reviewDone = approved || card.reviewPlanState === 'passed' || card.reviewPlanState === 'manual';
  const executionDone = state === 'done';
  const executing = state === 'running';
  const total = card.progress.total || 1;
  const done = card.progress.total ? card.progress.done : (executionDone ? 1 : 0);
  /** @type {TodoWidgetStage[]} */
  const stages = [{ id: 'todo', status: 'done' }];
  const planning = card.mode?.planning || 'approve';
  // Work that already runs (or finished) without passing a gate skipped it: shown as skipped, never as done.
  const started = executing || executionDone;
  // planning none: the body is the plan, so there is no Plan and no Approval stage; draft has no approval.
  if (planning !== 'none') stages.push({ id: 'plan', status: card.plan !== 'none' ? 'done' : started ? 'skipped' : 'current' });
  if (planning === 'approve' && card.track === 'sensitive') {
    stages.push({ id: 'planReview', status: reviewDone ? 'done' : started ? 'skipped' : card.plan === 'none' ? 'pending' : 'current' });
  }
  const awaitingApproval = card.plan === 'draft' && (card.track !== 'sensitive' || reviewDone || state === 'roundCap');
  if (planning === 'approve') stages.push({ id: 'approval', status: approved ? 'done' : started ? 'skipped' : awaitingApproval ? 'current' : 'pending' });
  stages.push({ id: 'execution', status: executionDone ? 'done' : executing || (approved && done > 0) ? 'current' : 'pending', progress: { done, total } });
  stages.push({
    id: 'integration',
    status: INTEGRATED_STATES.has(card.integrationState) ? 'done' : executionDone ? 'current' : 'pending',
  });
  return stages;
}

/**
 * A manual start from the card skips the plan gate (only the Watcher enforces it), so on a track that
 * requires an approved plan the human confirms it first. Work already in progress is not asked again:
 * the gate was skipped before and the stage bar shows it.
 *
 * @param {TodoWidgetCard} card
 * @param {string} action
 * @returns {boolean}
 */
export function needsUnapprovedStartConfirm(card, action) {
  if (action !== 'run' && action !== 'startHere') return false;
  if (card.status === 'doing' || card.status === 'done') return false;
  return (card.mode?.planning || 'approve') === 'approve' && card.plan !== 'approved';
}

/**
 * The card's one primary action plus the actions that stay visible next to it (round cap) and the
 * rest for the "More" menu. Execution actions fall back for another workspace; plan review
 * explicitly runs in the card's owning workspace.
 *
 * A start from this card (`started`) holds while the todo is where it was when clicked: the agent
 * it opened is still working on that step, so a second click would only open a duplicate chat.
 * The primary action then opens that chat; the lock lifts once the server moves the todo on
 * (review verdict, approval, execution, status change).
 *
 * @param {TodoWidgetCard} card
 * @param {{ workflow?: TodoWidgetWorkflow, activeWorkspaceFolder?: string, started?: TodoWidgetStarted }} [options]
 * @returns {{ state: TodoWidgetFlowState, primary: TodoWidgetPrimaryAction, secondary: string[], menu: string[], stages: TodoWidgetStage[], roundCap: boolean, startLocked: boolean }}
 */
export function resolveTodoWidgetFlow(card, options = {}) {
  const state = resolveTodoFlowState(card, options.workflow);
  const activeStart = card.activeStart || null;
  const started = options.started || (activeStart ? { chatId: activeStart.chatId, status: card.status, plan: card.plan, reviewPlanState: card.reviewPlanState } : null);
  const startLocked = Boolean(activeStart?.chatId) || isTodoWidgetStartLocked(card, started);
  const canStart = card.canStartWork && !startLocked && !shouldShowWorkspaceBadge(card, options.activeWorkspaceFolder);
  // Review uses the card's explicit workspace; execution in this chat still needs the active one.
  const canReview = card.canStartWork && !startLocked && card.reviewPlanState !== 'pending';
  let primary = TODO_WIDGET_PRIMARY_TABLE[card.track][state];
  // A feedback report is refined before anyone drafts or approves it.
  if (card.feedback && (state === 'noPlan' || state === 'draft')) primary = 'reviewPlan';
  // planning none/draft: there is no plan to write or approve, the one action is to run the work.
  if (!card.feedback && card.mode.planning !== 'approve' && ['noPlan', 'draft', 'reviewPending', 'reviewPassed', 'reviewFailed', 'roundCap', 'approved'].includes(state)) primary = 'run';
  const canStartPrimary = primary === 'reviewPlan' || primary === 'moreRound' ? canReview : canStart;
  if (!canStartPrimary && START_ACTIONS.has(primary)) primary = primary === 'approveAndRun' && card.canApprovePlan ? 'approve' : 'open';
  // Approval alone is still possible on a blocked card; the combined approve-and-run is not.
  if (card.startBlock && primary === 'approveAndRun' && card.canApprovePlan) primary = 'approve';
  const roundCap = state === 'roundCap';
  /** @type {string[]} */
  // A failed plan review keeps "review again" as the primary action, but the human can still
  // overrule it right next to it instead of digging through the "More" menu.
  const secondary = (roundCap || state === 'reviewFailed') && card.canApprovePlan ? ['approveAnyway'] : [];
  if (canReview && card.hasOwnPlan && card.plan === 'draft' && primary !== 'reviewPlan' && primary !== 'moreRound') secondary.push('reviewPlan');
  // Integration starts go through the active workspace, like execution.
  if (card.integrationAction && !startLocked && !shouldShowWorkspaceBadge(card, options.activeWorkspaceFolder)) {
    secondary.push(card.integrationAction);
  }
  // Writing the draft in this chat reuses its context, so it sits next to the new-chat start.
  if (primary === 'buildPlan' && card.canBuildPlan) secondary.push('buildPlanHere');
  /** @type {string[]} */
  const candidates = [];
  if (canStart && card.canBuildPlan) candidates.push('buildPlan', 'buildPlanHere');
  if (card.canApprovePlan && !roundCap && state !== 'reviewFailed') candidates.push('approve');
  if (card.canApprovePlan && canStart && !roundCap) candidates.push('approveAndRun');
  if (canStart && card.plan === 'approved' && state !== 'running') candidates.push('run');
  if (canStart) candidates.push('startHere');
  if (card.runChatId && state !== 'running') candidates.push('continue');
  if (card.canSetReady) candidates.push('ready');
  if (card.canDefer) candidates.push('defer');
  if (card.canApprovePlan || card.canSetReady || card.canDefer) candidates.push('explain');
  candidates.push('open');
  // The starts are already gone (`canStart` is false); approving stays in the menu.
  if (startLocked && started?.chatId) primary = 'openChat';
  const menu = candidates.filter((action) => action !== primary && !secondary.includes(action));
  return { state, primary, secondary, menu, stages: buildTodoWidgetStages(card, state), roundCap, startLocked };
}

/**
 * Snapshot of the server state a start lock compares against.
 *
 * @param {TodoWidgetCard} card
 * @returns {{ status: string, plan: string, reviewPlanState: string }}
 */
export function todoWidgetStartSnapshot(card) {
  return { status: card.status, plan: card.plan, reviewPlanState: card.reviewPlanState };
}

/**
 * Whether a start clicked on this card still covers the todo. A plan review that moved to
 * `pending` is the started chat at work, so it keeps the lock; a verdict releases it.
 *
 * @param {TodoWidgetCard} card
 * @param {TodoWidgetStarted} started
 */
export function isTodoWidgetStartLocked(card, started) {
  if (!started || !started.status) return false;
  if (started.status !== card.status || started.plan !== card.plan) return false;
  return started.reviewPlanState === card.reviewPlanState || card.reviewPlanState === 'pending';
}

/**
 * Track switcher of a card: shown on a root and on a child that sets its own track, never on a
 * child that only inherits. Options below the parent chain's track are disabled ("set by parent");
 * a feedback-derived todo is always sensitive.
 *
 * @param {TodoWidgetCard} card
 * @returns {{ value: string, options: Array<{ id: string, disabled: boolean, reason: '' | 'parent' | 'feedback' }> } | null}
 */
export function resolveTodoTrackSwitch(card) {
  if (!card.isRoot && !card.ownTrack) return null;
  const floorPlanning = card.parentMode ? TODO_PLANNING.indexOf(card.parentMode.planning) : -1;
  const floorChecking = card.parentMode ? TODO_CHECKING.indexOf(card.parentMode.checking) : -1;
  const options = TODO_PRESET_IDS.map((id) => {
    const preset = TODO_PRESETS[id];
    if (card.feedback && id !== 'sensitive') return { id, disabled: true, reason: /** @type {const} */ ('feedback') };
    if (TODO_PLANNING.indexOf(preset.planning) < floorPlanning || TODO_CHECKING.indexOf(preset.checking) < floorChecking) {
      return { id, disabled: true, reason: /** @type {const} */ ('parent') };
    }
    return { id, disabled: false, reason: /** @type {const} */ ('') };
  });
  // An axis combination that matches no preset is shown, but cannot be picked again.
  if (card.mode.preset === 'custom') options.push({ id: 'custom', disabled: true, reason: '' });
  return { value: card.mode.preset, options };
}

/**
 * "Approve and run" is stricter than a plain approval: it is offered only while the plan text is
 * open, loaded and current, so the CAS revision is always the one of the text on screen.
 *
 * @param {TodoWidgetMissing | TodoWidgetCard} card
 * @param {TodoWidgetPlanEntry | undefined} entry
 * @returns {{ allowed: true, expectedUpdatedAt: string } | { allowed: false, reason: 'unavailable' | 'loading' | 'changed' | 'closed' }}
 */
export function resolveApproveAndRunRequest(card, entry) {
  if (!card.found || !card.canApprovePlan) return { allowed: false, reason: 'unavailable' };
  if (!entry) return { allowed: false, reason: 'closed' };
  return resolvePlanApproveRequest(card, entry);
}

/** Approval notes survive when editing plan markdown clears approvedAt. */
export function hasExpiredTodoApproval(item) {
  if (item?.plan?.approvedAt || !item?.plan?.markdown) return false;
  const revision = Date.parse(item.plan.markdownUpdatedAt || item.plan.updatedAt || '');
  return (item.changelog || []).some((entry) => entry.kind === 'note'
    && String(entry.text || '').startsWith('[plan-approved]') && Date.parse(entry.at) < revision);
}

/** Shared by the chat widget and the Todo preview sheet. */
export function todoStatusTone(status) {
  return status === 'done' ? 'success' : status === 'doing' ? 'info' : 'neutral';
}

export function todoPlanTone(plan) {
  return plan === 'approved' ? 'success' : plan === 'draft' ? 'plan' : 'neutral';
}
