import { html, nothing } from 'lit';
import { keyed } from 'lit/directives/keyed.js';
import { t } from '../../../i18n/index.js';
import { todoProblem } from '../todoProgress.js';

const LABELS = {
  attention: 'todo.progressAttention', doing: 'todo.statusDoing', pending: 'todo.progressPending',
  deferred: 'todo.statusDeferred', done: 'todo.statusDone',
};
const ICONS = {
  attention: 'mdi-alert-circle', doing: 'mdi-circle-slice-4', pending: 'mdi-circle-outline',
  deferred: 'mdi-clock-outline', done: 'mdi-check-circle',
};
const OPEN = new Set(['attention', 'doing']);
/** One bar segment per task stays readable up to here; above it segments merge per state. */
const MAX_SEGMENTS = 24;
/** Shorter lists are shown whole, longer ones fold finished and distant work. */
const FOLD_FROM = 7;
const NEXT_SHOWN = 3;

function problemText(row) {
  const problem = todoProblem(row);
  if (problem === 'blocked') return String(row.blockedReason).trim();
  return problem ? t(problem === 'scope' ? 'todo.progressScope' : 'todo.progressReview') : '';
}

function nodeNote(node, ageLabel) {
  if (node.nodes.length) return '';
  if (node.state === 'attention') return problemText(node.row);
  if (node.state === 'doing') {
    const what = t(node.activity === 'active' ? 'todo.progressAgentActive'
      : node.activity === 'waiting' ? 'todo.progressAgentWaiting' : 'todo.progressNoAgent');
    const age = ageLabel(node.row.chatLastAt || node.row.updatedAt);
    return age ? `${what} · ${age}` : what;
  }
  if (node.state === 'deferred') return t(LABELS.deferred);
  return node.row.status === 'idea' ? t('todo.statusIdea') : '';
}

function renderNode(node, ctx, expandId) {
  const title = node.row.title || `#${String(node.row.id).slice(0, 8)}`;
  const note = nodeNote(node, ctx.ageLabel);
  const stage = node.nodes.length > 0;
  const next = node.row.id === expandId;
  const spinning = node.activity === 'active';
  return html`
    <li class="todo-step" data-state=${node.state} data-activity=${node.activity || nothing} ?data-stage=${stage}>
      <button type="button" class="todo-step-row" data-agent-nav data-id=${node.row.id} @click=${() => ctx.onOpen(String(node.row.id))}>
        <span class="todo-step-icon mdi ${spinning ? 'mdi-loading mdi-spin' : ICONS[node.state]}" role="img" aria-label=${t(LABELS[node.state])}></span>
        <span class="todo-step-text">
          <span class="todo-step-title">${title}</span>
          ${note ? html`<span class="todo-step-note">${note}</span>` : nothing}
        </span>
        ${stage ? html`<span class="todo-step-count">${node.leaves.filter(state => state === 'done').length}/${node.leaves.length}</span>` : nothing}
        <span class="todo-step-go mdi mdi-chevron-right" aria-hidden="true"></span>
      </button>
      ${stage && (next || OPEN.has(node.state)) ? renderSteps(node.nodes, ctx) : nothing}
    </li>`;
}

function renderFold(key, label, nodes, ctx) {
  return html`
    <li class="todo-step-fold" data-fold=${key}>
      <details class="cr-disclosure cr-disclosure--compact">
        <summary>${label}</summary>
        <ol class="todo-steps">${nodes.map(node => renderNode(node, ctx, ''))}</ol>
      </details>
    </li>`;
}

/** Steps in plan order: finished work folds away above, distant work below. */
function renderSteps(nodes, ctx) {
  // With nothing running, unfold the stage that comes next.
  const expandId = nodes.some(node => OPEN.has(node.state)) ? ''
    : nodes.find(node => node.state === 'pending')?.row.id || '';
  let foldDone = 0;
  let cut = nodes.length;
  if (nodes.length >= FOLD_FROM) {
    const lead = nodes.findIndex(node => node.state !== 'done');
    const doneCount = lead < 0 ? nodes.length : lead;
    // The last finished step stays visible, so the list says where work stopped.
    if (lead > 0 && doneCount > 2) foldDone = doneCount - 1;
    const lastOpen = nodes.reduce((last, node, index) => (OPEN.has(node.state) ? index : last), doneCount - 1);
    const nextEnd = lastOpen + 1 + NEXT_SHOWN;
    // Folding a single row would save nothing.
    if (nodes.length - nextEnd > 1) cut = nextEnd;
  }
  return html`
    <ol class="todo-steps">
      ${foldDone ? renderFold('done', t('todo.progressFoldDone', { count: foldDone }), nodes.slice(0, foldDone), ctx) : nothing}
      ${nodes.slice(foldDone, cut).map(node => renderNode(node, ctx, expandId))}
      ${cut < nodes.length ? renderFold('next', t('todo.progressFoldNext', { count: nodes.length - cut }), nodes.slice(cut), ctx) : nothing}
    </ol>`;
}

function renderBar({ states, groups, total }) {
  const segments = total <= MAX_SEGMENTS
    ? states.map(state => ({ state, size: 1 }))
    : ['done', 'attention', 'doing', 'pending', 'deferred'].map(state => ({ state, size: groups[state].length })).filter(row => row.size);
  return html`<div class="todo-progress-bar" aria-hidden="true">
    ${segments.map(({ state, size }) => html`<span data-state=${state} style=${`flex-grow:${size}`}></span>`)}
  </div>`;
}

/**
 * @param {string} id
 * @param {ReturnType<typeof import('../todoProgress.js').buildTodoProgress>} progress
 * @param {{ onOpen: (id: string) => void, ageLabel: (iso: unknown) => string }} ctx
 */
export function renderTodoProgress(id, progress, ctx) {
  if (!progress) return nothing;
  const { groups, done, total, remaining } = progress;
  const summary = t('todo.progressCount', { done, total });
  return keyed(id, html`
    <section class="todo-progress" aria-label=${summary}>
      <header class="todo-progress-head">
        <p class="todo-progress-count"><strong>${done}</strong> ${t('todo.progressOf', { total })}</p>
        <p class="todo-progress-left">${remaining ? t('todo.progressRemaining', { remaining }) : done === total ? t('todo.progressAllDone') : nothing}</p>
      </header>
      ${renderBar(progress)}
      <ul class="todo-progress-legend">
        ${['attention', 'doing', 'pending', 'deferred'].filter(state => groups[state].length).map(state => html`
          <li data-state=${state}>${t(LABELS[state])} <strong>${groups[state].length}</strong></li>`)}
      </ul>
      ${renderSteps(progress.nodes, ctx)}
    </section>
  `);
}

/** Status line of a parent whose status follows its children, so it is not a field. */
export function renderTodoTreeStatus(item, age) {
  if (item.status !== 'doing' && item.status !== 'done') return nothing;
  return html`
    <span class="todo-tree-status" title=${t('todo.statusFromChildren')}>${t(LABELS[item.status])}</span>
    <span class="todo-tree-age">${age}</span>`;
}
