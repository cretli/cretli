import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildTodoWidgetCard, buildTodoWidgetTree, isTodoPlanEntryStale, mergeTodoWidgetItems, readTodoWidgetProps, resolvePlanApproveRequest } from '../app_front/features/chat/widgets/todo/todoWidgetModel.js';
import { renderTodoCard, renderTodoList, renderTodoTree, renderTodoWidgetBody } from '../app_front/features/chat/widgets/todo/todoWidgetView.js';
import { en } from '../app_front/i18n/en.js';

/**
 * Flatten a lit TemplateResult into markup text (static parts plus primitive values), enough to
 * assert labels, data attributes and which action buttons a state renders.
 * @param {any} value
 * @returns {string}
 */
function flatten(value) {
  if (value == null || typeof value === 'symbol' || typeof value === 'function' || typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(flatten).join('');
  if (typeof value === 'object' && Array.isArray(value.strings)) {
    // An unquoted attribute binding (`attr=${v}`) is printed quoted, like the browser serializes it.
    return value.strings.map((/** @type {string} */ part, /** @type {number} */ i) => {
      if (i >= value.values.length) return part;
      const bound = value.values[i];
      if (/[\w-]=$/.test(part)) return `${part}"${typeof bound === 'boolean' ? String(bound) : flatten(bound)}"`;
      return part + flatten(bound);
    }).join('');
  }
  // Directive results (e.g. unsafeHTML of the rendered plan) carry their arguments in `values`.
  if (typeof value === 'object' && value._$litDirective$ && Array.isArray(value.values)) return value.values.map(flatten).join('');
  // Rows of the "More" menu are data of the shared cr-dropdown-menu, not markup.
  if (typeof value === 'object' && value.action && value.label) return `<row data-action="${value.value}" ?disabled="${value.disabled}">${value.label}</row>`;
  if (typeof value === 'object') return '';
  return String(value);
}

/** @param {string} markup */
function primary(markup) {
  return /data-action="([A-Za-z]+)" \?data-primary="true"/.exec(markup)?.[1] || '';
}

/** @param {string} markup */
function actions(markup) {
  return [...markup.matchAll(/data-action="([A-Za-z]+)"/g)].map((m) => m[1]);
}

const ROOT = 'aaaaaaaa-0000-4000-8000-000000000001';
const items = [
  { id: ROOT, title: 'Root', status: 'doing', priority: 'high', updatedAt: '2026-11-20T10:00:00.000Z', plan: { markdown: '# plan', approvedAt: '2026-11-01T00:00:00.000Z' } },
  { id: 'bbbbbbbb-0000-4000-8000-000000000002', parentId: ROOT, title: 'Second', status: 'done', siblingIndex: 1 },
  { id: 'cccccccc-0000-4000-8000-000000000003', parentId: ROOT, title: 'First', status: 'ready', siblingIndex: 0 },
  { id: 'dddddddd-0000-4000-8000-000000000004', title: 'Draft plan', status: 'idea', plan: { markdown: 'draft' }, updatedAt: '2026-11-21T10:00:00.000Z' },
  { id: 'eeeeeeee-0000-4000-8000-000000000005', title: 'No plan', status: 'idea' },
  { id: 'ffffffff-0000-4000-8000-000000000006', title: 'Parked', status: 'deferred', plan: { markdown: 'p', approvedAt: '2026-11-02T00:00:00.000Z' } },
  { id: 'gggggggg-0000-4000-8000-000000000007', parentId: 'bbbbbbbb-0000-4000-8000-000000000002', title: 'Own draft under approved root', status: 'idea', plan: { markdown: 'leaf draft' }, updatedAt: '2026-11-22T10:00:00.000Z' },
];
const ctx = { formatTime: (/** @type {string} */ iso) => `T(${iso})` };

// State: no plan.
{
  const card = buildTodoWidgetCard(items, 'eeeeeeee-0000-4000-8000-000000000005');
  assert.equal(card.found, true);
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-plan="none"/);
  assert.ok(markup.includes(`Plan: ${en.chatWidgets.todo.planNone}`));
  assert.ok(markup.includes(en.todo.statusIdea));
  assert.deepEqual(actions(markup), ['track', 'buildPlan', 'buildPlanHere', 'more', 'startHere', 'ready', 'defer', 'explain', 'open'], 'no plan: neither Show plan nor Approve plan');
  assert.equal(primary(markup), 'buildPlan', 'the next step without a plan is a draft');
}

