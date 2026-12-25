/**
 * Lit templates of the `todo` chat widget. Stateless: every value comes from the view model
 * (todoWidgetModel.js) and the host component's UI state, so the states render the same way in
 * node tests and in the browser.
 */
import { html, nothing } from 'lit';
import { t } from '../../../../i18n/index.js';
import { live } from 'lit/directives/live.js';
import { unsafeHTML } from 'lit/directives/unsafe-html.js';
import { renderMarkdownHtml } from '../../../../lib/render-markdown.js';
import { renderWidgetExplainPanel } from '../widgetExplainView.js';
import {
  buildTodoWidgetCard,
  todoStatusTone,
  todoPlanTone,
  buildTodoWidgetCardFromEntry,
  buildTodoWidgetTree,
  buildTodoWidgetTreeFromEntry,
  isTodoWidgetActionBlocked,
  normalizeTodoWidgetMode,
  resolveApproveAndRunRequest,
  resolvePlanApproveRequest,
  resolveTodoTrackSwitch,
  resolveTodoWidgetFlow,
  shouldShowWorkspaceBadge,
} from './todoWidgetModel.js';

/**
 * @typedef {'acceptScope' | 'rejectScope' | 'open' | 'plan' | 'planFormat' | 'approve' | 'approveAndRun' | 'approveAnyway' | 'run' | 'continue' | 'moreRound' | 'ready' | 'defer' | 'reveal' | 'explain' | 'buildPlan' | 'buildPlanHere' | 'reviewPlan' | 'startHere' | 'openChat' | 'smartMerge' | 'verifyIntegration' | 'confirmIntegration'} TodoWidgetAction
 * @typedef {{
 *   kind: 'approved' | 'started' | 'track' | 'roundResumed' | 'starting',
 *   action?: 'buildPlan' | 'buildPlanHere' | 'reviewPlan' | 'moreRound' | 'run' | 'startHere',
 *   chatId?: string,
 *   chatTitle?: string,
 *   track?: string,
 *   started?: import('./todoWidgetModel.js').TodoWidgetStarted,
 * }} TodoWidgetFeedback
 * @typedef {{
 *   compact?: boolean,
 *   child?: boolean,
 *   workflowById?: Record<string, import('./todoWidgetModel.js').TodoWidgetWorkflow>,
 *   feedbackById?: Record<string, TodoWidgetFeedback>,
 *   onTrack?: (id: string, track: string) => void,
 *   integrationById?: Record<string, import('./todoWidgetIntegration.js').TodoWidgetIntegrationConfirm>,
 *   busyId?: string,
 *   busyAction?: TodoWidgetAction | '',
 *   errorById?: Record<string, string>,
 *   planById?: Record<string, import('./todoWidgetModel.js').TodoWidgetPlanEntry>,
 *   planSource?: Set<string>,
 *   explainById?: Record<string, import('../widgetExplainView.js').WidgetExplainEntry>,
 *   activeWorkspaceFolder?: string,
 *   onAction?: (action: TodoWidgetAction, id: string) => void,
 *   onMore?: (event: Event, id: string) => void,
 *   formatTime?: (iso: string) => string,
 * }} TodoWidgetViewContext
 */

/** @type {Record<string, string>} */
const ACTION_LABELS = {
  acceptScope: 'chatWidgets.todo.scopeAccept',
  rejectScope: 'todo.scopeRequestReject',
  buildPlan: 'chatWidgets.todo.buildPlan',
  buildPlanHere: 'chatWidgets.todo.buildPlanHere',
  reviewPlan: 'chatWidgets.todo.reviewPlan',
  approve: 'chatWidgets.todo.approvePlan',
  approveAndRun: 'chatWidgets.todo.approveAndRun',
  approveAnyway: 'chatWidgets.todo.approveAnyway',
  run: 'chatWidgets.todo.run',
  continue: 'chatWidgets.todo.continue',
  moreRound: 'chatWidgets.todo.moreRound',
  open: 'chatWidgets.todo.open',
  startHere: 'chatWidgets.todo.startHere',
  ready: 'chatWidgets.todo.setReady',
  defer: 'chatWidgets.todo.defer',
  explain: 'chatWidgets.explain.button',
  openChat: 'chatWidgets.todo.openStartedChat',
  smartMerge: 'todo.smartMerge',
  verifyIntegration: 'todo.verifyIntegration',
  confirmIntegration: 'chatWidgets.todo.confirmIntegration',
};
/** Actions that write (and show a spinner while the request runs). */
const WRITE_ACTIONS = new Set(['acceptScope', 'rejectScope', 'approve', 'approveAndRun', 'approveAnyway', 'ready', 'defer', 'confirmIntegration']);

