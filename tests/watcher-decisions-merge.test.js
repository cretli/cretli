import './helpers/isolated-data-dir.js';
/**
 * Decision-log merging: consecutive identical idle decisions collapse into one
 * entry with count/firstAt/lastAt, and idle entries never push important ones out.
 */
import assert from 'node:assert/strict';
import {
  WORKSPACE_WATCHER_MAX_DECISIONS,
  appendWorkspaceWatcherDecisionEntries,
  normalizeWorkspaceWatcherDecision,
  trimWorkspaceWatcherDecisions,
} from '../lib/persist/workspace-watchers-persist.js';
import { shouldRecordDecision } from '../lib/workspace-watcher.js';
import { computeWatcherSchedule } from '../lib/workspace-watcher-guardrails.js';

const at = (i) => new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString();
const idle = (i, extra = {}) => ({
  at: at(i), kind: 'idle_no_work', reason: 'no_ready_work', readyTodoCount: 0, activeAgentCount: 0, shouldNotify: false, nextTodoId: '', ...extra,
});
const important = (i, kind = 'cycle_completed') => ({
  at: at(i), kind, reason: `r${i}`, readyTodoCount: 0, activeAgentCount: 0, shouldNotify: false, nextTodoId: '',
});

{
  let log = [];
  for (let i = 0; i < 100; i += 1) log = appendWorkspaceWatcherDecisionEntries(log, idle(i));
  assert.equal(log.length, 1);
  assert.equal(log[0].count, 100);
  assert.equal(log[0].firstAt, at(0));
  assert.equal(log[0].lastAt, at(99));
  assert.equal(log[0].at, at(99));
  const round = normalizeWorkspaceWatcherDecision(log[0]);
  assert.equal(round.count, 100);
  assert.equal(round.firstAt, at(0));
  assert.equal(round.lastAt, at(99));
  assert.equal(normalizeWorkspaceWatcherDecision(idle(1)).count, undefined, 'an unmerged entry carries no count');
}

{
  let log = appendWorkspaceWatcherDecisionEntries([], idle(0), idle(1));
  log = appendWorkspaceWatcherDecisionEntries(log, idle(2, { reason: 'other' }));
  assert.equal(log.length, 2, 'a different reason breaks the merge');
  log = appendWorkspaceWatcherDecisionEntries(log, idle(3, { reason: 'other', rejections: [{ id: 'a', filter: 'x' }] }));
  assert.equal(log.length, 3, 'different rejections break the merge');
  log = appendWorkspaceWatcherDecisionEntries(log, idle(4, { reason: 'other', rejections: [{ id: 'a', filter: 'x' }] }));
  assert.equal(log.length, 3);
  assert.equal(log[2].count, 2);
  log = appendWorkspaceWatcherDecisionEntries(log, important(5), idle(6, { reason: 'other', rejections: [{ id: 'a', filter: 'x' }] }));
  assert.equal(log.length, 5, 'an important decision in between breaks the merge');
}

{
  for (const key of ['readyTodoCount', 'activeAgentCount', 'scoutAgentCount', 'unknownAgentCount']) {
    const log = appendWorkspaceWatcherDecisionEntries([], idle(0), idle(1, { [key]: 2 }));
    assert.equal(log.length, 2, `a changed ${key} starts a new entry`);
    assert.equal(log[0].count, undefined);
  }
}

{
  // 60 non-adjacent idle entries (alternating reasons) + 10 important ones.
  let log = [];
  for (let i = 0; i < 60; i += 1) log = appendWorkspaceWatcherDecisionEntries(log, idle(i, { reason: i % 2 ? 'a' : 'b' }));
  for (let i = 0; i < 10; i += 1) log = appendWorkspaceWatcherDecisionEntries(log, important(100 + i, i % 2 ? 'orchestrator_blocked' : 'start_cycle'));
  assert.equal(log.length, WORKSPACE_WATCHER_MAX_DECISIONS);
  assert.equal(log.filter((e) => e.kind !== 'idle_no_work').length, 10, 'all important decisions survive the trim');
}

