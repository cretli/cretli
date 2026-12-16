/**
 * A cycle whose every failed child start / ack expired in the storage queue
 * closes as `blocked` + env_infra: no failure count, no blocked-reason streak
 * step, no orchestrator breaker change, only the ordinary blocked backoff.
 * Any other cause keeps the existing failure path.
 */
import './helpers/isolated-data-dir.js';
import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildWorkspaceWatcherCycleClosePatch,
  isWorkspaceWatcherStorageExpiryCycle,
  readWorkspaceWatcherStorageExpiryEvidence,
  resolveWorkspaceWatcherCycleBlockedReasonCode,
  WORKSPACE_WATCHER_STORAGE_EXPIRY_CLOSE_REASON,
} from '../lib/workspace-watcher-cycle-close.js';
import {
  clearDelegationToolFailures,
  listDelegationToolFailures,
  recordDelegationToolFailure,
  resetDelegationToolFailures,
} from '../lib/delegation-cycle-classify.js';
import { WORKSPACE_WATCHER_CYCLE_BLOCKED_REASON_CODES } from '../lib/persist/workspace-watcher-cycle-metrics-persist.js';
import { normalizeWorkspaceWatcherRow } from '../lib/persist/workspace-watchers-persist.js';

const now = Date.parse('2026-12-01T00:00:00Z');
const policy = { maxParallel: 1, requirePlanApproval: false, cooldownMs: 180_000, backoffBaseMs: 60_000, backoffCapMs: 3_600_000 };
const TODO = 'leaf-1';
const CHAT = 'orch-chat-1';
const EXPIRED = 'Storage request expired in queue';

/** Row with prior failure history, a blocked-reason streak and an infra streak. */
function seededRow() {
  return normalizeWorkspaceWatcherRow({
    workspaceFolder: '/tmp/storage-expiry-app',
    mode: 'autopilot',
    policy,
    failures: { [TODO]: 1 },
    blockedReasonStreak: { [TODO]: { code: 'needs_human', count: 1, since: new Date(now - 60_000).toISOString() } },
    infraStreaks: {
      'claude::claude-sonnet-5-5': { harness: 'claude', model: 'claude-sonnet-5-5', count: 1, cause: 'infra:provider', runIds: ['r0'], lastAt: new Date(now - 60_000).toISOString() },
    },
  });
}

function cycle(extra = {}) {
  return {
    cycleId: 'cycle-1',
    chatId: CHAT,
    todoIds: [TODO],
    harness: 'claude',
    requestedHarness: 'claude',
    requestedModel: 'claude-sonnet-5-5',
    runId: 'run-1',
    ...extra,
  };
}

/**
 * @param {string} id
 * @param {string} status
 * @param {string} error
 */
function child(id, status, error) {
  return { id, parentChatId: CHAT, status, error };
}

beforeEach(() => {
  resetDelegationToolFailures();
});

describe('storage-expiry evidence', () => {
  it('needs at least one failure and every failure to be a queue expiry', () => {
    assert.equal(isWorkspaceWatcherStorageExpiryCycle({ failedChildren: [], toolFailures: [] }), false);
    assert.equal(isWorkspaceWatcherStorageExpiryCycle({ failedChildren: [child('d1', 'failed', EXPIRED)] }), true);
    assert.equal(isWorkspaceWatcherStorageExpiryCycle({ toolFailures: [{ storageExpiry: true }] }), true);
    assert.equal(isWorkspaceWatcherStorageExpiryCycle({
      failedChildren: [child('d1', 'failed', EXPIRED), child('d2', 'failed', 'adapter crashed')],
    }), false);
    assert.equal(isWorkspaceWatcherStorageExpiryCycle({
      failedChildren: [child('d1', 'failed', EXPIRED)],
      toolFailures: [{ storageExpiry: false }],
    }), false);
  });

  it('reads the children of the cycle chat and its failed tool calls', () => {
    recordDelegationToolFailure({ chatId: CHAT, tool: 'delegation_ack', error: new Error(`delegation_ack: ${EXPIRED} on all 3 attempts`) });
    recordDelegationToolFailure({ chatId: 'other-chat', tool: 'delegation_start', error: new Error('boom') });
    const evidence = readWorkspaceWatcherStorageExpiryEvidence(cycle(), [
      child('d1', 'failed', EXPIRED),
      child('d2', 'completed', ''),
      { id: 'd3', parentChatId: 'other-chat', status: 'failed', error: 'boom' },
    ]);
    assert.deepEqual(evidence.failedChildren.map((row) => row.id), ['d1']);
    assert.equal(evidence.toolFailures.length, 1);
    assert.equal(evidence.toolFailures[0].storageExpiry, true);
    assert.equal(isWorkspaceWatcherStorageExpiryCycle(evidence), true);
  });
});