/** @param {string} iso */
function defaultFormatTime(iso) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

/**
 * @param {{ ref: string }} card
 */
export function renderTodoNotFound(card) {
  return html`<section class="todo-card missing" data-todo-state="missing" data-todo-ref=${card.ref}>
    <strong class="title">${t('chatWidgets.todo.notFound')}</strong>
    <div class="meta muted">${t('chatWidgets.todo.notFoundHint', { id: card.ref })}</div>
  </section>`;
}

/**
 * @param {import('./todoWidgetModel.js').TodoWidgetLocked} card
 * @param {TodoWidgetViewContext} [ctx]
 */
export function renderTodoCrossWorkspaceLocked(card, ctx = {}) {
  return html`<section class="todo-card locked" data-todo-state="cross-workspace-locked" data-todo-ref=${card.ref} data-workspace-name=${card.workspaceName}>
    <div class="head">
      <strong class="title">${t('chatWidgets.crossWorkspace.lockedTitle', { workspace: card.workspaceName })}</strong>
      <cr-badge pill tone="info" class="workspace" data-workspace-badge=${card.workspaceName}>${t('chatWidgets.workspaceBadge', { workspace: card.workspaceName })}</cr-badge>
    </div>
    <div class="meta muted">${t('chatWidgets.crossWorkspace.todoLockedHint', { id: card.ref, workspace: card.workspaceName })}</div>
    <div class="actions">
      <cr-bar-button data-action="reveal" variant="primary" @click=${() => ctx.onAction?.('reveal', card.ref)}>${t('chatWidgets.crossWorkspace.showFromWorkspace', { workspace: card.workspaceName })}</cr-bar-button>
    </div>
  </section>`;
}

/** @param {import('./todoWidgetModel.js').TodoWidgetCard} card */
function startBlockText(card) {
  const block = card.startBlock;
  return block ? t(`chatWidgets.todo.startBlock.${block.reason}`, { title: block.title }) : '';
}

/**
 * Whether an action button is disabled, and the hint that explains why.
 *
 * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {string} action
 * @param {TodoWidgetViewContext} ctx
 * @returns {{ disabled: boolean, hint: string, redirect?: TodoWidgetAction }}
 */
function actionState(card, action, ctx) {
  const busy = ctx.busyId === card.id;
  const entry = ctx.planById?.[card.id];
  if (isTodoWidgetActionBlocked(card, action)) return { disabled: true, hint: startBlockText(card) };
  if (action === 'approve' || action === 'approveAnyway') {
    return { disabled: busy || !resolvePlanApproveRequest(card, entry).allowed, hint: '' };
  }
  if (action === 'approveAndRun') {
    const request = resolveApproveAndRunRequest(card, entry);
    // A closed plan keeps the button clickable: the click opens the plan instead of approving,
    // because a disabled button gives touch users no hint (no hover title).
    if ('reason' in request && request.reason === 'closed') {
      return { disabled: busy, hint: t('chatWidgets.todo.approveAndRunHint'), redirect: 'plan' };
    }
    return { disabled: busy || !request.allowed, hint: '' };
  }
  if (action === 'open' || action === 'explain' || action === 'continue' || action === 'openChat') return { disabled: false, hint: '' };
  return { disabled: busy, hint: '' };
}

/**
 * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {string} action
 * @param {TodoWidgetViewContext} ctx
 * @param {'primary' | 'secondary'} variant
 */
