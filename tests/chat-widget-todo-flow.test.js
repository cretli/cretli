/**
 * The `todo` chat widget as the flow's remote control: one primary action per track × state, the
 * stage bar, the track switch, round-cap actions, "approve and run" with CAS, the
 * `meta/todoWidgetAction` note (route dedupe, history write, render) and the component's track
 * change.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildTodoWidgetCard,
  buildTodoWidgetTree,
  resolveApproveAndRunRequest,
  resolveTodoTrackSwitch,
  resolveTodoWidgetFlow,
  TODO_WIDGET_PRIMARY_TABLE,
  todoWidgetStartSnapshot,
  needsUnapprovedStartConfirm,
} from '../app_front/features/chat/widgets/todo/todoWidgetModel.js';
import { renderTodoCard, renderTodoTree } from '../app_front/features/chat/widgets/todo/todoWidgetView.js';
import { approveAndRunTodo, approveTodoPlan, recordTodoWidgetAction, todoWidgetActionKey } from '../app_front/features/chat/widgets/todo/todoWidgetActions.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import {
  appendTodoWidgetActionHistoryRecord,
  buildTodoWidgetActionHistoryRecord,
  parseTodoWidgetActionHistoryPayload,
} from '../lib/chat-widgets/history.js';
import { isValidSdkHistoryRecord } from '../lib/persist/chat-history-validate.js';
import { isServerAuthoredHistoryMeta } from '../app_front/features/chat/sdkEventReplayGuard.js';
import { formatHistoryEvent } from '../lib/mcp/builtin/chat-history-format.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';

/**
 * Flatten a lit TemplateResult into markup text (see chat-widget-todo-renderer.test.js).
 * @param {any} value
 * @returns {string}
 */
/**
 * Click handlers of every template whose static markup binds data-action to `action`.
 * @param {any} value
 * @param {string} action
 * @returns {Function[]}
 */
function collectClickHandlers(value, action) {
  if (Array.isArray(value)) return value.flatMap((item) => collectClickHandlers(item, action));
  if (!value || typeof value !== 'object' || !Array.isArray(value.strings)) return [];
  /** @type {Function[]} */
  const found = [];
  const actionAt = value.strings.findIndex((/** @type {string} */ part) => /data-action=$/.test(part));
  if (actionAt >= 0 && value.values[actionAt] === action) {
    value.strings.forEach((/** @type {string} */ part, /** @type {number} */ i) => {
      if (/@click=$/.test(part) && typeof value.values[i] === 'function') found.push(value.values[i]);
    });
  }
  for (const bound of value.values) found.push(...collectClickHandlers(bound, action));
  return found;
}