describe('buildWorkspaceWatcherCycleClosePatch with storage expiry', () => {
  it('a storage-expiry-only failure closes as blocked without touching counters', () => {
    const row = seededRow();
    const patch = buildWorkspaceWatcherCycleClosePatch({
      row,
      cycle: cycle(),
      outcome: 'failure',
      decisionReason: 'reported_failure',
      now,
      delegations: [child('d1', 'failed', EXPIRED), child('d2', 'interrupted', `x: ${EXPIRED}`)],
    });
    assert.deepEqual(patch.failures, { [TODO]: 1 });
    assert.deepEqual(patch.blockedReasonStreak, row.blockedReasonStreak);
    assert.deepEqual(patch.infraStreaks, row.infraStreaks);
    assert.equal(patch.infraBackoffUntil, undefined);
    assert.equal(patch.blockedBackoff[TODO].count, 1);
    assert.ok(Date.parse(patch.blockedBackoff[TODO].until) > now);
    assert.equal(patch.backoffUntil, String(row.backoffUntil || ''));
    assert.equal(patch.lastBlocked?.todoId, TODO);
    assert.equal(patch.lastBlocked?.reasonCode, 'env_infra');
    const entry = (patch.cycleChats || []).find((item) => item.cycleId === 'cycle-1');
    assert.ok(entry, 'the close is recorded in cycleChats');
    assert.equal(entry.outcome, 'blocked');
    assert.equal(entry.closeReason, WORKSPACE_WATCHER_STORAGE_EXPIRY_CLOSE_REASON);
  });

  it('a failed delegation_ack call alone (process-local log) also qualifies', () => {
    recordDelegationToolFailure({
      chatId: CHAT,
      tool: 'delegation_ack',
      error: Object.assign(new Error(`delegation_ack: ${EXPIRED} on all 3 attempts`), { infraCause: 'storage_queue_expired' }),
    });
    const row = seededRow();
    const patch = buildWorkspaceWatcherCycleClosePatch({ row, cycle: cycle(), outcome: 'failure', now, delegations: [] });
    assert.deepEqual(patch.failures, { [TODO]: 1 });
    assert.equal(patch.blockedBackoff[TODO].count, 1);
  });

  it('never escalates the blocked-reason streak', () => {
    /** @type {any[]} */
    const escalations = [];
    const row = normalizeWorkspaceWatcherRow({
      ...seededRow(),
      blockedReasonStreak: { [TODO]: { code: 'needs_human', count: 5, since: new Date(now - 3_600_000).toISOString() } },
    });
    buildWorkspaceWatcherCycleClosePatch({
      row,
      cycle: cycle(),
      outcome: 'failure',
      now,
      delegations: [child('d1', 'failed', EXPIRED)],
      onBlockedEscalation: (e) => { escalations.push(e); },
    });
    assert.deepEqual(escalations, []);
  });

  it('a failure with another cause keeps the ordinary failure path', () => {
    const row = seededRow();
    const patch = buildWorkspaceWatcherCycleClosePatch({
      row,
      cycle: cycle(),
      outcome: 'failure',
      decisionReason: 'reported_failure',
      now,
      delegations: [child('d1', 'failed', EXPIRED), child('d2', 'failed', 'tests failed')],
    });
    assert.equal(patch.failures[TODO], 2);
    assert.equal(patch.blockedBackoff[TODO], undefined);
    assert.ok(patch.backoffUntil);
  });

  it('a failure without any failed child or call keeps the ordinary failure path', () => {
    const patch = buildWorkspaceWatcherCycleClosePatch({ row: seededRow(), cycle: cycle(), outcome: 'failure', now, delegations: [] });
    assert.equal(patch.failures[TODO], 2);
  });

  it('success and blocked closes are unchanged', () => {
    const row = seededRow();
    const delegations = [child('d1', 'failed', EXPIRED)];
    const success = buildWorkspaceWatcherCycleClosePatch({ row, cycle: cycle(), outcome: 'success', now, delegations });
    assert.equal(success.failures[TODO], undefined);
    assert.deepEqual(success.blockedBackoff, {});
    const blocked = buildWorkspaceWatcherCycleClosePatch({ row, cycle: cycle(), outcome: 'blocked', now, delegations });
    assert.equal(blocked.failures[TODO], undefined);
    assert.equal(blocked.blockedBackoff[TODO].count, 1);
  });
});

