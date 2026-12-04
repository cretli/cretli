/**
 * Decisions in chat (leaf 3c): `todo_show` names the open card that holds a leaf
 * (`pending_decision`), the Watcher "Why?" rejections carry the same card, and the tool
 * descriptions / cycle prompt tell agents to show a blocking decision with `widget_show`.
 */
import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './helpers/temp-dir.js';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { addTodo } from '../lib/persist/todos-store.js';
import { createWatcherHumanDecision, requestDecision } from '../lib/decisions/decision-request.js';
import { changeDecision, closeDecisionStores } from '../lib/decisions/decision-store.js';
import { listPendingDecisionsByTodo, listPendingDecisionTodoIds } from '../lib/decisions/decision-continuation.js';
import { decideWorkspaceWatcherAction } from '../lib/workspace-watcher.js';
import { createCretliMcpToolHandlers } from '../lib/mcp/mcp-builtin-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { DECISION_MCP_TOOLS } from '../lib/mcp/builtin/decision-tools.js';
import { NEEDS_HUMAN_WIDGET_RULE, buildWorkspaceWatcherCyclePrompt } from '../lib/workspace-watcher-prompt.js';

const cwd = makeTempDir('cretli-decision-pending-');
setBuiltinMcpRuntimeDeps({ dataDir });
after(async () => { await closeDecisionStores(); });

const options = [
  { id: 'go', label: 'Go on', effect: 'Resume the task', continuation: 'resume' },
  { id: 'park', label: 'Park', effect: 'Defer the task', continuation: 'defer' },
];
const report = (todoIds, blockerKey, chatId = 'cycle-chat') => createWatcherHumanDecision(dataDir, cwd, {
  chatId, cycleId: `cycle-${blockerKey}`, reportId: `r-${blockerKey}`, todoIds, message: 'blocked',
  options, recommended: 'go', why: 'Fastest path', blockerKey, question: `Decide ${blockerKey}?`,
});

/** todo_show through the builtin handlers, with the real todo list of the temp workspace. */
async function showTodo(todoId) {
  const { listTodos } = await import('../lib/persist/todos-store.js');
  const client = { listTodos: async () => (await listTodos(dataDir, cwd)).items || [], workspaceWatcherLastDecision: async () => null };
  const handlers = createCretliMcpToolHandlers(client, { workspaceFolder: cwd, chatId: 'user-chat', harness: 'sdk', mode: 'agent', builtinClient: client });
  return handlers.todo_show({ todo_id: todoId });
}

test('todo_show returns pending_decision for a leaf held by an open card; it disappears once resolved', async () => {
  const leaf = (await addTodo(dataDir, cwd, { title: 'held leaf', status: 'ready' })).item;
  const free = (await addTodo(dataDir, cwd, { title: 'free leaf', status: 'ready' })).item;
  const card = (await report([leaf.id], 'pending-show')).decision;

  const held = await showTodo(leaf.id);
  assert.equal(held.isError, false);
  assert.deepEqual(held.structuredContent.item.pending_decision, {
    id: card.id, title: card.title, recommended: 'go', createdByChatId: 'cycle-chat',
  });
  const text = held.content.map((part) => part.text || '').join('\n');
  assert.match(text, new RegExp(`pending_decision: ${card.id}`));
  assert.match(text, /widget_show \{ type: "decision"/);
  assert.equal((await showTodo(free.id)).structuredContent.item.pending_decision, undefined, 'only the card\'s own todos');

  // Same source as the Watcher filter.
  assert.ok((await listPendingDecisionTodoIds(dataDir, cwd)).has(leaf.id));
  assert.equal((await listPendingDecisionsByTodo(dataDir, cwd))[leaf.id].id, card.id);

  const claimed = await changeDecision(dataDir, card.id, card.revision, 'deciding');
  await changeDecision(dataDir, card.id, claimed.revision, 'decided', { optionId: 'go', decidedBy: { kind: 'human-session' } }, 'deciding');
  assert.equal((await showTodo(leaf.id)).structuredContent.item.pending_decision, undefined);
  assert.equal((await listPendingDecisionsByTodo(dataDir, cwd))[leaf.id], undefined);
});

test('a plain question card (not needs_human) does not hold a todo', async () => {
  const leaf = (await addTodo(dataDir, cwd, { title: 'question only', status: 'ready' })).item;
  await requestDecision(dataDir, { workspaceFolder: cwd, chatId: 'user-chat', idempotencyKey: 'q-1', title: 'Pick', kind: 'question',
    options: [{ id: 'a', label: 'A', effect: 'x' }, { id: 'b', label: 'B', effect: 'y' }], recommended: 'a', why: 'because' });
  assert.equal((await showTodo(leaf.id)).structuredContent.item.pending_decision, undefined);
});

test('Watcher rejections name the card that holds the leaf', () => {
  const leaf = { id: 'leaf-1', status: 'ready', title: 'held', updatedAt: 'u' };
  const ref = { id: 'dec-9', title: 'Which DB?', recommended: 'go', createdByChatId: 'cycle-chat' };
  const decision = decideWorkspaceWatcherAction({
    watcher: { mode: 'autopilot', enabled: true, policy: {} },
    snapshot: { items: [leaf], readyLeaves: [leaf], readyTodoIds: [leaf.id], readyTodoCount: 1,
      pendingDecisionTodoIds: [leaf.id], pendingDecisionsByTodo: { [leaf.id]: ref } },
    now: Date.now(),
  });
  assert.equal(decision.reason, 'awaiting_human_decision');
  const entry = decision.rejections.find((row) => row.id === leaf.id);
  assert.equal(entry.filter, 'awaiting_human_decision');
  assert.deepEqual(entry.pending_decision, ref);
  // An older snapshot without the card map still rejects, just without the card.
  const legacy = decideWorkspaceWatcherAction({
    watcher: { mode: 'autopilot', enabled: true, policy: {} },
    snapshot: { items: [leaf], readyLeaves: [leaf], readyTodoIds: [leaf.id], readyTodoCount: 1, pendingDecisionTodoIds: [leaf.id] },
    now: Date.now(),
  });
  assert.equal(legacy.rejections[0].pending_decision, undefined);
});

test('tool descriptions and the cycle prompt point at the decision widget', () => {
  const widgetShow = WIDGET_MCP_TOOLS.find((tool) => tool.name === 'widget_show');
  assert.match(widgetShow.description, /decision \{ decision_id/);
  assert.match(widgetShow.description, /blocked on a human decision, show its card with type decision/);
  const decisionRequest = DECISION_MCP_TOOLS.find((tool) => tool.name === 'decision_request');
  assert.match(decisionRequest.description, /widget_show \{ type: "decision", props: \{ decision_id \} \}/);
  assert.match(NEEDS_HUMAN_WIDGET_RULE, /needs_human/);
  assert.match(NEEDS_HUMAN_WIDGET_RULE, /widget_show \{ type: "decision"/);
  const prompt = buildWorkspaceWatcherCyclePrompt({ workspaceFolder: cwd, watcher: { policy: {} }, decision: {}, todo: {} });
  assert.ok(prompt.includes(NEEDS_HUMAN_WIDGET_RULE), 'the cycle prompt carries the rule');
});
