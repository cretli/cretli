import assert from 'node:assert/strict';
import { resolveTodoStartBlock } from '../lib/todo-tree.js';
import { buildTodoWidgetCardFromEntry, isTodoWidgetActionBlocked, resolveTodoWidgetFlow } from '../app_front/features/chat/widgets/todo/todoWidgetModel.js';

const rows = [
  { id: 'root', title: 'Root', status: 'doing', plan: { markdown: 'p', approvedAt: '2026-01-01T00:00:00Z' } },
  { id: 'e1', parentId: 'root', siblingIndex: 0, title: 'E1', status: 'doing' },
  { id: 'e2', parentId: 'root', siblingIndex: 1, title: 'E2', status: 'ready' },
];

assert.deepEqual(resolveTodoStartBlock(rows, rows[2]), { reason: 'sibling', todoId: 'e1', title: 'E1' });
assert.equal(resolveTodoStartBlock(rows, rows[1]), null);

const draft = rows.map((row) => (row.id === 'root' ? { ...row, plan: { markdown: 'p' } } : row));
assert.deepEqual(resolveTodoStartBlock(draft, draft[1]), { reason: 'plan', todoId: 'root', title: 'Root' });

const entry = { ref: 'e2', state: 'found', id: 'e2', items: rows, startBlock: resolveTodoStartBlock(rows, rows[2]) };
const card = buildTodoWidgetCardFromEntry(entry);
assert.equal(card.found && card.startBlock?.title, 'E1');
if (card.found) {
  const flow = resolveTodoWidgetFlow(card);
  assert.equal(flow.primary, 'run');
  assert.equal(isTodoWidgetActionBlocked(card, flow.primary), true);
  assert.equal(isTodoWidgetActionBlocked(card, 'open'), false);
}

console.log('todo-start-block: ok');