{
  const many = Array.from({ length: WORKSPACE_WATCHER_MAX_DECISIONS + 5 }, (_, i) => important(i));
  const trimmed = trimWorkspaceWatcherDecisions(many);
  assert.equal(trimmed.length, WORKSPACE_WATCHER_MAX_DECISIONS);
  assert.equal(trimmed[0].at, at(5), 'with no idle left the oldest important entries go');
}

{
  // A full log of important entries must not evict a freshly appended idle
  // entry: shouldRecordDecision dedupes the next tick against it.
  const full = Array.from({ length: WORKSPACE_WATCHER_MAX_DECISIONS }, (_, i) => important(i));
  const log = appendWorkspaceWatcherDecisionEntries(full, idle(60));
  assert.equal(log.length, WORKSPACE_WATCHER_MAX_DECISIONS);
  assert.equal(log.at(-1).kind, 'idle_no_work', 'the newest (idle) entry survives the trim');
  assert.equal(log[0].at, at(1), 'the oldest important entry makes room');
  const now = Date.parse(at(60)) + 5_000;
  assert.equal(shouldRecordDecision({ decisions: log }, idle(61), now, 10 * 60_000), false,
    'a repeated identical no_ready_work tick is not recorded');

  // Same for an idle reason other than no_ready_work (awaiting a human, tree owned, ...).
  const waiting = appendWorkspaceWatcherDecisionEntries(full, idle(60, { reason: 'awaiting_human_decision' }));
  assert.equal(waiting.at(-1).reason, 'awaiting_human_decision');
  assert.equal(shouldRecordDecision({ decisions: waiting }, idle(61, { reason: 'awaiting_human_decision' }), now, 60_000), false);
  // A non-idle entry after it still leaves the idle match in the log.
  const later = appendWorkspaceWatcherDecisionEntries(waiting, important(62, 'start_cycle'));
  assert.ok(later.some((e) => e.reason === 'awaiting_human_decision'), 'newest idle entry per reason is kept');
  assert.equal(shouldRecordDecision({ decisions: later }, idle(63, { reason: 'awaiting_human_decision' }), now, 60_000), false);
}

{
  // The newest idle entry per (kind, reason) is protected, bounded to a few groups.
  const reasons = Array.from({ length: 12 }, (_, i) => `reason_${i}`);
  let log = Array.from({ length: WORKSPACE_WATCHER_MAX_DECISIONS }, (_, i) => important(i));
  reasons.forEach((reason, i) => { log = appendWorkspaceWatcherDecisionEntries(log, idle(100 + i, { reason })); });
  assert.equal(log.length, WORKSPACE_WATCHER_MAX_DECISIONS);
  const idleLeft = log.filter((e) => e.kind === 'idle_no_work').map((e) => e.reason);
  assert.ok(idleLeft.length >= 8 && idleLeft.length < reasons.length, `bounded idle protection (${idleLeft.length})`);
  assert.equal(log.at(-1).reason, 'reason_11');
}

{
  // The schedule names the idle reason instead of reporting a due cycle.
  const watcher = { mode: 'autopilot', policy: {} };
  const open = computeWatcherSchedule({ watcher, now: Date.parse(at(0)), decision: { kind: 'start_cycle', reason: 'ready_work' } });
  assert.equal(open.allowed, true);
  assert.equal(open.due, true);
  for (const reason of ['awaiting_human_decision', 'tree_owned', 'no_ready_work']) {
    const schedule = computeWatcherSchedule({ watcher, now: Date.parse(at(0)), decision: { kind: 'idle_no_work', reason } });
    assert.equal(schedule.allowed, false, reason);
    assert.equal(schedule.due, false, reason);
    assert.equal(schedule.blockedKind, 'idle_no_work');
    assert.equal(schedule.blockedReason, reason);
  }
  const paused = computeWatcherSchedule({ watcher: { ...watcher, paused: true }, now: Date.parse(at(0)), decision: { kind: 'idle_no_work', reason: 'tree_owned' } });
  assert.equal(paused.blockedKind, 'paused', 'a hard gate still wins over the idle reason');
}

console.log('watcher decisions merge tests passed');
