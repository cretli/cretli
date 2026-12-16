import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatSidebarChatTitle,
  getWatcherChatKind,
  isWatcherOriginChat,
  filterChatsExcludingWatcher,
  filterChatsToManual,
  isTodoStartedChat,
} from '../app_front/features/sidebar/sidebarWatcherChat.js';
import { buildSidebarChatRowHtml } from '../app_front/features/sidebar/sidebarChatRowModel.js';
import { isTechnicalChat } from '../lib/chat-retention.js';
import { createRuntimeChatFromServerRow, mergeExistingChatFromServerRow } from '../app_front/features/chat/chatListServerReconcile.js';

const escapeHtml = (v) => String(v ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

test('getWatcherChatKind identifies watcher and scout chats by pickPurpose or legacy prefix', () => {
  assert.equal(getWatcherChatKind({ pickPurpose: 'watcher-orchestrator', title: 'Stage 6' }), 'watcher');
  assert.equal(getWatcherChatKind({ pickPurpose: 'scout', title: 'cretli' }), 'scout');
  assert.equal(getWatcherChatKind({ title: '[Watcher] Legacy run' }), 'watcher');
  assert.equal(getWatcherChatKind({ title: '[Scout] cretli' }), 'scout');
  assert.equal(getWatcherChatKind({ title: 'Manual chat' }), '');
  assert.equal(isWatcherOriginChat({ pickPurpose: 'watcher-orchestrator' }), true);
  assert.equal(isWatcherOriginChat({ title: 'Manual chat' }), false);
});

test('formatSidebarChatTitle strips legacy [Watcher] and [Scout] prefixes without emptying title', () => {
  assert.equal(formatSidebarChatTitle({ title: '[Watcher] Stage 6: Tools' }), 'Stage 6: Tools');
  assert.equal(formatSidebarChatTitle({ title: '[Scout] cretli' }), 'cretli');
  assert.equal(formatSidebarChatTitle({ pickPurpose: 'watcher-orchestrator', title: 'Stage 6: Tools' }), 'Stage 6: Tools');
  assert.equal(formatSidebarChatTitle({ title: '[Watcher]' }), '[Watcher]');
  assert.equal(formatSidebarChatTitle({ title: 'Manual [Watcher] mention' }), 'Manual [Watcher] mention');
});

test('filterChatsExcludingWatcher hides watcher, scout and delegated subchats while keeping manual, active and archived rows', () => {
  const chats = [
    { id: 'manual', title: 'Manual chat' },
    { id: 'watcher', title: 'Stage 6', pickPurpose: 'watcher-orchestrator' },
    { id: 'watcher-child', title: 'Stage 6 (review)', forkParentChatId: 'watcher', forkKind: 'delegation', delegationParentChatId: 'watcher', delegationRootChatId: 'watcher' },
    { id: 'watcher-legacy', title: '[Watcher] Old cycle' },
    { id: 'scout', title: '[Scout] cretli', pickPurpose: 'scout' },
    { id: 'watcher-active', title: 'Active watcher', pickPurpose: 'watcher-orchestrator' },
    { id: 'watcher-archived', title: 'Archived watcher', pickPurpose: 'watcher-orchestrator', archivedAt: '2026-11-28T00:00:00Z' },
  ];

  const kept = filterChatsExcludingWatcher(chats, {
    activeChatId: 'watcher-active',
    keepIds: new Set(['watcher-active']),
    allChats: chats,
  });

  assert.deepEqual(
    kept.map((c) => c.id),
    ['manual', 'watcher-active', 'watcher-archived'],
  );
});

test('filterChatsExcludingWatcher also hides todo plan coordinators and their reviewers, but not [Todo] executors', () => {
  const chats = [
    { id: 'manual', title: 'Manual chat' },
    { id: 'plan', title: '[Todo plan] Server perf', todoId: 't1', todoPlanCoordinator: true },
    { id: 'plan-reviewer', title: 'Plan review', forkKind: 'delegation', delegationParentChatId: 'plan', delegationRootChatId: 'plan' },
    { id: 'plan-legacy', title: '[Todo plan] Agent language', todoId: 't2' },
    { id: 'executor', title: '[Todo] Server perf', todoId: 't1' },
  ];
  const kept = filterChatsExcludingWatcher(chats, { allChats: chats });
  assert.deepEqual(kept.map((c) => c.id), ['manual', 'executor']);
});

test('buildSidebarChatRowHtml adds watcher/scout visual marker and strips legacy prefix', () => {
  const deps = {
    t: (key) => key,
    escapeHtml,
    canPinChatToUrl: () => false,
    resolveSidebarHarnessIcon: () => '',
    renderChatActionButtonsHtml: () => '',
  };

  const watcherHtml = buildSidebarChatRowHtml(
    { id: 'w1', title: '[Watcher] Stage 6', pickPurpose: 'watcher-orchestrator', agentTransport: 'codex' },
    '',
    { level: 0, parentId: '' },
    deps,
  );
  assert.match(watcherHtml, /class="sidebar-chat-item[^"]*is-watcher/);
  assert.match(watcherHtml, /data-watcher-kind="watcher"/);
  assert.match(watcherHtml, /sidebar-chat-item-watcher-badge--watcher/);
  assert.match(watcherHtml, /mdi-robot-outline/);
  assert.ok(watcherHtml.includes('>Stage 6<'), 'strips [Watcher] prefix in rendered title');
  assert.ok(!watcherHtml.includes('[Watcher]'), 'does not render literal [Watcher] prefix');

  const watcherChildHtml = buildSidebarChatRowHtml(
    { id: 'w1-child', title: '[Watcher] Stage 6 (review)', agentTransport: 'codex' },
    '',
    { level: 1, parentId: 'w1' },
    deps,
  );
  assert.match(watcherChildHtml, /is-watcher/);
  assert.doesNotMatch(watcherChildHtml, /sidebar-chat-item-watcher-badge/, 'nested child does not repeat the watcher icon');
  assert.ok(watcherChildHtml.includes('>Stage 6 (review)<'), 'nested child still strips legacy [Watcher] prefix');

  const scoutHtml = buildSidebarChatRowHtml(
    { id: 's1', title: '[Scout] cretli', pickPurpose: 'scout', agentTransport: 'codex' },
    '',
    { level: 0, parentId: '' },
    deps,
  );
  assert.match(scoutHtml, /is-watcher--scout/);
  assert.match(scoutHtml, /mdi-radar/);
  assert.ok(scoutHtml.includes('>cretli<'));

  const manualHtml = buildSidebarChatRowHtml(
    { id: 'm1', title: 'Manual chat', agentTransport: 'codex' },
    '',
    { level: 0, parentId: '' },
    deps,
  );
  assert.doesNotMatch(manualHtml, /is-watcher/);
  assert.doesNotMatch(manualHtml, /sidebar-chat-item-watcher-badge/);
});

