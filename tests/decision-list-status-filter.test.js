import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { makeTempDir } from './helpers/temp-dir.js';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { addTodo } from '../lib/persist/todos-store.js';
import { createWatcherHumanDecision } from '../lib/decisions/decision-request.js';
import { changeDecision, closeDecisionStores, listDecisionsWithStatus } from '../lib/decisions/decision-store.js';
import { listPendingDecisionsByTodo } from '../lib/decisions/decision-continuation.js';

// Hot paths (Watcher snapshot, cycle start) must read only open or relevant cards: the whole history of a
// busy workspace exceeded the storage worker reply budget (`result_too_large`) and stalled the Watcher.
const cwd = makeTempDir('cretli-decision-filter-');
after(async () => { await closeDecisionStores(); });

const options = [
  { id: 'go', label: 'Go on', effect: 'Resume the task', continuation: 'resume' },
  { id: 'park', label: 'Park', effect: 'Defer the task', continuation: 'defer' },
];
async function card(todoId, key) {
  return (await createWatcherHumanDecision(dataDir, cwd, {
    chatId: `chat-${key}`, cycleId: `cycle-${key}`, reportId: `r-${key}`, todoIds: [todoId],
    message: 'blocked', options, recommended: 'go', why: 'because', blockerKey: key, question: `Q ${key}?`,
  })).decision;
}

test('status and continuation filters return only matching cards; pending map ignores decided cards', async () => {
  const open = (await addTodo(dataDir, cwd, { title: 'open', status: 'ready' })).item;
  const done = (await addTodo(dataDir, cwd, { title: 'done', status: 'ready' })).item;
  const pendingCard = await card(open.id, 'k-open');
  const decidedCard = await card(done.id, 'k-done');
  const claimed = await changeDecision(dataDir, decidedCard.id, decidedCard.revision, 'deciding');
  await changeDecision(dataDir, decidedCard.id, claimed.revision, 'decided', { optionId: 'go', continuation: {
    status: 'saved', intent: 'resume', todoIds: [done.id], scopeVersion: decidedCard.relations.scopeVersion, answer: { optionId: 'go' } } }, 'deciding');

  const pending = await listDecisionsWithStatus(dataDir, cwd, 'pending');
  assert.deepEqual(pending.map((c) => c.id), [pendingCard.id]);
  assert.deepEqual((await listDecisionsWithStatus(dataDir, cwd, 'decided', ['saved', 'applying'])).map((c) => c.id), [decidedCard.id]);
  assert.deepEqual(await listDecisionsWithStatus(dataDir, cwd, 'decided', ['waiting']), []);

  const byTodo = await listPendingDecisionsByTodo(dataDir, cwd);
  assert.deepEqual(Object.keys(byTodo), [open.id]);
  assert.equal(byTodo[open.id].id, pendingCard.id);
});
