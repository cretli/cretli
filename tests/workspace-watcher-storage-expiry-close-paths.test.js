/**
 * Storage-expiry close through the real `report` and `reconcile` paths: the
 * effective close (`blocked` + `storage_queue_expired`) drives the cycle
 * metric, the pinned-chat notice and the "Failures increased" notification,
 * not the requested `failure`.
 */
import './helpers/isolated-data-dir.js';
import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addTodo, updateTodo, getTodoById } from '../lib/persist/todos-legacy-adapter.js';
import {
  acquireWorkspaceWatcherLease,
  getWorkspaceWatcher,
  mutateWorkspaceWatcherRow,
  upsertWorkspaceWatcher,
} from '../lib/persist/workspace-watchers-persist.js';
import {
  getWorkspaceWatcherCycleMetric,
  resetWorkspaceWatcherCycleMetricsPersistence,
} from '../lib/persist/workspace-watcher-cycle-metrics-persist.js';
import { reconcileWorkspaceWatcherCycle, reportWorkspaceWatcherCycle } from '../lib/workspace-watcher-cycle.js';
import { reconcileWorkspaceWatchersOnBoot } from '../lib/workspace-watcher.js';
import { flushWorkspaceWatcherNotices } from '../lib/workspace-watcher-pinned-chat.js';
import { resetDelegationToolFailures } from '../lib/delegation-cycle-classify.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-storage-expiry-paths-'));
const T0 = Math.floor((Date.now() - 60 * 60 * 1000) / 1000) * 1000;
const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
const EXPIRED = 'Could not create the executor chat (Storage request expired in queue).';
const INSTANCE = 'instance-live';
const idleProbe = () => ({ known: true, busy: false, reason: 'idle' });