function renderActionButton(card, action, ctx, variant) {
  const loading = ctx.busyId === card.id && ctx.busyAction === action;
  const { disabled, hint, redirect } = actionState(card, action, ctx);
  const spinner = loading ? html`<span class="btn-spinner" aria-hidden="true"></span>` : nothing;
  const commit = action === 'confirmIntegration' ? ctx.integrationById?.[card.id]?.commit : '';
  let label = t(ACTION_LABELS[action] || action);
  if (action === 'run' && card.mode?.planning === 'none') label = t('chatWidgets.todo.runList');
  else if (action === 'run' && card.mode?.planning === 'draft') label = t('chatWidgets.todo.runAll');
  if (action === 'explain' && ctx.explainById?.[card.id]?.open) label = t('chatWidgets.explain.hide');
  if (commit) label = t('chatWidgets.todo.confirmCommit', { commit });
  const target = /** @type {TodoWidgetAction} */ (redirect || action);
  return html`<cr-bar-button data-action=${action} ?data-primary=${variant === 'primary'} variant=${variant === 'primary' ? 'primary' : nothing} ?disabled=${disabled}
    ?data-loading=${loading} aria-busy=${WRITE_ACTIONS.has(action) && loading ? 'true' : 'false'} title=${hint}
    @click=${() => ctx.onAction?.(target, card.id)}>${spinner}${label}</cr-bar-button>`;
}

/**
 * One row: the next step (primary), the round-cap alternative, the plan toggle and "More".
 *
 * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {TodoWidgetViewContext} ctx
 * @param {ReturnType<typeof resolveTodoWidgetFlow>} flow
 */
function renderActions(card, ctx, flow) {
  const planOpen = Boolean(ctx.planById?.[card.id]);
  const act = (/** @type {TodoWidgetAction} */ action) => () => ctx.onAction?.(action, card.id);
  const menu = [...flow.menu.filter((action) => action !== 'open'), ...(flow.primary === 'open' ? [] : ['open'])];
  // A pending integration card takes the primary slot. A second merge or verify of the same
  // result is dropped: the server already says it can be confirmed as it is.
  const confirm = ctx.integrationById?.[card.id];
  const primary = confirm ? 'confirmIntegration' : flow.primary;
  const secondary = confirm
    ? [flow.primary, ...flow.secondary.filter((action) => action !== 'smartMerge' && action !== 'verifyIntegration')]
    : flow.secondary;
  // Rows of the shared `cr-dropdown-menu`; the trigger carries them so an open menu follows a re-render.
  const menuItems = menu.map((action) => {
    const { disabled, hint, redirect } = actionState(card, action, ctx);
    return {
      value: action,
      action: redirect || action,
      disabled,
      title: hint,
      label: action === 'explain' && ctx.explainById?.[card.id]?.open ? t('chatWidgets.explain.hide') : t(ACTION_LABELS[action] || action),
    };
  });
  const primaryState = actionState(card, flow.primary, ctx);
  const primaryHint = primaryState.redirect ? primaryState.hint : '';
  return html`${primaryHint ? html`<div class="meta muted" data-approve-hint>${primaryHint}</div>` : nothing}<div class="actions" data-actions-row>
    ${renderActionButton(card, primary, ctx, 'primary')}
    ${secondary.map((action) => renderActionButton(card, action, ctx, 'secondary'))}
    ${card.hasOwnPlan ? html`<cr-bar-button data-action="plan" aria-expanded=${planOpen ? 'true' : 'false'} @click=${act('plan')}>${t(planOpen ? 'chatWidgets.todo.hidePlan' : 'chatWidgets.todo.showPlan')}</cr-bar-button>` : nothing}
    ${menu.length ? html`<cr-bar-button data-action="more" data-more-menu aria-haspopup="menu" .menuItems=${menuItems}
      @click=${(/** @type {Event} */ event) => ctx.onMore?.(event, card.id)}
      @keydown=${(/** @type {KeyboardEvent} */ event) => { if (event.key === 'ArrowDown') { event.preventDefault(); ctx.onMore?.(event, card.id); } }}>${t('chatWidgets.todo.more')}<span class="mdi mdi-chevron-down" aria-hidden="true"></span></cr-bar-button>` : nothing}
  </div>${confirm?.effect ? html`<div class="meta muted" data-integration-effect>${confirm.effect}</div>` : nothing}`;
}

/**
 * @param {ReturnType<typeof resolveTodoWidgetFlow>['stages']} stages
 */
