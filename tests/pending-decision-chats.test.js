import test from 'node:test';
import assert from 'node:assert/strict';
import { countPendingDecisionsByChat } from '../app_front/features/decisions/pendingDecisionChats.js';

test('counts only pending cards per owning chat', () => {
  const map = countPendingDecisionsByChat([
    { status: 'pending', subject: { chatId: 'a' } },
    { status: 'pending', origin: { chatId: 'a' } },
    { status: 'resolved', subject: { chatId: 'b' } },
    { status: 'pending' },
  ]);
  assert.equal(map.get('a'), 2);
  assert.equal(map.has('b'), false);
  assert.equal(map.size, 1);
});
