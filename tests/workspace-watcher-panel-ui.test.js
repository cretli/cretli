/**
 * Workspace Watcher panel UI contract.
 *
 * The pure view helpers are imported directly (no DOM needed). The wiring is
 * asserted from source, mirroring `workspace-watcher-settings-ui.test.js`, so a
 * refactor that drops the top bar or the "Why?" log fails loudly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  deriveWatcherStatus,
  renderWatcherBarHtml,
  renderWatcherDecisionsHtml,
} from '../app_front/features/watcher/watcherStatus.js';
import { en } from '../app_front/i18n/en.js';
import { pl } from '../app_front/i18n/pl.js';
import { readTodoPanelSource } from './helpers/todoPanelSource.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readSource = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('status maps off / paused / stopped / working / waiting / idle', () => {
  assert.equal(deriveWatcherStatus({ watcher: { mode: 'off' } }).key, 'off');
  assert.equal(deriveWatcherStatus({ watcher: { mode: 'autopilot', paused: true } }).key, 'paused');
  assert.equal(
    deriveWatcherStatus({ watcher: { mode: 'autopilot', stopReason: 'loop_same_findings' } }).key,
    'blocked',
  );
  const working = deriveWatcherStatus(
    { watcher: { mode: 'autopilot', activeCycle: { todoIds: ['todo-12345678'] } } },
    () => 'Fix the thing',
  );
  assert.equal(working.key, 'working');
  assert.equal(working.todoId, 'todo-12345678');
  assert.match(working.label, /Fix the thing/);
  assert.equal(
    deriveWatcherStatus({ watcher: { mode: 'observe' }, snapshot: { readyTodoCount: 2 } }).key,
    'waiting',
  );
  assert.equal(
    deriveWatcherStatus({ watcher: { mode: 'observe' }, snapshot: { readyTodoCount: 0 } }).key,
    'idle',
  );
});

test('waiting guardrails are shown as a reason, not as broken', () => {
  const status = deriveWatcherStatus({
    watcher: { mode: 'autopilot' },
    guardrails: { kind: 'wait_quiet_hours', reason: 'quiet hours' },
    snapshot: { readyTodoCount: 1 },
  });
  assert.equal(status.key, 'waiting');
  assert.match(status.label, /quiet hours/);
  assert.doesNotMatch(status.label, /Blocked|Zablokowany/i);
});

test('stopReason stays blocked while guardrail waits use the waiting label', () => {
  const blocked = deriveWatcherStatus({
    watcher: { mode: 'autopilot', stopReason: 'operator stop' },
  });
  assert.equal(blocked.key, 'blocked');
  assert.match(blocked.label, /operator stop/);
});

test('the top bar exposes mode, pause, why and the orchestrator link', () => {
  const html = renderWatcherBarHtml({
    watcher: {
      mode: 'autopilot',
      orchestratorChatId: 'orch-chat-1234',
      activeCycle: { todoIds: ['t1'] },
    },
    snapshot: { readyTodoCount: 1 },
  }, { getTodoTitle: () => 'Ship it', whyOpen: true });
  assert.match(html, /data-watcher-mode/);
  const select = html.match(/<cr-bar-select data-watcher-mode value="([^"]*)" options="([^"]*)"/);
  assert.equal(select?.[1], 'autopilot');
  assert.deepEqual(JSON.parse(select[2].replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')).map((o) => o.value), ['off', 'observe', 'autopilot']);
  assert.doesNotMatch(html, /<select|<button/, 'controls come from the shared cr-* components');
  assert.match(html, /data-watcher-action="pause"/);
  assert.match(html, /data-watcher-why aria-expanded="true"/);
  assert.match(html, /data-watcher-open-chat="orch-chat-1234"/);
  assert.match(html, /data-state="working"/);
  assert.match(html, /Ship it/);
});

test('multiple active cycles show a count/list instead of only slot 0', () => {
  const view = {
    watcher: {
      mode: 'autopilot',
      activeCycles: [
        { todoIds: ['t1'], chatId: 'c1' },
        { todoIds: ['t2'], chatId: 'c2' },
      ],
    },
    snapshot: { readyTodoCount: 2 },
  };
  const status = deriveWatcherStatus(view, (id) => (id === 't1' ? 'First' : 'Second'));
  assert.equal(status.key, 'working');
  assert.equal(status.cycleCount, 2);
  assert.match(status.label, /2/);
  assert.match(status.reason, /First/);
  assert.match(status.reason, /Second/);
  const html = renderWatcherBarHtml(view, { getTodoTitle: (id) => (id === 't1' ? 'First' : 'Second') });
  assert.match(html, /data-watcher-cycle-count="2"/);
  assert.match(html, /data-watcher-open-chat="c1"/);
  assert.match(html, /data-watcher-open-chat="c2"/);
  assert.match(html, /Working on 2 cycles/);
});

test('the Why? log renders timestamp, decision and reason', () => {
  const html = renderWatcherDecisionsHtml([
    { at: '2026-10-03T10:00:00.000Z', kind: 'start_cycle', reason: 'idle_with_ready_work' },
  ]);
  assert.match(html, /2026-10-03T10:00:00.000Z/);
  assert.match(html, /start_cycle/);
  assert.match(html, /idle_with_ready_work/);
  assert.match(renderWatcherDecisionsHtml([]), /todo-watcher-why-empty/);
});

test('the Why? log renders the merged idle count and span, and no count for a single entry', () => {
  const merged = renderWatcherDecisionsHtml([
    {
      at: '2026-10-03T12:00:00.000Z', kind: 'idle_no_work', reason: 'no_ready_work', count: 100,
      firstAt: '2026-10-03T10:00:00.000Z', lastAt: '2026-10-03T12:00:00.000Z<x>',
    },
  ]);
  assert.match(merged, /todo-watcher-why-count/);
  assert.match(merged, /×100/);
  assert.match(merged, /2026-10-03T10:00:00\.000Z/);
  assert.match(merged, /12:00:00\.000Z&lt;x&gt;/, 'dates are escaped');
  const single = renderWatcherDecisionsHtml([
    { at: '2026-10-03T10:00:00.000Z', kind: 'idle_no_work', reason: 'no_ready_work' },
  ]);
  assert.doesNotMatch(single, /todo-watcher-why-count|×/);
});

test('the Why? log names blocking chats from unknownChats on the decision', () => {
  const html = renderWatcherDecisionsHtml([
    {
      at: '2026-10-03T10:00:00.000Z',
      kind: 'wait_active',
      reason: 'unknown_liveness',
      unknownChats: [{ chatId: 'claim-chat', reason: 'state_missing' }],
    },
  ]);
  assert.match(html, /unknown_liveness/);
  assert.match(html, /claim-chat/);
  assert.match(html, /state_missing/);
});

test('the Why? log names the chat holding a full cycle slot', () => {
  const html = renderWatcherDecisionsHtml([
    {
      at: '2026-10-05T10:00:00.000Z',
      kind: 'wait_active',
      reason: 'cycle_active',
      slotChats: [{ chatId: 'holder-chat-id', cycleId: 'holding' }],
    },
  ]);
  assert.match(html, /cycle_active/);
  assert.match(html, /holder-chat-id/);
});

test('the Why? log names chats and delegation tokens holding maxParallel', () => {
  const html = renderWatcherDecisionsHtml([
    {
      at: '2026-10-05T11:46:00.000Z',
      kind: 'wait_active',
      reason: 'max_parallel',
      slotHolders: ['human-busy-chat', 'delegation:abcdef12-3456'],
    },
  ]);
  assert.match(html, /max_parallel/);
  assert.match(html, /human-busy-chat/);
  assert.match(html, /delegation:abcdef12-3456/);
});

test('todo rows show claimed-by and queued badges', () => {
  const todoPanel = readTodoPanelSource();
  assert.match(todoPanel, /todo\.claimedBy/);
  assert.match(todoPanel, /todo\.queued/);
  assert.match(todoPanel, /claimedByChatId/);
  assert.match(todoPanel, /isWatcherAutopilot\(\)/);
});

test('unknown recovery exposes a confirmed release control in the todo editor', () => {
  const card = readSource('app_front/components/ui/cr-todo-card.js');
  const todoPanel = readTodoPanelSource();
  assert.match(card, /canManualReleaseUnknownWorkspaceTodo/);
  assert.match(card, /todo-recovery-release-unknown/);
  assert.match(todoPanel, /todo-release-unknown/);
  assert.match(todoPanel, /releaseDoingWorkspaceWatcherTodo/);
  assert.match(todoPanel, /recoveryReleaseUnknownConfirm/);
  for (const dict of [en, pl]) {
    assert.ok(dict.todo.recoveryReleaseUnknown, 'recoveryReleaseUnknown i18n');
    assert.ok(dict.todo.recoveryReleaseUnknownConfirm, 'recoveryReleaseUnknownConfirm i18n');
  }
});

test('todo badges repaint when the watcher view updates', () => {
  const todoPanel = readTodoPanelSource();
  const watcherPanel = readSource('app_front/features/watcher/watcherPanel.js');
  assert.match(todoPanel, /export function repaintTodoRowBadges/);
  assert.match(todoPanel, /cretli:workspace-watcher-view-updated/);
  assert.match(watcherPanel, /cretli:workspace-watcher-view-updated/);
});

test('panel and i18n are wired', () => {
  const panel = readSource('app_front/features/watcher/watcherPanel.js');
  const todoPanel = readTodoPanelSource();
  const html = readSource('public/index.html');
  assert.match(panel, /\/api\/workspace-watcher/);
  assert.match(panel, /initWatcherPanel/);
  assert.match(panel, /refreshWatcherPanel/);
  assert.match(panel, /data-watcher-mode/);
  assert.match(todoPanel, /watcher\/watcherPanel\.js/);
  assert.match(todoPanel, /initWatcherPanel\(/);
  assert.match(todoPanel, /refreshWatcherPanel\(\)/);
  assert.match(html, /id="todo-watcher-bar"/);
  assert.match(html, /id="todo-watcher-duplicate-proposals"/);
  assert.match(html, /id="todo-watcher-why"/);
  assert.match(panel, /\/api\/workspace-watcher\/duplicate-review/);
  assert.match(panel, /data-duplicate-decision="defer"/);
  assert.match(panel, /data-duplicate-decision="dismiss"/);
  assert.match(panel, /paintDuplicateProposals/);
  for (const [lang, dict] of [['en', en], ['pl', pl]]) {
    for (const key of [
      'watcherBarTitle',
      'watcherMode',
      'watcherStatusWaiting',
      'watcherStatusWaitingReason',
      'watcherStatusWorking',
      'watcherStatusWorkingMany',
      'watcherStatusIdle',
      'watcherStatusBlocked',
      'watcherStatusPaused',
      'watcherStatusOff',
      'watcherPause',
      'watcherResume',
      'watcherWhy',
      'watcherWhyEmpty',
      'watcherDecisionAt',
      'watcherDecisionKind',
      'watcherDecisionReason',
      'watcherOpenOrchestrator',
    ]) {
      assert.ok(dict.todo?.[key], `${lang}.todo.${key} is missing`);
    }
  }
});

test('duplicate review 404 clears only its optional panel and preserves Todo rendering', () => {
  const panel = readSource('app_front/features/watcher/watcherPanel.js');
  const todoRefresh = readSource('app_front/features/todo/services/todoListRefresh.js');
  const loadStart = panel.indexOf('async function loadDuplicateProposals()');
  const loadEnd = panel.indexOf('\nasync function decideDuplicateProposal', loadStart);
  assert.ok(loadStart >= 0 && loadEnd > loadStart);
  const loader = panel.slice(loadStart, loadEnd);
  assert.match(loader, /if \(res\.status === 404\)\s*\{\s*currentDuplicateProposals = \[\];\s*paintDuplicateProposals\(\);\s*return;\s*\}/);
  assert.doesNotMatch(loader, /window\.alert|watcherLoadError/);
  // The list fetch may carry extra options (e.g. the all-workspaces `scope`); it must stay slim,
  // and a failed payload must still render an empty list before the success path renders data.
  assert.match(todoRefresh, /\.getTodos\(folder, \{\s*slim: true,[\s\S]*?if \(!data\?\.ok\)\s*\{[\s\S]*?renderList\(\{ items: \[\] \}\);\s*return;\s*\}[\s\S]*?renderList\(data\)/);
  assert.match(todoRefresh, /void refreshWatcherPanel\(\);[\s\S]*?return api\s*\.getTodos/);
  assert.match(todoRefresh, /\.catch\(\(error\) => \{[\s\S]*?setStatus\(t\('todo\.loadError'\), true\);\s*renderList\(\{ items: \[\] \}\);/);
});

test('Todo uses shared tabs and restores the panel state per workspace', () => {
  const html = readSource('public/index.html');
  const panel = readSource('app_front/features/todo/views/todoPanel.js');
  const tabs = readSource('app_front/components/ui/cr-tabs.js');
  assert.match(html, /<cr-tabs id="todo-tabs"/);
  for (const id of ['list', 'blocked', 'deferred', 'watcher']) {
    assert.match(html, new RegExp(`data-tab="${id}"`));
    assert.match(html, new RegExp(`data-todo-tab-panel="${id}"`));
  }
  assert.match(tabs, /ArrowLeft.*ArrowRight/);
  assert.match(tabs, /storageKey/);
  assert.match(panel, /tabs\.restore\?\.\(\);[\s\S]*?applyTodoTab\(tabs\.querySelector/);
});

test('the Watcher tab label carries the cycle count instead of a bar above the tabs', () => {
  const html = readSource('public/index.html');
  const watcher = readSource('app_front/features/watcher/watcherPanel.js');
  assert.ok(!html.includes('id="todo-watcher-indicator"'), 'no separate indicator above the tab bar');
  assert.match(watcher, /setCount\?\.\('watcher', cycles, t\('todo\.tabWatcher'\), false\)/);
});