function renderStages(stages) {
  return html`<ol class="stages" data-stage-bar>
    ${stages.map((stage) => html`<li class="stage" data-stage=${stage.id} data-stage-status=${stage.status} aria-current=${stage.status === 'current' ? 'step' : 'false'}
      title=${stage.status === 'skipped' ? t('chatWidgets.todo.stageSkipped') : nothing}>${stage.id === 'execution' && stage.progress
      ? t('chatWidgets.todo.stage.executionProgress', { done: String(stage.progress.done), total: String(stage.progress.total) })
      : t(`chatWidgets.todo.stage.${stage.id}`)}</li>`)}
  </ol>`;
}

/**
 * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {TodoWidgetViewContext} ctx
 * @param {boolean} [gatesSkipped] work already runs past a skipped plan or approval stage
 */
function renderTrackSwitch(card, ctx, gatesSkipped = false) {
  const model = resolveTodoTrackSwitch(card);
  if (!model) return nothing;
  const busy = ctx.busyId === card.id;
  return html`<div class="track" data-track-switch>
    <span class="track-label">${t('chatWidgets.todo.trackLabel')}
      <cr-bar-select data-action="track" aria-label=${t('chatWidgets.todo.trackLabel')} ?disabled=${busy} .value=${live(model.value)}
        .options=${model.options.map((option) => ({ value: option.id, disabled: option.disabled,
          label: `${t(`chatWidgets.todo.track.${option.id}`)}${option.reason ? ` (${t(`chatWidgets.todo.trackLocked.${option.reason}`)})` : ''}` }))}
        @cr-change=${(/** @type {CustomEvent} */ e) => ctx.onTrack?.(card.id, e.detail.value)}></cr-bar-select>
    </span>
    ${gatesSkipped
      // The planning half of the track description no longer applies once work runs without it.
      ? html`<span class="muted track-cost" data-track-cost=${model.value} data-gates-skipped>${t('chatWidgets.todo.trackGatesSkipped')}</span>`
      : html`<span class="muted track-cost" data-track-cost=${model.value}>${t(`chatWidgets.todo.trackCost.${model.value}`)}</span>`}
  </div>`;
}

/**
 * Result of the last action on the card. A start renders as a status box: what was started, the
 * chat it runs in (a link) and, while the start lock holds, a live dot and why the start buttons
 * are gone.
 *
 * @param {import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {TodoWidgetViewContext} ctx
 * @param {boolean} locked
 */
function renderFeedback(card, ctx, locked) {
  const feedback = ctx.feedbackById?.[card.id];
  const active = card.activeStart;
  if (!feedback && active?.chatId) {
    return html`<div class="feedback-box" role="status" data-feedback="started" data-locked="true">
      <span class="feedback-dot" aria-hidden="true"></span><div class="feedback-body">
        <strong class="feedback-title">${t(`chatWidgets.todo.feedback.activeMode.${active.mode}`)}</strong>
        <div class="feedback-chat"><span class="muted">${t('chatWidgets.todo.feedback.inChat')}</span> <button type="button" class="chat-link" data-action="openChat" data-chat-id=${active.chatId} @click=${() => ctx.onAction?.('openChat', card.id)}>${active.chatId.slice(0, 8)}</button></div>
        <div class="muted feedback-hint">${t('chatWidgets.todo.feedback.lockedHint')}</div>
      </div></div>`;
  }
  if (!feedback) return nothing;
  if (feedback.kind === 'starting') {
    // Optimistic state: shown the moment the human confirms the picker, replaced by "started" once the chat exists.
    return html`<div class="feedback-box" role="status" data-feedback="starting" data-locked="true">
      <span class="feedback-dot" aria-hidden="true"></span>
      <div class="feedback-body"><strong class="feedback-title">${t('chatWidgets.todo.feedback.starting')}</strong></div>
    </div>`;
  }
  if (feedback.kind === 'started' || feedback.kind === 'roundResumed') {
    const title = feedback.action ? t(`chatWidgets.todo.feedback.startedAction.${feedback.action}`) : t(`chatWidgets.todo.feedback.${feedback.kind}`);
    // The "here" starts run in this very chat: no link to itself.
    const chat = feedback.chatId && feedback.action !== 'startHere' && feedback.action !== 'buildPlanHere'
      ? html`<div class="feedback-chat"><span class="muted">${t('chatWidgets.todo.feedback.inChat')}</span> <button type="button" class="chat-link" data-action="openChat" data-chat-id=${feedback.chatId} title=${feedback.chatTitle || ''}
            @click=${() => ctx.onAction?.('openChat', card.id)}>${feedback.chatTitle || feedback.chatId.slice(0, 8)}</button></div>`
      : nothing;
    return html`<div class="feedback-box" role="status" data-feedback=${feedback.kind} ?data-locked=${locked}>
      <span class="feedback-dot" aria-hidden="true"></span>
      <div class="feedback-body">
        <strong class="feedback-title">${title}</strong>
        ${chat}
        ${locked ? html`<div class="muted feedback-hint">${t('chatWidgets.todo.feedback.lockedHint')}</div>` : nothing}
      </div>
    </div>`;
  }
  const text = feedback.kind === 'track'
    ? t('chatWidgets.todo.feedback.track', { track: t(`chatWidgets.todo.track.${feedback.track || 'standard'}`) })
    : t(`chatWidgets.todo.feedback.${feedback.kind}`);
  return html`<cr-alert tone="info" role="status" data-feedback=${feedback.kind}>${text}</cr-alert>`;
}