after(() => {
  resetWorkspaceWatcherCycleMetricsPersistence();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

beforeEach(() => {
  resetDelegationToolFailures();
});

/**
 * @param {string} name
 * @param {{ planOnly?: boolean, planRequest?: boolean }} [options]
 */
function setup(name, options = {}) {
  const dataDir = path.join(tmpRoot, `data-${name}`);
  const cwd = path.join(tmpRoot, `ws-${name}`);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  upsertWorkspaceWatcher(cwd, {
    mode: 'autopilot',
    policy: { maxParallel: 1, cooldownMs: 0, maxCyclesPerDay: 50, requirePlanApproval: false },
  }, { dataDir });
  const chatId = `orch-${name}`;
  const cycleId = `cycle-${name}`;
  const todo = addTodo(dataDir, cwd, { title: `leaf ${name}`, status: 'ready' }).item;
  updateTodo(dataDir, cwd, todo.id, {
    status: 'doing',
    claimedByChatId: chatId,
    expectedUpdatedAt: getTodoById(dataDir, cwd, todo.id).updatedAt,
  });
  mutateWorkspaceWatcherRow(cwd, ({ row }) => ({
    activeCycles: [{
      cycleId,
      todoIds: [todo.id],
      startedAt: iso(T0 - 60_000),
      chatId,
      runId: `run-${name}`,
      phase: 'running',
      planOnly: options.planOnly === true,
      mode: options.planOnly === true ? 'plan' : 'implement',
      instanceId: INSTANCE,
      requestedHarness: 'claude',
      requestedModel: 'sonnet',
      requestedSource: 'policy',
    }],
    failures: { [todo.id]: 1 },
    ...(options.planRequest ? { planRequests: { [todo.id]: iso(T0 - 120_000) } } : {}),
    lease: acquireWorkspaceWatcherLease(row, { token: `lease-${name}`, ttlMs: 600_000, now: T0 - 60_000 }).lease,
  }), { dataDir });
  /** @type {Array<{ text: string, meta: Record<string, any> }>} */
  const notices = [];
  /** @type {Array<Record<string, any>>} */
  const notifications = [];
  const failedChild = { id: `deleg-${name}`, parentChatId: chatId, status: 'failed', error: EXPIRED };
  const deps = {
    instanceId: INSTANCE,
    probeChatRunLiveness: idleProbe,
    loadDelegations: () => [failedChild],
    notify: (/** @type {Record<string, any>} */ payload) => { notifications.push(payload); return true; },
    noticeDeps: {
      loadChats: async () => [],
      addChat: async () => ({ id: `pinned-${name}` }),
      appendChatNotice: async (/** @type {string} */ _chatId, /** @type {string} */ text, /** @type {Record<string, any>} */ meta) => {
        notices.push({ text, meta });
        return { ok: true, appended: [{ seq: notices.length }] };
      },
    },
  };
  return { dataDir, cwd, chatId, cycleId, todo, deps, notices, notifications };
}

describe('storage-expiry close through reportWorkspaceWatcherCycle', () => {
  it('a reported failure closes as blocked: metric, notice and counters follow the effective close', async () => {
    const ctx = setup('report');
    const result = await reportWorkspaceWatcherCycle({
      workspaceFolder: ctx.cwd,
      dataDir: ctx.dataDir,
      now: T0,
      sourceChatId: ctx.chatId,
      outcome: 'failure',
      todoIds: [ctx.todo.id],
      cycleId: ctx.cycleId,
      reportId: ctx.cycleId,
      message: 'delegation_start kept failing',
      deps: ctx.deps,
    });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.closed, true);
    await flushWorkspaceWatcherNotices();

    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.failures[ctx.todo.id], 1, 'the failure counter is unchanged');
    assert.equal(row.cycleChats[0].outcome, 'blocked');
    assert.equal(row.blockedBackoff[ctx.todo.id]?.count, 1);

    const metric = getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir });
    assert.equal(metric.closeOutcome, 'blocked', 'the metric records the effective outcome');
    assert.equal(metric.closeReason, 'storage_queue_expired');
    assert.equal(metric.blockedReasonCode, 'storage_queue_expired');
    assert.equal(metric.reportedOutcome, 'failure', 'the model claim stays visible');

    const closeNotice = ctx.notices.find((entry) => entry.meta.cycleId === ctx.cycleId);
    assert.ok(closeNotice, 'a close notice was appended');
    assert.equal(closeNotice.meta.action, 'cycle_blocked');
    assert.equal(closeNotice.meta.level, 'warn');
    assert.match(closeNotice.text, /closed as blocked: storage_queue_expired/);
    assert.ok(!ctx.notices.some((entry) => entry.meta.action === 'cycle_failure'));
  });

  it('a reported failure without storage evidence still emits cycle_failure at error level', async () => {
    const ctx = setup('report-real');
    const result = await reportWorkspaceWatcherCycle({
      workspaceFolder: ctx.cwd,
      dataDir: ctx.dataDir,
      now: T0,
      sourceChatId: ctx.chatId,
      outcome: 'failure',
      todoIds: [ctx.todo.id],
      cycleId: ctx.cycleId,
      reportId: ctx.cycleId,
      deps: { ...ctx.deps, loadDelegations: () => [] },
    });
    assert.equal(result.closed, true, result.reason);
    await flushWorkspaceWatcherNotices();
    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.failures[ctx.todo.id], 2);
    assert.equal(getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir }).closeOutcome, 'failure');
    const closeNotice = ctx.notices.find((entry) => entry.meta.cycleId === ctx.cycleId);
    assert.equal(closeNotice?.meta.action, 'cycle_failure');
    assert.equal(closeNotice?.meta.level, 'error');
  });
});