function flatten(value) {
  if (value == null || typeof value === 'symbol' || typeof value === 'function' || typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(flatten).join('');
  if (typeof value === 'object' && Array.isArray(value.strings)) {
    return value.strings.map((/** @type {string} */ part, /** @type {number} */ i) => {
      if (i >= value.values.length) return part;
      const bound = value.values[i];
      if (/[\w-]=$/.test(part)) return `${part}"${typeof bound === 'boolean' ? String(bound) : flatten(bound)}"`;
      return part + flatten(bound);
    }).join('');
  }
  if (typeof value === 'object' && value._$litDirective$ && Array.isArray(value.values)) return value.values.map(flatten).join('');
  // Rows of the "More" menu are data of the shared cr-dropdown-menu, not markup.
  if (typeof value === 'object' && value.action && value.label) return `<row data-action="${value.value}" ?disabled="${value.disabled}">${value.label}</row>`;
  if (typeof value === 'object') return '';
  return String(value);
}

/** @param {string} markup */
const primaries = (markup) => [...markup.matchAll(/data-action="([A-Za-z]+)" \?data-primary="true"/g)].map((m) => m[1]);
/** @param {string} markup */
const actionIds = (markup) => [...markup.matchAll(/data-action="([A-Za-z]+)"/g)].map((m) => m[1]);

const ROOT = 'aaaaaaaa-1111-4000-8000-000000000001';
const REV = '2026-12-01T10:00:00.000Z';

/**
 * One root todo in a given flow state. `children` adds two leaves, both done.
 *
 * @param {'quick' | 'standard' | 'sensitive'} track
 * @param {string} state
 */
function scenario(track, state) {
  /** @type {Record<string, any>} */
  const root = { id: ROOT, title: `${track} ${state}`, status: 'idea', track, updatedAt: REV };
  /** @type {Record<string, any>[]} */
  const rows = [root];
  let workflow = null;
  const draft = { markdown: '# Plan' };
  const approved = { markdown: '# Plan', approvedAt: '2026-12-01T09:00:00.000Z' };
  switch (state) {
    case 'noPlan': break;
    case 'draft': root.plan = draft; break;
    case 'reviewPending': root.plan = draft; root.review = { plan: { state: 'pending' } }; break;
    case 'reviewPassed': root.plan = draft; root.review = { plan: { state: 'passed' } }; break;
    case 'reviewFailedRoundCap':
      root.plan = draft; root.review = { plan: { state: 'failed' } };
      workflow = { roundCap: true, stopReason: 'rounds_exhausted_soft' };
      break;
    case 'approved': root.plan = approved; root.status = 'ready'; break;
    case 'running': root.plan = approved; root.status = 'doing'; break;
    case 'allDone':
      root.plan = approved; root.status = 'doing';
      rows.push({ id: 'bbbbbbbb-1111-4000-8000-000000000002', parentId: ROOT, title: 'A', status: 'done', siblingIndex: 0 });
      rows.push({ id: 'cccccccc-1111-4000-8000-000000000003', parentId: ROOT, title: 'B', status: 'done', siblingIndex: 1 });
      break;
    default: throw new Error(state);
  }
  return { rows, workflow };
}

/** Expected primary action: tracks (rows) × states (columns). */
const TABLE = {
  quick: {
    noPlan: 'buildPlan', draft: 'approveAndRun', reviewPending: 'approveAndRun', reviewPassed: 'approveAndRun',
    reviewFailedRoundCap: 'moreRound', approved: 'run', running: 'continue', allDone: 'open',
  },
  standard: {
    noPlan: 'buildPlan', draft: 'approve', reviewPending: 'approve', reviewPassed: 'approve',
    reviewFailedRoundCap: 'moreRound', approved: 'run', running: 'continue', allDone: 'open',
  },
  sensitive: {
    noPlan: 'buildPlan', draft: 'reviewPlan', reviewPending: 'continue', reviewPassed: 'approveAndRun',
    reviewFailedRoundCap: 'moreRound', approved: 'run', running: 'continue', allDone: 'open',
  },
};

describe('primary action table', () => {
  for (const [track, row] of Object.entries(TABLE)) {
    for (const [state, expected] of Object.entries(row)) {
      it(`${track} × ${state} → ${expected}`, () => {
        const { rows, workflow } = scenario(/** @type {any} */ (track), state);
        const card = buildTodoWidgetCard(rows, ROOT);
        assert.equal(card.found, true);
        if (!card.found) return;
        assert.equal(card.track, track);
        const flow = resolveTodoWidgetFlow(card, { workflow });
        assert.equal(flow.primary, expected);
        assert.ok(!flow.menu.includes(expected), 'the primary action is not repeated in the menu');
        const markup = flatten(renderTodoCard(card, { workflowById: { [ROOT]: workflow } }));
        assert.deepEqual(primaries(markup), [expected], 'exactly one primary button is rendered');
      });
    }
  }

  it('the exported table has one action for every track and state', () => {
    for (const track of ['quick', 'standard', 'sensitive']) {
      const row = TODO_WIDGET_PRIMARY_TABLE[/** @type {'quick'} */ (track)];
      for (const state of ['noPlan', 'draft', 'reviewPending', 'reviewPassed', 'reviewFailed', 'roundCap', 'approved', 'running', 'done', 'deferred']) {
        assert.equal(typeof row[/** @type {'draft'} */ (state)], 'string', `${track}.${state}`);
      }
    }
  });

  it('a todo without a track behaves as standard and a feedback report starts with a refine', () => {
    const card = buildTodoWidgetCard([{ id: ROOT, title: 'x', status: 'idea', plan: { markdown: 'p' }, updatedAt: REV }], ROOT);
    assert.equal(card.found && card.track, 'standard');
    assert.equal(card.found && resolveTodoWidgetFlow(card).primary, 'approve');
    const report = buildTodoWidgetCard([{ id: ROOT, title: 'r', status: 'idea', feedbackOrigin: { kind: 'report', reportId: ROOT } }], ROOT);
    assert.equal(report.found && report.track, 'sensitive');
    assert.equal(report.found && resolveTodoWidgetFlow(report).primary, 'reviewPlan');
  });
});

describe('explicit plan review', () => {
  for (const track of ['quick', 'standard', 'sensitive']) {
    it(`${track}: exposes review beside approval across workspace boundaries`, () => {
      const { rows } = scenario(track, 'draft');
      const card = buildTodoWidgetCard(rows, ROOT, {
        workspaceName: 'Other project', workspaceFolder: '/projects/other',
        workspaceFile: '/projects/other.code-workspace', crossWorkspace: true,
      });
      assert.ok(card.found);
      if (!card.found) return;
      const flow = resolveTodoWidgetFlow(card, { activeWorkspaceFolder: '/projects/current' });
      assert.ok([flow.primary, ...flow.secondary].includes('reviewPlan'));
      assert.ok(!flow.menu.includes('reviewPlan'), 'review stays visible outside More');
      assert.ok(!flow.menu.includes('startHere'), 'execution in this chat stays scoped');
      const markup = flatten(renderTodoCard(card, { activeWorkspaceFolder: '/projects/current' }));
      assert.ok(markup.indexOf('data-action="reviewPlan"') < markup.indexOf('data-more-menu'));
    });
  }

  it('does not offer another review while one is pending, or for closed work', () => {
    for (const state of ['reviewPending', 'allDone']) {
      const card = buildTodoWidgetCard(scenario('standard', state).rows, ROOT);
      if (!card.found) throw new Error('card');
      const flow = resolveTodoWidgetFlow(card);
      assert.ok(![flow.primary, ...flow.secondary, ...flow.menu].includes('reviewPlan'));
    }
  });
});

describe('stage bar', () => {
  it('shows plan review only on the sensitive track and execution as x/y', () => {
    const stagesOf = (/** @type {string} */ track, /** @type {string} */ state) => {
      const { rows, workflow } = scenario(/** @type {any} */ (track), state);
      const card = buildTodoWidgetCard(rows, ROOT);
      return card.found ? resolveTodoWidgetFlow(card, { workflow }).stages : [];
    };
    assert.deepEqual(stagesOf('quick', 'draft').map((stage) => stage.id), ['todo', 'plan', 'approval', 'execution', 'integration']);
    const sensitive = stagesOf('sensitive', 'draft');
    assert.deepEqual(sensitive.map((stage) => stage.id), ['todo', 'plan', 'planReview', 'approval', 'execution', 'integration']);
    assert.equal(sensitive.find((stage) => stage.id === 'planReview')?.status, 'current');
    assert.equal(stagesOf('standard', 'draft').find((stage) => stage.id === 'approval')?.status, 'current');
    const done = stagesOf('standard', 'allDone');
    assert.deepEqual(done.find((stage) => stage.id === 'execution'), { id: 'execution', status: 'done', progress: { done: 2, total: 2 } });
    assert.equal(done.find((stage) => stage.id === 'integration')?.status, 'current');
    const { rows } = scenario('standard', 'allDone');
    const markup = flatten(renderTodoCard(buildTodoWidgetCard(rows, ROOT)));
    assert.match(markup, /data-stage-bar/);
    assert.ok(markup.includes(en.chatWidgets.todo.stage.executionProgress.replace('{done}', '2').replace('{total}', '2')));
  });
});

describe('stage bar for work started without a plan', () => {
  it('marks plan and approval as skipped, not done, and keeps them done once approved', () => {
    const rows = [{ id: ROOT, title: 'started', status: 'doing', track: 'standard', updatedAt: REV }];
    const card = buildTodoWidgetCard(rows, ROOT);
    if (!card.found) throw new Error('card');
    const status = (/** @type {string} */ id) => resolveTodoWidgetFlow(card).stages.find((stage) => stage.id === id)?.status;
    assert.equal(status('plan'), 'skipped');
    assert.equal(status('approval'), 'skipped');
    const markup = flatten(renderTodoCard(card));
    assert.match(markup, /data-stage-status="skipped"/);
    assert.match(markup, /data-gates-skipped/);
    assert.ok(markup.includes(en.chatWidgets.todo.trackGatesSkipped));
    const sensitive = buildTodoWidgetCard([{ ...rows[0], track: 'sensitive' }], ROOT);
    if (!sensitive.found) throw new Error('card');
    assert.equal(resolveTodoWidgetFlow(sensitive).stages.find((stage) => stage.id === 'planReview')?.status, 'skipped');
    const { rows: approvedRows } = scenario('standard', 'running');
    const approved = buildTodoWidgetCard(approvedRows, ROOT);
    if (!approved.found) throw new Error('card');
    const stages = resolveTodoWidgetFlow(approved).stages;
    assert.equal(stages.find((stage) => stage.id === 'plan')?.status, 'done');
    assert.equal(stages.find((stage) => stage.id === 'approval')?.status, 'done');
  });
});

describe('start without an approved plan', () => {
  it('asks only for run/startHere on an approve track whose plan is not approved and not yet started', () => {
    const card = (/** @type {Record<string, any>} */ extra) => {
      const built = buildTodoWidgetCard([{ id: ROOT, title: 'x', status: 'ready', track: 'standard', updatedAt: REV, ...extra }], ROOT);
      if (!built.found) throw new Error('card');
      return built;
    };
    assert.equal(needsUnapprovedStartConfirm(card({}), 'startHere'), true);
    assert.equal(needsUnapprovedStartConfirm(card({ plan: { markdown: '# Plan' } }), 'run'), true);
    assert.equal(needsUnapprovedStartConfirm(card({}), 'buildPlan'), false);
    assert.equal(needsUnapprovedStartConfirm(card({ plan: { markdown: '# Plan', approvedAt: REV } }), 'run'), false);
    assert.equal(needsUnapprovedStartConfirm(card({ status: 'doing' }), 'startHere'), false);
    assert.equal(needsUnapprovedStartConfirm(card({ planning: 'none' }), 'startHere'), false);
  });
});

describe('track switch', () => {
  const rows = [
    { id: ROOT, title: 'root', status: 'idea', track: 'standard', updatedAt: REV },
    { id: 'child-inherit', parentId: ROOT, title: 'inherits', status: 'idea' },
    { id: 'child-own', parentId: ROOT, title: 'raises', status: 'idea', track: 'sensitive' },
  ];

  it('is shown on a root with every option enabled', () => {
    const card = buildTodoWidgetCard(rows, ROOT);
    assert.ok(card.found);
    if (!card.found) return;
    assert.deepEqual(resolveTodoTrackSwitch(card), {
      value: 'standard',
      options: [
        { id: 'list', disabled: false, reason: '' },
        { id: 'list_review', disabled: false, reason: '' },
        { id: 'plan_only', disabled: false, reason: '' },
        { id: 'quick', disabled: false, reason: '' },
        { id: 'standard', disabled: false, reason: '' },
        { id: 'sensitive', disabled: false, reason: '' },
      ],
    });
    assert.match(flatten(renderTodoCard(card)), /data-track-switch/);
  });

  it('is not shown on a child that inherits; a child with its own track cannot go below the parent', () => {
    const inherit = buildTodoWidgetCard(rows, 'child-inherit');
    assert.equal(inherit.found && resolveTodoTrackSwitch(inherit), null);
    assert.doesNotMatch(flatten(renderTodoCard(inherit)), /data-track-switch/);
    const own = buildTodoWidgetCard(rows, 'child-own');
    assert.ok(own.found);
    if (!own.found) return;
    const model = resolveTodoTrackSwitch(own);
    assert.equal(model?.value, 'sensitive');
    assert.deepEqual(model?.options.map((option) => [option.id, option.disabled, option.reason]), [
      ['list', true, 'parent'],
      ['list_review', true, 'parent'],
      ['plan_only', true, 'parent'],
      ['quick', false, ''],
      ['standard', false, ''],
      ['sensitive', false, ''],
    ]);
    // The labels are data of the shared select, not markup.
    /** @type {string[]} */
    const labels = [];
    const collect = (/** @type {any} */ value) => {
      if (Array.isArray(value)) value.forEach(collect);
      else if (Array.isArray(value?.values)) value.values.forEach(collect);
      else if (typeof value?.label === 'string') labels.push(value.label);
    };
    collect(renderTodoCard(own));
    assert.ok(labels.some((label) => label.includes(en.chatWidgets.todo.trackLocked.parent)));
  });

  it('a track change refreshes the primary action', () => {
    const draft = [{ id: ROOT, title: 'root', status: 'idea', track: 'standard', plan: { markdown: 'p' }, updatedAt: REV }];
    const before = buildTodoWidgetCard(draft, ROOT);
    const after = buildTodoWidgetCard([{ ...draft[0], track: 'quick' }], ROOT);
    assert.equal(before.found && resolveTodoWidgetFlow(before).primary, 'approve');
    assert.equal(after.found && resolveTodoWidgetFlow(after).primary, 'approveAndRun');
  });
});

describe('round cap', () => {
  it('offers one more round only with a round-cap stop; approve anyway also after a failed review', () => {
    for (const stopReason of ['rounds_exhausted_soft', 'same_findings']) {
      const { rows } = scenario('sensitive', 'reviewFailedRoundCap');
      const card = buildTodoWidgetCard(rows, ROOT);
      if (!card.found) throw new Error('card');
      const flow = resolveTodoWidgetFlow(card, { workflow: { roundCap: true, stopReason } });
      assert.equal(flow.primary, 'moreRound');
      assert.deepEqual(flow.secondary, ['approveAnyway']);
      const markup = flatten(renderTodoCard(card, { workflowById: { [ROOT]: { roundCap: true, stopReason } } }));
      assert.match(markup, /data-round-cap/);
      assert.ok(markup.includes(en.chatWidgets.todo.moreRound) && markup.includes(en.chatWidgets.todo.approveAnyway));
    }
    const { rows } = scenario('sensitive', 'reviewFailedRoundCap');
    const card = buildTodoWidgetCard(rows, ROOT);
    if (!card.found) throw new Error('card');
    for (const workflow of [null, { roundCap: false, stopReason: '' }]) {
      const flow = resolveTodoWidgetFlow(card, { workflow });
      assert.equal(flow.primary, 'reviewPlan');
      // A failed review can be overruled next to "review again", but no extra round is offered.
      assert.deepEqual(flow.secondary, ['approveAnyway']);
      const all = [flow.primary, ...flow.secondary, ...flow.menu];
      assert.ok(!all.includes('moreRound'));
      assert.ok(!flow.menu.includes('approve'));
    }
  });
});

describe('start lock', () => {
  const START = ['buildPlan', 'buildPlanHere', 'reviewPlan', 'moreRound', 'run', 'startHere', 'approveAndRun'];
  const CHAT = 'dddddddd-1111-4000-8000-000000000004';

  it('a started plan review cannot be started again while the todo is where it was', () => {
    const { rows } = scenario('sensitive', 'draft');
    const card = buildTodoWidgetCard(rows, ROOT);
    if (!card.found) throw new Error('card');
    const started = { chatId: CHAT, ...todoWidgetStartSnapshot(card) };
    const flow = resolveTodoWidgetFlow(card, { started });
    assert.equal(flow.startLocked, true);
    assert.equal(flow.primary, 'openChat');
    const all = [flow.primary, ...flow.secondary, ...flow.menu];
    for (const action of START) assert.ok(!all.includes(action), action);
    // Approving stays possible while the review runs.
    assert.ok(flow.menu.includes('approve'));

    const markup = flatten(renderTodoCard(card, {
      feedbackById: { [ROOT]: { kind: 'started', action: 'reviewPlan', chatId: CHAT, chatTitle: '[Todo plan] X', started } },
    }));
    assert.deepEqual(primaries(markup), ['openChat']);
    assert.match(markup, /class="feedback-box"[^>]*data-locked="true"/);
    assert.ok(markup.includes(en.chatWidgets.todo.feedback.startedAction.reviewPlan));
    assert.ok(markup.includes('[Todo plan] X'));
  });

  it('a pending review keeps the lock; a verdict or a status change releases it', () => {
    const draft = scenario('sensitive', 'draft');
    const draftCard = buildTodoWidgetCard(draft.rows, ROOT);
    if (!draftCard.found) throw new Error('card');
    const started = { chatId: CHAT, ...todoWidgetStartSnapshot(draftCard) };
    for (const [state, locked] of [['reviewPending', true], ['reviewPassed', false], ['approved', false]]) {
      const { rows } = scenario('sensitive', state);
      const card = buildTodoWidgetCard(rows, ROOT);
      if (!card.found) throw new Error('card');
      assert.equal(resolveTodoWidgetFlow(card, { started }).startLocked, locked, state);
    }
    const failed = buildTodoWidgetCard(scenario('sensitive', 'reviewFailedRoundCap').rows, ROOT);
    if (!failed.found) throw new Error('card');
    const flow = resolveTodoWidgetFlow(failed, { started });
    assert.equal(flow.startLocked, false);
    assert.equal(flow.primary, 'reviewPlan');
  });

  it('without a start the card offers the start as before', () => {
    const card = buildTodoWidgetCard(scenario('sensitive', 'draft').rows, ROOT);
    if (!card.found) throw new Error('card');
    const flow = resolveTodoWidgetFlow(card);
    assert.equal(flow.startLocked, false);
    assert.equal(flow.primary, 'reviewPlan');
  });

  it('uses a server activeStart after reload without local feedback', () => {
    const row = { ...scenario('sensitive', 'draft').rows[0], activeStart: { mode: 'refine', chatId: CHAT, startedAt: new Date().toISOString() } };
    const card = buildTodoWidgetCard([row], ROOT);
    if (!card.found) throw new Error('card');
    const flow = resolveTodoWidgetFlow(card);
    assert.equal(flow.startLocked, true);
    assert.equal(flow.primary, 'openChat');
    assert.ok(![flow.primary, ...flow.secondary, ...flow.menu].some((action) => START.includes(action)));
    const markup = flatten(renderTodoCard(card));
    assert.ok(markup.includes(en.chatWidgets.todo.feedback.activeMode.refine));
  });

  it('keeps new English and Polish start strings in parity', () => {
    assert.equal(en.todo.startAlreadyActiveMessage.length > 0, true);
    assert.equal(pl.todo.startAlreadyActiveMessage.length > 0, true);
    assert.equal(en.chatWidgets.todo.feedback.activeMode.refine.length > 0, true);
    assert.equal(pl.chatWidgets.todo.feedback.activeMode.refine.length > 0, true);
  });
});

describe('approve and run', () => {
  const rows = [{ id: ROOT, title: 'quick', status: 'idea', track: 'quick', plan: { markdown: 'p' }, updatedAt: REV }];
  const card = /** @type {import('../app_front/features/chat/widgets/todo/todoWidgetModel.js').TodoWidgetCard} */ (buildTodoWidgetCard(rows, ROOT));
  const openPlan = { markdown: 'p', updatedAt: REV, listUpdatedAt: REV };

  it('is enabled only with the open, current plan text', () => {
    assert.deepEqual(resolveApproveAndRunRequest(card, undefined), { allowed: false, reason: 'closed' });
    assert.deepEqual(resolveApproveAndRunRequest(card, { loading: true, listUpdatedAt: REV }), { allowed: false, reason: 'loading' });
    assert.deepEqual(resolveApproveAndRunRequest(card, { ...openPlan, listUpdatedAt: '2026-11-01T00:00:00.000Z' }), { allowed: false, reason: 'changed' });
    assert.deepEqual(resolveApproveAndRunRequest(card, openPlan), { allowed: true, expectedUpdatedAt: REV });
    const closed = flatten(renderTodoCard(card));
    assert.match(closed, /data-action="approveAndRun" \?data-primary="true" variant="primary" \?disabled="false"/);
    assert.match(closed, /data-approve-hint/);
    const open = flatten(renderTodoCard(card, { planById: { [ROOT]: openPlan } }));
    assert.match(open, /data-action="approveAndRun" \?data-primary="true" variant="primary" \?disabled="false"/);
    assert.doesNotMatch(open, /data-approve-hint/);
  });

  it('with the plan closed, a click opens the plan instead of approving', () => {
    /** @type {string[]} */
    const calls = [];
    const result = renderTodoCard(card, { onAction: (/** @type {string} */ action) => calls.push(action) });
    const clicks = collectClickHandlers(result, 'approveAndRun');
    assert.ok(clicks.length > 0);
    clicks[0]();
    assert.deepEqual(calls, ['plan']);
  });

  it('a stale plan text or a refused CAS starts nothing; success starts the orchestrator once', async () => {
    /** @type {any[]} */
    const patches = [];
    let starts = 0;
    const start = () => { starts += 1; };
    // Closed or stale plan text: no request at all.
    for (const entry of [undefined, { ...openPlan, listUpdatedAt: '2026-11-01T00:00:00.000Z' }]) {
      const result = await approveAndRunTodo({ card, entry, patch: async (...args) => { patches.push(args); return { ok: true }; }, start });
      assert.equal(result.ok, false);
    }
    assert.equal(patches.length, 0);
    // The server refuses the CAS (the plan changed after it was read).
    const refused = await approveAndRunTodo({
      card, entry: openPlan, start,
      patch: async (...args) => { patches.push(args); return { ok: false, code: 'CONFLICT', error: 'changed' }; },
    });
    assert.deepEqual([refused.ok, starts], [false, 0]);
    assert.equal(patches[0][0], ROOT);
    assert.equal(typeof patches[0][1].plan.approvedAt, 'string');
    assert.equal(patches[0][1].expectedUpdatedAt, REV, 'the CAS revision is the one of the displayed text');
    const ok = await approveAndRunTodo({ card, entry: openPlan, start, patch: async () => ({ ok: true, item: { id: ROOT } }) });
    assert.deepEqual([ok.ok, starts], [true, 1]);
  });

  it('approve anyway is a plain CAS approval', async () => {
    /** @type {any[]} */
    const patches = [];
    const result = await approveTodoPlan({ card, entry: undefined, now: () => 'T', patch: async (...args) => { patches.push(args); return { ok: true }; } });
    assert.equal(result.ok, true);
    assert.deepEqual(patches, [[ROOT, { plan: { approvedAt: 'T' }, expectedUpdatedAt: REV }]]);
  });
});

describe('tree', () => {
  it('subtasks carry no action buttons, only an Open link', () => {
    const rows = [{ id: ROOT, title: 'root', status: 'doing', plan: { markdown: 'p', approvedAt: REV }, updatedAt: REV }];
    for (let i = 0; i < 6; i += 1) rows.push({ id: `child-${i}`, parentId: ROOT, title: `Child ${i}`, status: i < 2 ? 'done' : 'ready', siblingIndex: i, plan: { markdown: 'leaf' }, updatedAt: REV });
    const markup = flatten(renderTodoTree(buildTodoWidgetTree(rows, ROOT)));
    const children = markup.split('class="tree-children"')[1] || '';
    assert.equal((children.match(/data-open-link/g) || []).length, 6);
    assert.deepEqual(actionIds(children), [], 'no buttons on subtasks');
    assert.doesNotMatch(children, /cr-bar-button/);
    const root = markup.split('class="tree-children"')[0];
    assert.equal((root.match(/data-actions-row/g) || []).length, 1, 'one row of buttons on the root');
    assert.deepEqual(primaries(root), ['continue']);
  });
});

describe('todoWidgetAction note', () => {
  it('is a valid server-authored meta record', () => {
    const rec = buildTodoWidgetActionHistoryRecord({ todoId: ROOT, action: 'run', targetChatId: 'chat-2' });
    assert.deepEqual(rec, { kind: 'meta', variant: 'todoWidgetAction', payload: JSON.stringify({ todoId: ROOT, action: 'run', targetChatId: 'chat-2' }) });
    assert.equal(isValidSdkHistoryRecord(rec), true);
    assert.equal(isServerAuthoredHistoryMeta(rec), true);
    assert.deepEqual(parseTodoWidgetActionHistoryPayload(rec.payload), { todoId: ROOT, action: 'run', targetChatId: 'chat-2' });
    assert.equal(parseTodoWidgetActionHistoryPayload('{"todoId":"x","action":"delete"}'), null);
    assert.throws(() => buildTodoWidgetActionHistoryRecord({ todoId: ROOT, action: 'track' }), /Invalid todo widget action/);
    // The agent of the chat reads the note in chat_history.
    const line = formatHistoryEvent({ seq: 4, rec });
    assert.match(line?.line || '', /todo_widget_action {2}run {2}aaaaaaaa-1111/);
  });

  it('an uncertain commit is re-driven with the same retry token (no duplicate)', async () => {
    /** @type {any[]} */
    const calls = [];
    const append = async (/** @type {any[]} */ ...args) => {
      // The options object is reused across retries; record what each call saw.
      calls.push([args[0], args[1], args[2], { ...args[3] }]);
      if (calls.length === 1) throw Object.assign(new Error('unknown'), { code: 'history_commit_unknown', details: { retryToken: 'tok-1', resumable: true } });
      return { ok: true, appended: [], identity: {} };
    };
    const result = await appendTodoWidgetActionHistoryRecord('chat-1', { todoId: ROOT, action: 'approve' }, { append, broadcast: () => {}, warn: () => {} });
    assert.deepEqual(result, { ok: true, attempts: 2 });
    assert.deepEqual(calls[0][3], {});
    assert.deepEqual(calls[1][3], { retryToken: 'tok-1' });
    assert.deepEqual(calls[1][2], calls[0][2]);
  });

  it('the route writes one note per idempotency key, also on a retried POST', async () => {
    /** @type {Map<string, Function>} */
    const handlers = new Map();
    const app = { get: (/** @type {string} */ p, /** @type {Function} */ fn) => handlers.set(`GET ${p}`, fn), post: (/** @type {string} */ p, /** @type {Function} */ fn) => handlers.set(`POST ${p}`, fn) };
    /** @type {any[]} */
    const appended = [];
    registerChatWidgetRoutes(app, {
      store: { list: () => [], get: () => null },
      getSessionId: () => 'session',
      appendTodoAction: async (/** @type {string} */ chatId, /** @type {any} */ payload) => { appended.push([chatId, payload]); return { ok: true, attempts: 1 }; },
      chatExists: (/** @type {string} */ id) => id === 'chat-1',
    });
    const post = (/** @type {Record<string, any>} */ req) => new Promise((resolve) => {
      const res = { statusCode: 200, status(/** @type {number} */ code) { this.statusCode = code; return this; }, json(/** @type {any} */ body) { resolve({ status: this.statusCode, body }); } };
      handlers.get('POST /api/chat-widgets/todo-action')?.({ params: {}, query: {}, ...req }, res);
    });
    const body = { chatId: 'chat-1', todoId: ROOT, action: 'approve', idempotencyKey: todoWidgetActionKey({ chatId: 'chat-1', todoId: ROOT, action: 'approve', revision: REV }) };
    const [first, second] = await Promise.all([post({ body }), post({ body })]);
    assert.deepEqual([first.status, second.status], [200, 200]);
    assert.equal(appended.length, 1, 'one note for the same key');
    assert.deepEqual(appended[0], ['chat-1', { todoId: ROOT, action: 'approve' }]);
    assert.equal((await post({ body: { ...body, idempotencyKey: 'other' } })).status, 200);
    assert.equal(appended.length, 2);
    assert.equal((await post({ body, mcpIntegration: { chatId: 'agent' } })).status, 403);
    assert.equal((await post({ body: { ...body, action: 'delete' } })).status, 400);
    assert.equal((await post({ body: { ...body, chatId: 'missing-chat' } })).status, 404);
    assert.equal(appended.length, 2);
  });

  it('the client retries a failed POST once with the same key', async () => {
    /** @type {any[]} */
    const bodies = [];
    const ok = await recordTodoWidgetAction({ chatId: 'chat-1', todoId: ROOT, action: 'run', targetChatId: 'chat-9' }, {
      post: async (body) => { bodies.push(body); if (bodies.length === 1) throw new Error('network'); return { ok: true }; },
    });
    assert.equal(ok, true);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[0].idempotencyKey, bodies[1].idempotencyKey);
    assert.equal(bodies[0].targetChatId, 'chat-9');
  });

  it('renders as a one-line note in the chat', async () => {
    const { resolveTodoWidgetActionText } = await import('../app_front/features/chat/history/services/historyApply.js');
    const rec = buildTodoWidgetActionHistoryRecord({ todoId: ROOT, action: 'run', targetChatId: 'cccccccc-9999' });
    const text = resolveTodoWidgetActionText(rec.payload);
    assert.ok(text.startsWith(en.chatWidgets.todo.record.run.replace('{todo}', 'aaaaaaaa')));
    assert.ok(text.includes('cccccccc'));
    assert.equal(resolveTodoWidgetActionText('{"todoId":"x","action":"nope"}'), '');
  });
});

