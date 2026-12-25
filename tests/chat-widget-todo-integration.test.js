import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { buildTodoWidgetCard, buildTodoWidgetStages, resolveTodoFlowState } from '../app_front/features/chat/widgets/todo/todoWidgetModel.js';
import { renderTodoCard } from '../app_front/features/chat/widgets/todo/todoWidgetView.js';
import {
  CONFIRM_COMMIT_PREFIX,
  needsIntegrationDecision,
  resolveIntegrationConfirm,
  sendIntegrationConfirm,
} from '../app_front/features/chat/widgets/todo/todoWidgetIntegration.js';
import { CONFIRM_COMMIT_PREFIX as SERVER_PREFIX } from '../lib/decisions/decision-context.js';

const ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const SHA = 'd4ebd089e7fba1ccf2fcad9e4be56b129a2a5971';

/** @param {string[]} ids @param {string} recommended */
function card(ids, recommended) {
  return {
    id: 'card-1', kind: 'integration', status: 'pending', revision: 3, workspaceFolder: '/srv/my-app',
    subject: { todoId: ID }, recommended, options: ids.map((id) => ({ id, effect: `effect of ${id}` })),
  };
}

assert.equal(CONFIRM_COMMIT_PREFIX, SERVER_PREFIX, 'the mirrored prefix matches the server');

// A commit option is offered, also when nothing is recommended (uncommitted task files).
{
  const confirm = resolveIntegrationConfirm([card(['smart_merge', `${CONFIRM_COMMIT_PREFIX}${SHA}`, 'reject'], '')], ID);
  assert.equal(confirm?.commit, 'd4ebd089e');
  assert.equal(confirm?.optionId, `${CONFIRM_COMMIT_PREFIX}${SHA}`);
}
// Plain confirm only while the server recommends it.
assert.equal(resolveIntegrationConfirm([card(['confirm', 'reject'], 'confirm')], ID)?.optionId, 'confirm');
assert.equal(resolveIntegrationConfirm([card(['smart_merge', 'confirm'], 'smart_merge')], ID), null);
assert.equal(resolveIntegrationConfirm([card(['confirm'], 'reject')], ID), null);
assert.equal(resolveIntegrationConfirm([{ ...card(['confirm'], 'confirm'), status: 'stale' }], ID), null);
assert.equal(resolveIntegrationConfirm([card(['confirm'], 'confirm')], 'other'), null);

assert.equal(needsIntegrationDecision({ found: true, integrationState: 'awaiting' }), true);
assert.equal(needsIntegrationDecision({ found: true, integrationState: 'integrated' }), false);

// The answer is the Decisions panel request, with the card revision and no claimed details view.
{
  const confirm = resolveIntegrationConfirm([card(['confirm'], 'confirm')], ID);
  const calls = [];
  const result = await sendIntegrationConfirm(/** @type {any} */ (confirm), async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init.body)) });
    return /** @type {any} */ ({ ok: true, status: 200, json: async () => ({ ok: true }) });
  });
  assert.equal(result.ok, true);
  assert.equal(calls[0].url, '/api/decisions/card-1');
  assert.deepEqual(calls[0].body, {
    optionId: 'confirm', expectedRevision: 3, reason: '', workspaceFolder: '/srv/my-app', gesture: false, detailsOpened: false,
  });
}

// Rendering: the confirm button takes the primary slot and replaces the second merge/verify.
{
  const item = { id: ID, title: 'Done work', status: 'done', integrationSummary: { state: 'awaiting' }, worktree: { path: '/w' } };
  const model = /** @type {any} */ (buildTodoWidgetCard([item], ID));
  const confirm = resolveIntegrationConfirm([card([`${CONFIRM_COMMIT_PREFIX}${SHA}`], '')], ID);
  const markup = flatten(renderTodoCard(model, { integrationById: { [ID]: /** @type {any} */ (confirm) } }));
  assert.match(markup, /data-action="confirmIntegration" \?data-primary="true"/);
  assert.doesNotMatch(markup, /data-action="(smartMerge|verifyIntegration)"/);
  assert.match(markup, /data-action="open"/);
  assert.ok(markup.includes(`effect of ${CONFIRM_COMMIT_PREFIX}${SHA}`));
  assert.doesNotMatch(flatten(renderTodoCard(model, {})), /data-action="confirmIntegration"/);
}

// A confirmed no-code result (`state: unconfirmed`, `detail: no_code_changes`) is finished integration:
// the stage bar shows it done and the card offers no merge/verify action.
{
  const item = {
    id: ID, title: 'Analysis', status: 'done', plan: { markdown: 'p', approvedAt: '2026-01-01T00:00:00Z' },
    integrationSummary: { state: 'unconfirmed', detail: 'no_code_changes' },
  };
  const model = /** @type {any} */ (buildTodoWidgetCard([item], ID));
  assert.equal(model.integrationState, 'no_code_changes');
  assert.equal(model.integrationAction, '');
  const stages = buildTodoWidgetStages(model, resolveTodoFlowState(model));
  assert.equal(stages.find((stage) => stage.id === 'integration')?.status, 'done');
}

/** @param {any} value flatten a lit TemplateResult into markup text */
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
  return typeof value === 'object' ? '' : String(value);
}

console.log('chat-widget-todo-integration.test.js: ok');
