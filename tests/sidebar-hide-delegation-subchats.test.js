import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { filterChatsExcludingDelegationSubchats, isDelegationSubchat } from '../app_front/features/sidebar/sidebarHideSubagents.js';

test('isDelegationSubchat recognizes delegation children by forkKind, delegationId or parent', () => {
  assert.equal(isDelegationSubchat({ id: 'a', forkKind: 'delegation' }), true);
  assert.equal(isDelegationSubchat({ id: 'b', delegationId: 'd1' }), true);
  assert.equal(isDelegationSubchat({ id: 'c', delegationParentChatId: 'p' }), true);
  assert.equal(isDelegationSubchat({ id: 'd', forkParentChatId: 'p', forkKind: 'fork' }), false);
  assert.equal(isDelegationSubchat(null), false);
});

test('filterChatsExcludingDelegationSubchats keeps manual, forked, active-chain and archived rows', () => {
  const chats = [
    { id: 'root', title: 'Manual' },
    { id: 'fork', forkParentChatId: 'root', forkKind: 'fork' },
    { id: 'impl', forkParentChatId: 'root', forkKind: 'delegation', delegationParentChatId: 'root' },
    { id: 'review', delegationId: 'd2', delegationParentChatId: 'root' },
    { id: 'active', delegationParentChatId: 'root' },
    { id: 'chain', delegationParentChatId: 'root' },
    { id: 'archived', delegationParentChatId: 'root', archivedAt: '2026-12-01T00:00:00Z' },
  ];
  const kept = filterChatsExcludingDelegationSubchats(chats, { activeChatId: 'active', keepIds: new Set(['chain']) });
  assert.deepEqual(kept.map((c) => c.id), ['root', 'fork', 'active', 'chain', 'archived']);
});
