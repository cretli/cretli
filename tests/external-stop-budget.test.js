import assert from 'node:assert/strict';
import test from 'node:test';
import { runExternalStop, runBeforeDeadline, EXTERNAL_STOP_TOTAL_MS, EXTERNAL_STOP_PREPARE_MS } from '../lib/external-stop-budget.js';
import { runFastRestart } from '../lib/restart-fast.js';
import { budgetMs } from './helpers/time-budget.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('delayed steer, hung interrupt and slow flush share one deadline', { timeout: 5000 }, async () => {
  const startedAt = Date.now();
  const events = [];
  let recordWritten = false;
  let aborted = false;
  await assert.rejects(runExternalStop({
    totalMs: 260, prepareMs: 140, exitReserveMs: 10,
    wasPrepared: () => recordWritten,
    prepare: ({ deadlineAt }) => runFastRestart({
      deadlineAt, graceMs: 20_000,
      getWatcherPaused: () => true,
      setWatcherPaused: () => {},
      listAgents: () => [{ chatId: 'a', harness: 'claude', sessionId: 's', busy: true, canSteer: true }],
      writeRecord: () => { recordWritten = true; events.push('record'); },
      steer: async () => { events.push('steer'); await sleep(45); },
      interrupt: (_agent, signal) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
      }),
      triggerRestart: () => {},
    }),
    onPreparationError: () => events.push('prepare-failed'),
    shutdown: async ({ deadlineAt, prepared }) => {
      assert.equal(prepared, true);
      events.push('flush');
      await runBeforeDeadline(() => sleep(200), deadlineAt, 'flush_deadline');
    },
  }), /external_stop_shutdown_deadline|flush_deadline/);
  assert.ok(aborted, 'the hung interrupt receives its abort signal');
  assert.deepEqual(events.slice(0, 2), ['record', 'steer']);
  assert.ok(events.includes('flush'));
  assert.ok(Date.now() - startedAt < budgetMs(400), 'all phases finish below the shared deadline plus timer tolerance');
  assert.ok(EXTERNAL_STOP_PREPARE_MS < EXTERNAL_STOP_TOTAL_MS);
});