describe('storage-expiry close through reconcileWorkspaceWatcherCycle', () => {
  it('a missing-report close with only expired children is blocked, without "Failures increased"', async () => {
    const ctx = setup('reconcile');
    const result = await reconcileWorkspaceWatcherCycle({
      workspaceFolder: ctx.cwd,
      dataDir: ctx.dataDir,
      now: T0,
      deps: ctx.deps,
    });
    assert.equal(result.closed, true, result.reason);
    await flushWorkspaceWatcherNotices();

    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.activeCycles.length, 0);
    assert.equal(row.failures[ctx.todo.id], 1, 'the failure counter is unchanged');
    assert.equal(row.cycleChats[0].outcome, 'blocked');

    const metric = getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir });
    assert.equal(metric.closeOutcome, 'blocked');
    assert.equal(metric.closeReason, 'storage_queue_expired');
    assert.equal(metric.blockedReasonCode, 'storage_queue_expired');

    assert.deepEqual(ctx.notifications, [], 'no "Failures increased" notification');
    const closeNotice = ctx.notices.find((entry) => entry.meta.cycleId === ctx.cycleId);
    assert.equal(closeNotice?.meta.action, 'cycle_stop');
    assert.equal(closeNotice?.meta.level, 'info');
    assert.match(closeNotice?.text || '', /storage_queue_expired/);
  });

  it('the same close without storage evidence keeps the failure notification', async () => {
    const ctx = setup('reconcile-real');
    const result = await reconcileWorkspaceWatcherCycle({
      workspaceFolder: ctx.cwd,
      dataDir: ctx.dataDir,
      now: T0,
      deps: { ...ctx.deps, loadDelegations: () => [] },
    });
    assert.equal(result.closed, true, result.reason);
    await flushWorkspaceWatcherNotices();
    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.failures[ctx.todo.id], 2);
    assert.equal(getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir }).closeOutcome, 'failure');
    assert.equal(ctx.notifications.length, 1);
    assert.match(ctx.notifications[0].body, /Failures increased/);
    assert.equal(ctx.notices.find((entry) => entry.meta.cycleId === ctx.cycleId)?.meta.action, 'cycle_failure');
  });

  it('a plan-only cycle releases its plan request and arms no blocked backoff', async () => {
    const ctx = setup('reconcile-plan', { planOnly: true, planRequest: true });
    const result = await reconcileWorkspaceWatcherCycle({
      workspaceFolder: ctx.cwd,
      dataDir: ctx.dataDir,
      now: T0,
      deps: ctx.deps,
    });
    assert.equal(result.closed, true, result.reason);
    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.cycleChats[0].outcome, 'blocked');
    assert.equal(row.planRequests?.[ctx.todo.id], undefined, 'the unused plan request is released');
    assert.equal(row.blockedBackoff?.[ctx.todo.id], undefined, 'a plan-only close is exempt from the blocked backoff');
    assert.equal(row.failures[ctx.todo.id], 1);
    assert.equal(getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir }).blockedReasonCode, 'storage_queue_expired');
  });
});

describe('storage-expiry close through reconcileWorkspaceWatchersOnBoot', () => {
  it('a live-instance cycle without a report and with only expired children closes as blocked', async () => {
    const ctx = setup('boot');
    await reconcileWorkspaceWatchersOnBoot({
      dataDir: ctx.dataDir,
      now: T0,
      instanceId: INSTANCE,
      probeChatRunLiveness: idleProbe,
      loadDelegations: ctx.deps.loadDelegations,
      scoutArchiveDeps: {},
      orchestratorArchiveDeps: {},
    });
    const row = getWorkspaceWatcher(ctx.cwd, { dataDir: ctx.dataDir });
    assert.equal(row.activeCycles.length, 0);
    assert.equal(row.failures[ctx.todo.id], 1, 'the failure counter is unchanged');
    assert.equal(row.cycleChats[0].outcome, 'blocked');
    const metric = getWorkspaceWatcherCycleMetric(ctx.cycleId, { dataDir: ctx.dataDir });
    assert.equal(metric.closeOutcome, 'blocked');
    assert.equal(metric.closeReason, 'storage_queue_expired');
    assert.equal(metric.blockedReasonCode, 'storage_queue_expired');
  });
});