/**
 * @param {string} id
 * @param {TodoWidgetViewContext} ctx
 */
function renderPlan(id, ctx) {
  const plan = ctx.planById?.[id];
  if (!plan) return nothing;
  if (plan.loading) return html`<div class="plan muted">${t('chatWidgets.loading')}</div>`;
  if (plan.error) return html`<cr-alert tone="error" role="alert">${t('chatWidgets.todo.planLoadError')}</cr-alert>`;
  // The plan changed while it was open: the text was reloaded and must be read again before approving.
  const changed = plan.changed ? html`<cr-alert tone="info" role="status" data-plan-changed>${t('chatWidgets.todo.planChanged')}</cr-alert>` : nothing;
  const source = Boolean(ctx.planSource?.has(id));
  const toggle = plan.markdown
    ? html`<div class="plan-toolbar"><button type="button" class="toggle" data-action="planFormat" aria-pressed=${source ? 'true' : 'false'} @click=${() => ctx.onAction?.('planFormat', id)}>${t(source ? 'chatWidgets.todo.planFormatted' : 'chatWidgets.todo.planSource')}</button></div>`
    : nothing;
  // markdown-it runs with `html: false`, so raw HTML in the plan is escaped before it reaches unsafeHTML.
  const body = plan.markdown && !source
    ? html`<div class="plan plan-md" data-plan-for=${id} data-plan-revision=${plan.updatedAt || ''}>${unsafeHTML(renderMarkdownHtml(plan.markdown))}</div>`
    : html`<pre class="plan" data-plan-for=${id} data-plan-revision=${plan.updatedAt || ''}>${plan.markdown || t('todo.noPlan')}</pre>`;
  return html`${changed}${toggle}${body}`;
}

/**
 * Card (full) or compact row (list / tree) of one todo.
 *
 * @param {import('./todoWidgetModel.js').TodoWidgetMissing | import('./todoWidgetModel.js').TodoWidgetLocked | import('./todoWidgetModel.js').TodoWidgetCard} card
 * @param {TodoWidgetViewContext} [ctx]
 */