describe('effective close reported to the caller', () => {
  it('onEffectiveClose names the blocked storage-expiry close', () => {
    /** @type {any[]} */
    const seen = [];
    buildWorkspaceWatcherCycleClosePatch({
      row: seededRow(),
      cycle: cycle(),
      outcome: 'failure',
      decisionReason: 'missing_report',
      now,
      delegations: [child('d1', 'failed', EXPIRED)],
      onEffectiveClose: (effective) => { seen.push(effective); },
    });
    assert.deepEqual(seen, [{ outcome: 'blocked', decisionReason: WORKSPACE_WATCHER_STORAGE_EXPIRY_CLOSE_REASON, storageExpiryClose: true }]);
  });

  it('onEffectiveClose echoes an ordinary close unchanged', () => {
    /** @type {any[]} */
    const seen = [];
    buildWorkspaceWatcherCycleClosePatch({
      row: seededRow(),
      cycle: cycle(),
      outcome: 'failure',
      decisionReason: 'reported_failure',
      now,
      delegations: [child('d1', 'failed', 'tests failed')],
      onEffectiveClose: (effective) => { seen.push(effective); },
    });
    assert.deepEqual(seen, [{ outcome: 'failure', decisionReason: 'reported_failure', storageExpiryClose: false }]);
  });

  it('the cycle metric gets its own blocked reason code, plan-only included', () => {
    assert.ok(WORKSPACE_WATCHER_CYCLE_BLOCKED_REASON_CODES.includes('storage_queue_expired'));
    assert.equal(resolveWorkspaceWatcherCycleBlockedReasonCode({
      closeOutcome: 'blocked', closeReason: WORKSPACE_WATCHER_STORAGE_EXPIRY_CLOSE_REASON,
    }), 'storage_queue_expired');
    assert.equal(resolveWorkspaceWatcherCycleBlockedReasonCode({
      closeOutcome: 'blocked', closeReason: WORKSPACE_WATCHER_STORAGE_EXPIRY_CLOSE_REASON, planOnly: true,
    }), 'storage_queue_expired');
    assert.equal(resolveWorkspaceWatcherCycleBlockedReasonCode({ closeOutcome: 'blocked', closeReason: 'cycle_blocked' }), 'reported_blocked');
  });
});

describe('plan-only storage-expiry close', () => {
  it('releases an unused plan request and arms no blocked backoff', () => {
    const row = normalizeWorkspaceWatcherRow({ ...seededRow(), planRequests: { [TODO]: new Date(now - 60_000).toISOString() } });
    const patch = buildWorkspaceWatcherCycleClosePatch({
      row,
      cycle: cycle({ planOnly: true }),
      outcome: 'failure',
      now,
      delegations: [child('d1', 'failed', EXPIRED)],
      todo: { id: TODO, status: 'doing' },
    });
    const entry = (patch.cycleChats || []).find((item) => item.cycleId === 'cycle-1');
    assert.equal(entry?.outcome, 'blocked');
    assert.deepEqual(patch.planRequests, {});
    assert.equal(patch.blockedBackoff[TODO], undefined);
    assert.deepEqual(patch.failures, { [TODO]: 1 });
  });

  it('keeps a plan request whose draft still waits for a human', () => {
    const row = normalizeWorkspaceWatcherRow({ ...seededRow(), planRequests: { [TODO]: new Date(now - 60_000).toISOString() } });
    const draft = { id: TODO, status: 'doing', plan: { markdown: '# Plan', approvedAt: '' } };
    const patch = buildWorkspaceWatcherCycleClosePatch({
      row,
      cycle: cycle({ planOnly: true }),
      outcome: 'failure',
      now,
      delegations: [child('d1', 'failed', EXPIRED)],
      todo: draft,
      planDraftTodo: draft,
    });
    assert.equal(patch.planRequests, undefined, 'the pending request is left as it was');
  });
});

describe('tool failure log', () => {
  it('a successful call forgets earlier failures of that chat only', () => {
    recordDelegationToolFailure({ chatId: CHAT, tool: 'delegation_start', error: new Error(EXPIRED) });
    recordDelegationToolFailure({ chatId: 'other-chat', tool: 'delegation_start', error: new Error(EXPIRED) });
    clearDelegationToolFailures(CHAT);
    assert.deepEqual(listDelegationToolFailures(CHAT), []);
    assert.equal(listDelegationToolFailures('other-chat').length, 1);
  });

  it('a recovered expiry followed by a real failure without failed child keeps the failure path', () => {
    recordDelegationToolFailure({ chatId: CHAT, tool: 'delegation_start', error: new Error(EXPIRED) });
    // The next start of the same chat succeeded (see runWithDelegationStorageRetry).
    clearDelegationToolFailures(CHAT);
    const patch = buildWorkspaceWatcherCycleClosePatch({ row: seededRow(), cycle: cycle(), outcome: 'failure', now, delegations: [] });
    assert.equal(patch.failures[TODO], 2);
    assert.equal((patch.cycleChats || []).find((item) => item.cycleId === 'cycle-1')?.outcome, 'failure');
  });
});
