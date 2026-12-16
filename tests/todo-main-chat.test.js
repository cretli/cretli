import test from 'node:test';
import assert from 'node:assert/strict';

import { findMainTodoChatId } from '../app_front/features/todo/todoMainChat.js';

test('own orchestrator wins over newer chats', () => {
  const item = { id: 'a', orchestratorChatId: 'orch', chats: [{ id: 'impl' }, { id: 'orch' }] };
  assert.equal(findMainTodoChatId(item, [item]), 'orch');
});

test('subtask falls back to the parent orchestrator', () => {
  const parent = { id: 'p', orchestratorChatId: 'orch' };
  const child = { id: 'c', parentId: 'p', chats: [{ id: 'impl', roles: ['executor'] }] };
  assert.equal(findMainTodoChatId(child, [parent, child]), 'orch');
});

test('deleted orchestrator is skipped; no orchestrator gives an empty id', () => {
  const item = { id: 'a', orchestratorChatId: 'gone', chats: [{ id: 'gone', deleted: true }] };
  assert.equal(findMainTodoChatId(item, [item]), '');
});