describe('todoWidgetAction note in SQLite history', () => {
  it('persists once and broadcasts one frame', async () => {
    const fs = await import('node:fs');
    const { bootParts, chatIdOf, makeRoot } = await import('./fixtures/storage-history-adapter-harness.js');
    const root = makeRoot('cretli-todo-widget-action-');
    const parts = await bootParts({ root });
    try {
      const chat = chatIdOf(21);
      /** @type {any[]} */
      const frames = [];
      const append = (/** @type {any[]} */ ...args) => /** @type {any} */ (parts.adapter.appendChatHistoryEvents)(...args);
      const result = await appendTodoWidgetActionHistoryRecord(chat, { todoId: ROOT, action: 'approve' }, { append, broadcast: (...args) => frames.push(args), warn: () => {} });
      assert.equal(result.ok, true);
      assert.equal(frames.length, 1);
      const doc = await parts.adapter.loadChatHistory(chat);
      const stored = doc.events.filter((/** @type {any} */ row) => row.rec.variant === 'todoWidgetAction');
      assert.equal(stored.length, 1);
      assert.deepEqual(parseTodoWidgetActionHistoryPayload(stored[0].rec.payload), { todoId: ROOT, action: 'approve' });
    } finally {
      await parts.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('cr-todo-widget track change', () => {
  it('sends PATCH track and the card re-renders with the new primary action', async () => {
    const priorWindow = globalThis.window;
    const priorFetch = globalThis.fetch;
    const target = new EventTarget();
    globalThis.window = /** @type {any} */ (Object.assign(target, { location: { href: 'http://localhost/', origin: 'http://localhost' } }));
    const row = { id: ROOT, title: 'root', status: 'idea', track: 'standard', plan: { markdown: 'p' }, updatedAt: REV };
    /** @type {Array<{ url: string, method: string, body: any }>} */
    const requests = [];
    globalThis.fetch = /** @type {any} */ (async (/** @type {string} */ url, /** @type {RequestInit} */ init = {}) => {
      const method = String(init.method || 'GET').toUpperCase();
      const body = init.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url: String(url), method, body });
      /** @type {any} */
      let payload = { ok: true };
      if (String(url).startsWith('/api/chat-widgets/todo-resolve')) payload = { ok: true, entries: [{ state: 'found', ref: ROOT, id: ROOT, items: [row] }] };
      else if (method === 'GET' && String(url).startsWith(`/api/todos/${ROOT}`)) payload = { ok: true, item: row };
      else if (method === 'PATCH') payload = { ok: true, item: { ...row, ...(body.preset ? { track: body.preset } : {}), updatedAt: '2026-12-02T00:00:00.000Z' } };
      else if (String(url).includes('/workflow-state')) payload = { ok: true, workflow: null };
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    try {
      const { CrTodoWidget } = await import('../app_front/features/chat/widgets/todo/cr-todo-widget.js');
      const el = new CrTodoWidget();
      el.todoIds = [ROOT];
      el.chatId = 'chat-1';
      // No DOM in node: keep the component's lifecycle and state, render the template by hand below.
      /** @type {any} */ (el).createRenderRoot = () => ({});
      /** @type {any} */ (el).update = () => {};
      el.connectedCallback();
      await el.load();
      assert.deepEqual(primaries(flatten(el.render())), ['approve']);
      await el._onTrack(ROOT, 'quick');
      const patch = requests.find((request) => request.method === 'PATCH');
      assert.ok(patch, 'a PATCH was sent');
      assert.match(patch.url, new RegExp(`^/api/todos/${ROOT}\\?`));
      assert.equal(patch.body.preset, 'quick');
      assert.equal(patch.body.expectedUpdatedAt, REV);
      assert.deepEqual(primaries(flatten(el.render())), ['approveAndRun'], 'the primary action follows the new track');
      assert.deepEqual(el._feedbackById[ROOT], { kind: 'track', track: 'quick' });
      await new Promise((resolve) => setImmediate(resolve));
      const note = requests.find((request) => request.url === '/api/chat-widgets/todo-action');
      assert.deepEqual(note?.body && { chatId: note.body.chatId, todoId: note.body.todoId, action: note.body.action, track: note.body.track }, { chatId: 'chat-1', todoId: ROOT, action: 'track', track: 'quick' });
      el.disconnectedCallback();
    } finally {
      globalThis.window = priorWindow;
      globalThis.fetch = priorFetch;
    }
  });
});

describe('todo scope request and expired approval', () => {
  const card = (item) => buildTodoWidgetCard([item], item.id);
  it('only a pending leaf proposal supplies scope actions and file names', () => {
    const item = { id: ROOT, status: 'idea', scopeRequest: { files: ['lib/a.js', 'lib/b.js'], reason: 'Extra files' } };
    const model = card(item);
    assert.deepEqual(model.scopeActions, ['acceptScope', 'rejectScope']);
    const rendered = flatten(renderTodoCard(model));
    assert.match(rendered, /lib\/a.js/);
    assert.match(rendered, /data-action="acceptScope"/);
    assert.match(rendered, /data-action="rejectScope"/);
    assert.deepEqual(card({ ...item, scopeRequest: null }).scopeActions, []);
    const parent = buildTodoWidgetCard([item, { id: 'child', parentId: ROOT }], ROOT);
    assert.deepEqual(parent.scopeActions, []);
  });

  it('approval history explains why the current draft needs approval again', () => {
    const item = { id: ROOT, status: 'ready', plan: { markdown: 'v2', markdownUpdatedAt: '2026-12-03T10:00:00Z' },
      changelog: [{ kind: 'note', text: '[plan-approved]', at: '2026-12-02T10:00:00Z' }] };
    const expired = card(item);
    assert.equal(expired.approvalExpired, true);
    assert.equal(expired.planKey, 'chatWidgets.todo.planApprovalExpired');
    assert.ok(en.chatWidgets.todo.planApprovalExpired);
    assert.ok(pl.chatWidgets.todo.planApprovalExpired);
    assert.equal(card({ ...item, changelog: [] }).approvalExpired, false);
    assert.equal(card({ ...item, plan: { ...item.plan, approvedAt: REV } }).approvalExpired, false);
  });

  for (const action of ['acceptScope', 'rejectScope']) it(`${action} click uses the Todo panel route with CAS and explicit workspace`, async () => {
    const priorWindow = globalThis.window;
    const priorFetch = globalThis.fetch;
    globalThis.window = Object.assign(new EventTarget(), { location: { href: 'http://localhost/', origin: 'http://localhost' } });
    const row = { id: ROOT, title: 'Scope', status: 'idea', updatedAt: REV, scopeRequest: { files: ['lib/a.js'] } };
    const requests = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = String(init.method || 'GET');
      const body = init.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url: String(url), method, body });
      let payload = { ok: true };
      if (String(url).startsWith('/api/chat-widgets/todo-resolve')) payload = { entries: [{ state: 'found', ref: ROOT, id: ROOT, workspaceFolder: '/tmp/scope-widget', items: [{ ...row, scopeRequest: undefined }] }] };
      else if (method === 'GET' && String(url).startsWith(`/api/todos/${ROOT}`)) payload = { item: row };
      return new Response(JSON.stringify(payload), { status: 200 });
    };
    try {
      const { CrTodoWidget } = await import('../app_front/features/chat/widgets/todo/cr-todo-widget.js');
      const el = new CrTodoWidget();
      el.todoIds = [ROOT];
      el.createRenderRoot = () => ({});
      el.update = () => {};
      await el.load();
      // Invoke the actual Lit click listener; the component owns the REST write.
      const findClick = (value) => {
        if (Array.isArray(value)) return value.flatMap(findClick);
        if (!value || !Array.isArray(value.strings)) return [];
        if (value.values.includes(action)) {
          const index = value.strings.findIndex((part) => part.endsWith('@click='));
          if (index >= 0) return [value.values[index]];
        }
        return value.values.flatMap(findClick);
      };
      const [click] = findClick(renderTodoCard(buildTodoWidgetCard(el._entries[0].items, ROOT), { onAction: (a, id) => el._onAction(a, id) }));
      assert.equal(typeof click, 'function');
      await click();
      // The view does not await event callbacks; wait for the in-flight write and refresh.
      await new Promise((resolve) => setImmediate(resolve));
      const request = requests.find((entry) => entry.method === 'POST');
      assert.ok(request);
      assert.match(request.url, new RegExp(`/scope-request/${action === 'acceptScope' ? 'accept' : 'reject'}\\?`));
      assert.match(request.url, /workspaceFolder=%2Ftmp%2Fscope-widget/);
      assert.equal(request.body.expectedUpdatedAt, REV);
      if (action === 'acceptScope') assert.deepEqual(request.body.files, ['lib/a.js']);
      assert.equal(el._busyId, '');
    } finally {
      globalThis.window = priorWindow;
      globalThis.fetch = priorFetch;
    }
  });
});

describe('todo widget integration step', () => {
  const secondaryOf = (/** @type {Record<string, any>} */ row) => {
    const card = buildTodoWidgetCard([{ id: 'todo-integration-1', title: 'T', status: 'done', ...row }], 'todo-integration-1');
    return card.found ? resolveTodoWidgetFlow(card).secondary : [];
  };
  const unconfirmed = { state: 'unconfirmed' };

  it('offers smart merge for a finished todo with a live worktree', () => {
    const worktree = { live: true, ownerTodoId: 'todo-integration-1', integrationState: '' };
    assert.deepEqual(secondaryOf({ worktree, integrationSummary: unconfirmed }), ['smartMerge']);
    assert.deepEqual(secondaryOf({ worktree, integration: { state: 'ready', reason: 'smart_merge_running' } }), []);
  });

  it('offers result verification without a worktree, and nothing once integrated', () => {
    assert.deepEqual(secondaryOf({ integrationSummary: unconfirmed }), ['verifyIntegration']);
    assert.deepEqual(secondaryOf({ integrationSummary: { state: 'integrated' } }), []);
    assert.deepEqual(secondaryOf({ integrationSummary: { state: 'unconfirmed', detail: 'no_code_changes' } }), []);
    assert.deepEqual(secondaryOf({}), [], 'a resolver row without the detail read offers nothing');
  });
});