// State: draft plan offers Approve plan (same rule as the Todo panel banner).
{
  const card = buildTodoWidgetCard(items, 'dddddddd-0000-4000-8000-000000000004');
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-plan="draft"/);
  assert.ok(markup.includes(`Plan: ${en.chatWidgets.todo.planDraft}`));
  assert.deepEqual(actions(markup), ['track', 'approve', 'reviewPlan', 'plan', 'more', 'approveAndRun', 'startHere', 'ready', 'defer', 'explain', 'open']);
  assert.equal(primary(markup), 'approve', 'standard track: approve first');
  assert.ok(markup.includes('T(2026-11-21T10:00:00.000Z)'), 'the full card shows the update time');
}

// State: approved (own) with children progress; a container gets no status actions.
{
  const card = buildTodoWidgetCard(items, ROOT);
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-plan="approved"/);
  assert.ok(markup.includes(`Plan: ${en.chatWidgets.todo.planApproved}`));
  assert.ok(markup.includes('1/2'));
  assert.ok(markup.includes(en.todo.priorityHigh));
  assert.match(markup, /<cr-todo-review-badge compact/);
  assert.deepEqual(actions(markup), ['track', 'continue', 'plan', 'more', 'startHere', 'open']);
  assert.equal(primary(markup), 'continue', 'a running root continues its work');
}

// State: approved via the ancestor is shown as inherited; the leaf has no own plan to approve.
{
  const card = buildTodoWidgetCard(items, 'cccccccc-0000-4000-8000-000000000003');
  assert.equal(card.found && card.planInherited, true);
  const markup = flatten(renderTodoCard(card, ctx));
  assert.ok(markup.includes(en.chatWidgets.todo.planInherited));
  assert.deepEqual(actions(markup), ['run', 'more', 'startHere', 'defer', 'explain', 'open'], 'ready leaf may be deferred, not re-readied; an inheriting child has no track switch');
  assert.equal(primary(markup), 'run');
}

// State: deferred may go back to ready, never deferred again.
{
  const card = buildTodoWidgetCard(items, 'ffffffff-0000-4000-8000-000000000006');
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-status="deferred"/);
  assert.ok(markup.includes(en.todo.statusDeferred));
  assert.deepEqual(actions(markup), ['track', 'open', 'plan', 'more', 'ready', 'explain']);
}

// State: deleted / unknown todo renders a not-found card, not an error.
{
  const card = buildTodoWidgetCard(items, '99999999-gone');
  assert.deepEqual(card, { found: false, ref: '99999999-gone' });
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-state="missing"/);
  assert.ok(markup.includes(en.chatWidgets.todo.notFound));
  assert.deepEqual(actions(markup), []);
  assert.equal(buildTodoWidgetCard(null, 'x').found, false);
}