test('chat retention recognizes unprefixed watcher-orchestrator and scout chats by pickPurpose', () => {
  assert.equal(isTechnicalChat({ id: 'w1', title: 'Stage 6', pickPurpose: 'watcher-orchestrator' }), true);
  assert.equal(isTechnicalChat({ id: 's1', title: 'cretli', pickPurpose: 'scout' }), true);
  assert.equal(isTechnicalChat({ id: 'm1', title: 'Stage 6' }), false);
});

test('filterChatsToManual drops Watcher and todo-started trees but keeps manual chats with their delegations', () => {
  const chats = [
    { id: 'manual', title: 'Manual' },
    { id: 'manual-child', forkKind: 'delegation', delegationParentChatId: 'manual', forkParentChatId: 'manual' },
    { id: 'manual-fork', forkParentChatId: 'manual', forkKind: 'fork' },
    { id: 'watcher', pickPurpose: 'watcher-orchestrator', todoId: 't1' },
    { id: 'watcher-child', forkKind: 'delegation', delegationParentChatId: 'watcher', forkParentChatId: 'watcher', todoId: 't1' },
    { id: 'todo-start', title: '[Todo] Task', todoId: 't2' },
    { id: 'todo-child', forkKind: 'delegation', delegationParentChatId: 'todo-start', delegationRootChatId: 'todo-start', todoId: 't2' },
    { id: 'plan', todoPlanCoordinator: true, todoId: 't3' },
  ];
  assert.deepEqual(filterChatsToManual(chats).map((c) => c.id), ['manual', 'manual-child', 'manual-fork']);
  // The Watcher-only filter keeps chats started from a todo.
  assert.deepEqual(
    filterChatsExcludingWatcher(chats).map((c) => c.id),
    ['manual', 'manual-child', 'manual-fork', 'todo-start', 'todo-child'],
  );
  assert.deepEqual(filterChatsToManual(chats, { activeChatId: 'todo-child' }).map((c) => c.id).includes('todo-child'), true);
  assert.equal(isTodoStartedChat({ id: 'x', todoId: 't', forkParentChatId: 'p' }), false);
});

test('server reconcile keeps the origin fields the sidebar filters read', () => {
  const ctx = {
    readChatBufferForChatRestore: () => null,
    chatBufferMax: 10,
    hydratePresenceChat: () => false,
    presenceDirtyIds: [],
    blockedTransitions: [],
    restoredTransitions: [],
  };
  const row = {
    id: 'w', title: 'Stage', pickPurpose: 'watcher-orchestrator', todoPlanCoordinator: true,
    delegationId: 'd', delegationParentChatId: 'p', delegationRootChatId: 'r', delegationDepth: 1,
    delegationAssignment: 'implement',
  };
  const created = createRuntimeChatFromServerRow(row, ctx);
  assert.equal(created.pickPurpose, 'watcher-orchestrator');
  assert.equal(created.todoPlanCoordinator, true);
  assert.equal(created.delegationParentChatId, 'p');
  assert.equal(created.delegationDepth, 1);
  assert.equal(getWatcherChatKind(created), 'watcher');
  const merged = mergeExistingChatFromServerRow(created, { id: 'w', title: 'Stage' }, ctx);
  assert.equal('pickPurpose' in merged, false);
  assert.equal('delegationId' in merged, false);
});
