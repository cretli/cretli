import test from 'node:test';
import assert from 'node:assert/strict';
import { groupPendingDecisionsByChat, setDecisionAnswered, subscribePendingDecisions } from '../app_front/features/decisions/pendingDecisionChats.js';

test('groups only pending cards per owning chat, oldest first', () => {
  const map = groupPendingDecisionsByChat([
    { id: '2', title: 'Second', status: 'pending', createdAt: '2026-01-02', subject: { chatId: 'a' } },
    { id: '1', question: 'First?', status: 'pending', createdAt: '2026-01-01', origin: { chatId: 'a' } },
    { id: '3', status: 'resolved', subject: { chatId: 'b' } },
    { id: '4', status: 'pending' },
  ]);
  assert.deepEqual(map.get('a'), [
    { id: '1', title: 'First?', content: '', revision: undefined, workspaceFolder: '' },
    { id: '2', title: 'Second', content: '', revision: undefined, workspaceFolder: '' },
  ]);
  assert.equal(map.has('b'), false);
  assert.equal(map.size, 1);
});

test('keeps title and question content isolated to the owning active chat', () => {
  const map = groupPendingDecisionsByChat([
    { id: 'active', title: 'Active title', question: 'Active content', subject: { chatId: 'active-chat' } },
    { id: 'other', title: 'Other title', question: 'Other content', subject: { chatId: 'other-chat' } },
  ]);
  assert.deepEqual(map.get('active-chat'), [{ id: 'active', title: 'Active title', content: 'Active content', revision: undefined, workspaceFolder: '' }]);
  assert.equal(map.has('other-chat'), true);
  assert.deepEqual(map.get('other-chat'), [{ id: 'other', title: 'Other title', content: 'Other content', revision: undefined, workspaceFolder: '' }]);
});

test('content keeps the summary when the question repeats the title', () => {
  const map = groupPendingDecisionsByChat([
    { id: '1', title: 'Same?', question: 'Same?', summary: 'Context', why: 'Why', revision: 3, workspaceFolder: '/w', subject: { chatId: 'a' } },
    { id: '2', title: 'T', question: 'Q', summary: 'S', createdAt: 'z', subject: { chatId: 'a' } },
  ]);
  assert.deepEqual(map.get('a').map((card) => card.content), ['Context', 'Q\n\nS']);
  assert.deepEqual([map.get('a')[0].revision, map.get('a')[0].workspaceFolder], [3, '/w']);
});

test('an answered card is hidden at once and returns on undo', () => {
  let changes = 0;
  const unsubscribe = subscribePendingDecisions(() => { changes += 1; });
  setDecisionAnswered('x');
  setDecisionAnswered('x');
  setDecisionAnswered('x', false);
  unsubscribe();
  assert.equal(changes, 2);
});