export function renderTodoCard(card, ctx = {}) {
  if ('locked' in card && card.locked) return renderTodoCrossWorkspaceLocked(card, ctx);
  if (!card.found) return renderTodoNotFound({ ref: 'ref' in card ? card.ref : '' });
  const formatTime = ctx.formatTime || defaultFormatTime;
  const updated = formatTime(card.updatedAt);
  const planLabel = card.planInherited ? t('chatWidgets.todo.planInherited') : t(card.planKey);
  const error = ctx.errorById?.[card.id];
  const showWorkspace = shouldShowWorkspaceBadge(card, ctx.activeWorkspaceFolder);
  const planChip = html`<cr-badge pill tone=${todoPlanTone(card.plan)} class="plan-state" data-plan=${card.plan} title=${card.canBuildPlan ? t('chatWidgets.todo.buildPlanHint') : ''}>${t('chatWidgets.todo.planLabel', { state: planLabel })}</cr-badge>`;
  const review = html`<cr-todo-review-badge compact .item=${card.item} ?hasChildren=${card.progress.total > 0}></cr-todo-review-badge>`;
  if (ctx.child) {
    // A subtask in the tree: title, status, plan/review badges and "Open"; its actions live on its own card.
    return html`<section class="todo-card compact child" data-todo-id=${card.id} data-todo-status=${card.status} data-todo-plan=${card.plan}>
      <div class="head">
        <strong class="title">${card.title || t('chatWidgets.todo.untitled')}</strong>
        <cr-badge pill tone=${todoStatusTone(card.status)} class="status" data-status=${card.status}>${card.statusKey ? t(card.statusKey) : card.status}</cr-badge>
        ${planChip}
        ${review}
        <button type="button" class="toggle open-link" data-open-link @click=${() => ctx.onAction?.('open', card.id)}>${t('chatWidgets.todo.openShort')}</button>
      </div>
    </section>`;
  }
  const flow = resolveTodoWidgetFlow(card, {
    workflow: ctx.workflowById?.[card.id],
    activeWorkspaceFolder: ctx.activeWorkspaceFolder,
    started: ctx.feedbackById?.[card.id]?.started,
  });
  return html`<section class="todo-card ${ctx.compact ? 'compact' : ''}" data-todo-id=${card.id} data-todo-status=${card.status} data-todo-plan=${card.plan} data-todo-track=${card.track} data-flow-state=${flow.state} ?data-cross-workspace=${card.crossWorkspace}>
    <div class="head">
      <strong class="title">${card.title || t('chatWidgets.todo.untitled')}</strong>
      <cr-badge pill tone=${todoStatusTone(card.status)} class="status" data-status=${card.status}>${card.statusKey ? t(card.statusKey) : card.status}</cr-badge>
    </div>
    <div class="meta">
      ${showWorkspace ? html`<cr-badge pill tone="info" class="workspace" data-workspace-badge=${card.workspaceName}>${t('chatWidgets.workspaceBadge', { workspace: card.workspaceName })}</cr-badge>` : nothing}
      ${card.priorityKey ? html`<cr-badge pill outlined>${t('chatWidgets.todo.priority', { priority: t(card.priorityKey) })}</cr-badge>` : nothing}
      ${planChip}
      ${card.ancestorApproved ? html`<cr-badge pill tone="success" class="ancestor-approved" data-ancestor-approved>${t('chatWidgets.todo.ancestorApproved')}</cr-badge>` : nothing}
      ${card.progress.total ? html`<cr-badge pill outlined class="progress">${t('chatWidgets.todo.progress', { done: String(card.progress.done), total: String(card.progress.total) })}</cr-badge>` : nothing}
      ${review}
      ${updated && !ctx.compact ? html`<span class="muted updated">${t('chatWidgets.todo.updated', { time: updated })}</span>` : nothing}
    </div>
    ${ctx.compact ? nothing : renderStages(flow.stages)}
    ${ctx.compact ? nothing : renderTrackSwitch(card, ctx, flow.stages.some((stage) => stage.status === 'skipped'))}
    ${flow.roundCap ? html`<cr-alert tone="warn" role="status" data-round-cap>${t('chatWidgets.todo.roundCapNotice')}</cr-alert>` : nothing}
    ${card.scopeRequest ? html`<section class="scope-request" data-scope-request>
      <strong>${t('todo.scopeRequestHeading')}</strong>
      <ul>${card.scopeRequest.files.map((file) => html`<li><code>${file}</code></li>`)}</ul>
      ${card.scopeRequest.reason ? html`<div class="muted">${card.scopeRequest.reason}</div>` : nothing}
      <div class="actions">${card.scopeActions.map((action) => renderActionButton(card, action, ctx, 'secondary'))}</div>
    </section>` : nothing}
    ${card.startBlock ? html`<cr-alert tone="warn" role="status" data-start-block=${card.startBlock.reason}>${startBlockText(card)}</cr-alert>` : nothing}
    ${renderActions(card, ctx, flow)}
    ${renderFeedback(card, ctx, flow.startLocked)}
    ${error ? html`<cr-alert tone="error" role="alert">${error}</cr-alert>` : nothing}
    ${renderWidgetExplainPanel(ctx.explainById?.[card.id], () => ctx.onAction?.('explain', card.id))}
    ${renderPlan(card.id, ctx)}
  </section>`;
}