// Busy and error state on one card.
{
  const id = 'dddddddd-0000-4000-8000-000000000004';
  const markup = flatten(renderTodoCard(buildTodoWidgetCard(items, id), { ...ctx, busyId: id, busyAction: 'approve', errorById: { [id]: 'Conflict' }, planById: { [id]: { markdown: 'FULL PLAN' } } }));
  assert.match(markup, /role="alert">Conflict/);
  assert.match(markup, /data-action="approve"[^>]*\?data-loading="true" aria-busy="true"[^>]*><span class="btn-spinner"/, 'clicked action shows spinner and aria-busy immediately');
  assert.match(markup, /<cr-bar-button data-action="more" data-more-menu/);
  assert.match(markup, /<row data-action="ready" \?disabled="true"/, 'other actions stay disabled without a spinner');
  assert.doesNotMatch(markup, /data-action="ready"[^>]*><span class="btn-spinner"/);
  assert.ok(markup.includes(en.chatWidgets.todo.hidePlan));
  // The open plan defaults to the formatted Markdown view with a switch to the raw source.
  assert.match(markup, /class="plan plan-md" data-plan-for="dddddddd/);
  assert.match(markup, /data-action="planFormat" aria-pressed="false"/);
  assert.ok(markup.includes(en.chatWidgets.todo.planSource));
  const source = flatten(renderTodoCard(buildTodoWidgetCard(items, id), { ...ctx, planById: { [id]: { markdown: 'FULL PLAN' } }, planSource: new Set([id]) }));
  assert.match(source, /<pre class="plan" data-plan-for="dddddddd[^>]*>FULL PLAN<\/pre>/);
  assert.match(source, /data-action="planFormat" aria-pressed="true"/);
  assert.ok(source.includes(en.chatWidgets.todo.planFormatted));
}

// List: compact cards, one per id (missing ids keep their slot).
{
  const markup = flatten(renderTodoList([ROOT, 'nope'].map((id) => buildTodoWidgetCard(items, id)), ctx));
  assert.equal((markup.match(/class="todo-card compact"/g) || []).length, 1);
  assert.equal((markup.match(/data-todo-state="missing"/g) || []).length, 1);
  assert.ok(!markup.includes('T(2026-11-20'), 'compact cards drop the update time');
}

// Tree: children follow siblingIndex; root expanded by default, children collapsible.
{
  const tree = buildTodoWidgetTree(items, ROOT);
  assert.deepEqual(tree.children.map((node) => node.card.found && node.card.title), ['First', 'Second']);
  const open = flatten(renderTodoTree(tree, ctx));
  assert.ok(open.indexOf('First') < open.indexOf('Second'));
  assert.match(open, /aria-expanded="true"/);
  const closed = flatten(renderTodoTree(tree, { ...ctx, expanded: new Set([`-${ROOT}`]) }));
  assert.ok(!closed.includes('First'));
  assert.match(closed, /aria-expanded="false"/);
  // A parent cycle in corrupt data does not recurse forever.
  const cyclic = [{ id: 'loop-a', parentId: 'loop-b', title: 'A' }, { id: 'loop-b', parentId: 'loop-a', title: 'B' }];
  assert.equal(buildTodoWidgetTree(cyclic, 'loop-a').children.length, 1);
}

// State: own draft under an approved ancestor stays a draft (with a hint) and keeps Approve,
// exactly like the Todo panel banner.
{
  const card = buildTodoWidgetCard(items, 'gggggggg-0000-4000-8000-000000000007');
  assert.equal(card.found && card.plan, 'draft');
  assert.equal(card.found && card.planInherited, false);
  assert.equal(card.found && card.ancestorApproved, true);
  const markup = flatten(renderTodoCard(card, ctx));
  assert.match(markup, /data-todo-plan="draft"/);
  assert.ok(markup.includes(`Plan: ${en.chatWidgets.todo.planDraft}`));
  assert.ok(!markup.includes(en.chatWidgets.todo.planInherited));
  assert.match(markup, /data-ancestor-approved/);
  assert.ok(markup.includes(en.chatWidgets.todo.ancestorApproved));
  assert.deepEqual(actions(markup), ['approve', 'reviewPlan', 'plan', 'more', 'approveAndRun', 'startHere', 'ready', 'defer', 'explain', 'open']);
  // A leaf without its own plan under the same root is shown as approved via the parent, no hint.
  const inherited = flatten(renderTodoCard(buildTodoWidgetCard(items, 'cccccccc-0000-4000-8000-000000000003'), ctx));
  assert.doesNotMatch(inherited, /data-ancestor-approved/);
}

// Explain panel renders advisory AI summary on demand when open.
{
  const id = 'dddddddd-0000-4000-8000-000000000004';
  const card = buildTodoWidgetCard(items, id);
  const loading = flatten(renderTodoCard(card, { ...ctx, explainById: { [id]: { open: true, loading: true } } }));
  assert.ok(loading.includes(en.chatWidgets.explain.loading));
  const shown = flatten(renderTodoCard(card, {
    ...ctx,
    explainById: {
      [id]: {
        open: true,
        loading: false,
        ai: {
          status: 'ok',
          sections: { about: 'Adds explain.', decision: 'Approve the draft plan.', risk: 'Check tests.' },
        },
      },
    },
  }));
  assert.ok(shown.includes(en.chatWidgets.explain.hide));
  assert.ok(shown.includes(en.chatWidgets.explain.section.decision));
  assert.ok(shown.includes('Approve the draft plan.'));
}

// F1: the approval is bound to the revision of the plan text on screen.
{
  const id = 'dddddddd-0000-4000-8000-000000000004';
  const card = buildTodoWidgetCard(items, id);
  // Plan not open: the card revision, like the Todo panel banner.
  assert.deepEqual(resolvePlanApproveRequest(card, undefined), { allowed: true, expectedUpdatedAt: '2026-11-21T10:00:00.000Z' });
  // Plan open and current: the detail revision the text was read at.
  const current = { markdown: 'draft', updatedAt: '2026-11-21T10:00:00.000Z', listUpdatedAt: '2026-11-21T10:00:00.000Z' };
  assert.equal(isTodoPlanEntryStale(card, current), false);
  assert.deepEqual(resolvePlanApproveRequest(card, current), { allowed: true, expectedUpdatedAt: '2026-11-21T10:00:00.000Z' });
  // A refresh brought a newer revision while the old text is displayed: approval is blocked, never
  // sent with the newer revision.
  const newer = buildTodoWidgetCard(items.map((row) => (row.id === id ? { ...row, updatedAt: '2026-11-23T08:00:00.000Z', plan: { markdown: 'rewritten' } } : row)), id);
  assert.equal(isTodoPlanEntryStale(newer, current), true);
  assert.deepEqual(resolvePlanApproveRequest(newer, current), { allowed: false, reason: 'changed' });
  const blocked = flatten(renderTodoCard(newer, { ...ctx, planById: { [id]: current } }));
  assert.match(blocked, /data-action="approve" \?data-primary="true" variant="primary" \?disabled="true"/);
  // While the text reloads, approve stays blocked; after reload it carries the new revision and the
  // "plan changed" notice tells the human to read it again.
  assert.deepEqual(resolvePlanApproveRequest(newer, { loading: true, listUpdatedAt: '2026-11-23T08:00:00.000Z', changed: true }), { allowed: false, reason: 'loading' });
  assert.deepEqual(resolvePlanApproveRequest(newer, { error: true, listUpdatedAt: '2026-11-23T08:00:00.000Z' }), { allowed: false, reason: 'loading' });
  const reloaded = { markdown: 'rewritten', updatedAt: '2026-11-23T08:00:00.000Z', listUpdatedAt: '2026-11-23T08:00:00.000Z', changed: true };
  assert.deepEqual(resolvePlanApproveRequest(newer, reloaded), { allowed: true, expectedUpdatedAt: '2026-11-23T08:00:00.000Z' });
  const notice = flatten(renderTodoCard(newer, { ...ctx, planById: { [id]: reloaded } }));
  assert.match(notice, /data-plan-changed/);
  assert.ok(notice.includes(en.chatWidgets.todo.planChanged));
  assert.ok(notice.includes('rewritten'));
  assert.match(notice, /data-action="approve" \?data-primary="true" variant="primary" \?disabled="false"/);
  // A plan that is already approved (or absent) is never approvable from the widget.
  assert.deepEqual(resolvePlanApproveRequest(buildTodoWidgetCard(items, ROOT), undefined), { allowed: false, reason: 'unavailable' });
  assert.deepEqual(resolvePlanApproveRequest(buildTodoWidgetCard(items, 'missing'), undefined), { allowed: false, reason: 'unavailable' });
}

// F4: a failed refresh keeps the last data and shows a small non-blocking note.
{
  const base = { todoIds: ['dddddddd-0000-4000-8000-000000000004'], mode: 'card', ctx };
  const fresh = flatten(renderTodoWidgetBody({ ...base, items, loadError: false }));
  assert.doesNotMatch(fresh, /data-stale/);
  const stale = flatten(renderTodoWidgetBody({ ...base, items, loadError: true }));
  assert.match(stale, /data-stale/);
  assert.ok(stale.includes(en.chatWidgets.todo.refreshError));
  assert.ok(stale.includes('Draft plan'), 'the last loaded card stays visible');
  const first = flatten(renderTodoWidgetBody({ ...base, items: null, loadError: true }));
  assert.ok(first.includes(en.chatWidgets.todo.loadError));
  assert.doesNotMatch(first, /data-stale/);
  assert.ok(flatten(renderTodoWidgetBody({ ...base, items: null, loadError: false })).includes(en.chatWidgets.loading));
  const treeStale = flatten(renderTodoWidgetBody({ ...base, todoIds: [ROOT], mode: 'tree', items, loadError: true }));
  assert.match(treeStale, /data-stale/);
  assert.ok(treeStale.includes('First'));
}

// Props: marker references and instances share one shape; mode falls back to card.
assert.deepEqual(readTodoWidgetProps({ todo_ids: ['a', ' ', 'b'] }), { todoIds: ['a', 'b'], mode: 'card' });
assert.equal(readTodoWidgetProps({ todo_ids: ['a'], mode: 'tree' }).mode, 'tree');
assert.equal(readTodoWidgetProps({ todo_ids: ['a'], mode: 'tile' }).mode, 'card');

// The host dispatches each built-in type to its renderer, and a `cretli-ref todo=` marker becomes a card.
const host = readFileSync(new URL('../app_front/features/chat/widgets/cr-chat-widget.js', import.meta.url), 'utf8');
for (const [type, renderer] of [['todo', 'renderTodoWidget'], ['app', 'renderAppWidget'], ['decision', 'renderDecisionWidget'], ['usage', 'renderUsageWidget']]) {
  assert.match(host, new RegExp(`\\['${type}', ${renderer}\\]`), `${type} is registered`);
}
assert.match(host, /props: \{ todo_ids: \[this\.todoId\], mode: 'card' \}/);
// Live data comes from one page-wide coordinator (todosChanged window event + /api/todos writes),
// never from a polling loop; each widget subscribes on connect and unsubscribes on disconnect.
const component = readFileSync(new URL('../app_front/features/chat/widgets/todo/cr-todo-widget.js', import.meta.url), 'utf8');
assert.match(component, /addEventListener\('cretli:todo-changed'/);
assert.match(component, /removeEventListener\('cretli:todo-changed'/);
assert.match(component, /this\._unsubscribeRefresh = refresh\.subscribe\(this\._onRefresh\)/);
assert.match(component, /this\._unsubscribeRefresh\?\.\(\)/);
assert.doesNotMatch(component, /setInterval|setTimeout|invalidateTodoListCache\(\)/);
// Merging itemOnly PATCH updates replaces matching rows in place without re-fetching.
{
  const updated = { ...items[3], plan: { markdown: 'draft', approvedAt: '2026-11-28T18:00:00.000Z' } };
  const merged = mergeTodoWidgetItems(items, [updated]);
  assert.ok(Array.isArray(merged));
  assert.equal(merged.length, items.length);
  const card = buildTodoWidgetCard(merged, 'dddddddd-0000-4000-8000-000000000004');
  assert.equal(card.found && card.plan, 'approved');
  assert.equal(card.found && card.canApprovePlan, false);
  assert.equal(mergeTodoWidgetItems(items, []), items);
}

console.log('chat-widget-todo-renderer: ok');

// Open work offers its next step plus "work on it here" in the menu; done, deferred and
// other-workspace cards do not start anything (starting goes through the active workspace).
{
  const startActions = (/** @type {string} */ markup) => [...markup.matchAll(/data-action="(buildPlan|buildPlanHere|reviewPlan|startHere|run|approveAndRun|moreRound)"/g)].map((m) => m[1]);
  const idea = flatten(renderTodoCard(buildTodoWidgetCard(items, 'eeeeeeee-0000-4000-8000-000000000005'), ctx));
  assert.deepEqual(startActions(idea), ['buildPlan', 'buildPlanHere', 'startHere']);
  assert.ok(idea.includes(en.chatWidgets.todo.startHere));
  const doing = flatten(renderTodoCard(buildTodoWidgetCard(items, ROOT), ctx));
  assert.deepEqual(startActions(doing), ['startHere'], 'a running container continues; it can still be worked on here');
  assert.deepEqual(startActions(flatten(renderTodoCard(buildTodoWidgetCard(items, 'bbbbbbbb-0000-4000-8000-000000000002'), ctx))), []);
  assert.deepEqual(startActions(flatten(renderTodoCard(buildTodoWidgetCard(items, 'ffffffff-0000-4000-8000-000000000006'), ctx))), []);
  const foreign = buildTodoWidgetCard(items, 'eeeeeeee-0000-4000-8000-000000000005', { workspaceName: 'Other', workspaceFolder: '/other', crossWorkspace: true });
  const foreignMarkup = flatten(renderTodoCard(foreign, { ...ctx, activeWorkspaceFolder: '/mine' }));
  assert.deepEqual(startActions(foreignMarkup), []);
  assert.equal(primary(foreignMarkup), 'open', 'another workspace falls back to Open');
}

// Draft creation is available only without an own plan or approved ancestor.
for (const mode of ['card', 'list', 'tree']) {
  const id = 'eeeeeeee-0000-4000-8000-000000000005';
  const card = buildTodoWidgetCard(items, id);
  assert.equal(card.found && card.canBuildPlan, true);
  const markup = flatten(renderTodoWidgetBody({ items, todoIds: [id], mode, ctx }));
  // The model is shared across presentations; the host wires the same action.
  assert.match(flatten(renderTodoCard(card, ctx)), /data-action="buildPlan"/);
  assert.match(markup, /data-action="buildPlan"/);
}
for (const id of [ROOT, items[1].id, items[3].id, items[6].id]) {
  const card = buildTodoWidgetCard(items, id);
  assert.equal(card.found && card.canBuildPlan, false);
}
const report = { id: 'report', title: 'Feedback', status: 'idea', feedbackOrigin: { kind: 'extracted', reportId: 'original' } };
const reportCard = buildTodoWidgetCard([report], report.id);
assert.equal(reportCard.found && reportCard.canBuildPlan, false);
assert.match(flatten(renderTodoCard(reportCard, ctx)), /data-action="reviewPlan"/);
const foreignDraft = buildTodoWidgetCard([{ id: 'foreign', title: 'Foreign', status: 'idea' }], 'foreign', { workspaceName: 'Elsewhere', workspaceFolder: '/elsewhere', crossWorkspace: true });
assert.doesNotMatch(flatten(renderTodoCard(foreignDraft, { activeWorkspaceFolder: '/here' })), /data-action="buildPlan"/);