/**
 * @param {Array<import('./todoWidgetModel.js').TodoWidgetMissing | import('./todoWidgetModel.js').TodoWidgetLocked | import('./todoWidgetModel.js').TodoWidgetCard>} cards
 * @param {TodoWidgetViewContext} [ctx]
 */
export function renderTodoList(cards, ctx = {}) {
  return html`<div class="todo-list">${cards.map((card) => renderTodoCard(card, { ...ctx, compact: true }))}</div>`;
}

/**
 * Expandable tree: the root is open by default, every other node with children starts closed.
 *
 * @param {import('./todoWidgetModel.js').TodoWidgetTreeNode} node
 * @param {TodoWidgetViewContext & { expanded?: Set<string>, onToggle?: (id: string) => void }} [ctx]
 * @param {number} [depth]
 */
export function renderTodoTree(node, ctx = {}, depth = 0) {
  const card = node.card;
  if ('locked' in card && card.locked) return renderTodoCrossWorkspaceLocked(card, ctx);
  if (!card.found) return renderTodoNotFound({ ref: 'ref' in card ? card.ref : '' });
  const open = depth === 0 ? !ctx.expanded?.has(`-${card.id}`) : Boolean(ctx.expanded?.has(card.id));
  const toggle = node.children.length
    ? html`<button type="button" class="toggle" data-action="toggle" aria-expanded=${open ? 'true' : 'false'}
        @click=${() => ctx.onToggle?.(depth === 0 ? `-${card.id}` : card.id)}>${t(open ? 'chatWidgets.todo.collapse' : 'chatWidgets.todo.expand', { count: String(node.children.length) })}</button>`
    : nothing;
  return html`<div class="tree-node" data-depth=${String(depth)}>
    ${renderTodoCard(card, { ...ctx, compact: depth > 0, child: depth > 0 })}
    ${toggle}
    ${open && node.children.length ? html`<div class="tree-children" role="group">${node.children.map((child) => renderTodoTree(child, ctx, depth + 1))}</div>` : nothing}
  </div>`;
}

/**
 * Whole widget body. A failed refresh after a successful load keeps the last data and adds a small
 * non-blocking note; only a failure before any data replaces the content.
 *
 * @param {{
 *   items?: Record<string, any>[] | null,
 *   entries?: Record<string, any>[] | null,
 *   loadError: boolean,
 *   todoIds: string[],
 *   mode: unknown,
 *   ctx: TodoWidgetViewContext & { expanded?: Set<string>, onToggle?: (id: string) => void },
 * }} state
 */
export function renderTodoWidgetBody(state) {
  const hasEntries = Array.isArray(state.entries);
  const hasItems = Array.isArray(state.items);
  if (state.loadError && !hasEntries && !hasItems) return html`<cr-alert tone="error" role="alert">${t('chatWidgets.todo.loadError')}</cr-alert>`;
  if (!hasEntries && !hasItems) return html`<div class="muted">${t('chatWidgets.loading')}</div>`;
  const stale = state.loadError ? html`<div class="stale-note muted" role="status" data-stale>${t('chatWidgets.todo.refreshError')}</div>` : nothing;
  const mode = normalizeTodoWidgetMode(state.mode);
  if (hasEntries) {
    const entries = /** @type {Record<string, any>[]} */ (state.entries);
    if (mode === 'tree') {
      return html`${stale}${entries.map((entry) => renderTodoTree(buildTodoWidgetTreeFromEntry(entry), state.ctx))}`;
    }
    const cards = entries.map((entry) => buildTodoWidgetCardFromEntry(entry));
    if (mode === 'list' || cards.length > 1) return html`${stale}${renderTodoList(cards, state.ctx)}`;
    return html`${stale}${renderTodoCard(cards[0] || { found: false, ref: '' }, state.ctx)}`;
  }
  const items = /** @type {Record<string, any>[]} */ (state.items);
  if (mode === 'tree') {
    return html`${stale}${state.todoIds.map((id) => renderTodoTree(buildTodoWidgetTree(items, id), state.ctx))}`;
  }
  const cards = state.todoIds.map((id) => buildTodoWidgetCard(items, id));
  if (mode === 'list' || cards.length > 1) return html`${stale}${renderTodoList(cards, state.ctx)}`;
  return html`${stale}${renderTodoCard(cards[0] || { found: false, ref: '' }, state.ctx)}`;
}
