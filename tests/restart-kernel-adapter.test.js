import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { registerKernelChatRunAdapter } from '../lib/chat-run/kernel-adapter.ts';
import { getChatRunAdapter, markPlannedRestartChatRuns, unregisterChatRunAdapter } from '../lib/chat-run-service.js';
import { createCodexSteering } from '../lib/codex/codex-steer.ts';
import { runFastRestart } from '../lib/restart-fast.js';
import { createClaudePromptRunner } from '../lib/claude/claude-agent-ws.ts';

const room = {
  chatId: 'chat', busy: true, currentRun: { id: 'run-1' }, cancelled: false,
  cancelCurrentRun: async () => 'forced',
  steerPrompt: async () => {},
};
const rooms = new Map([['session', room]]);
registerKernelChatRunAdapter({ transport: 'claude', rooms, ensureRoom: async () => ({ room, chat: {} }) });
try {
  const adapter = getChatRunAdapter('claude');
  const chat = { cursorSessionId: 'session' };
  assert.equal(await adapter.interruptForRestart({ chat, runId: 'run-1' }), 'forced');
  assert.equal(room.cancelled, false, 'restart cancellation must not record a user stop');
  room.cancelCurrentRun = async () => 'clean';
  assert.equal(await adapter.interruptForRestart({ chat, runId: 'run-1' }), 'clean');

  let releaseCancel;
  const pendingCancel = new Promise((resolve) => { releaseCancel = resolve; });
  room.cancelCurrentRun = () => pendingCancel;
  const inFlight = adapter.interruptForRestart({ chat, runId: 'run-1' });
  assert.equal(room._internalRecoveryCancel, false, 'a pending SDK interrupt cannot hide a later user stop');
  releaseCancel('clean');
  assert.equal(await inFlight, 'clean');

  let closed = 0;
  room._activeTurnRunId = 'run-1';
  room._activeQuery = { interrupt: async () => { throw new Error('SDK interrupt rejected'); }, close: () => { closed += 1; } };
  room._abortController = new AbortController();
  room.cancelCurrentRun = createClaudePromptRunner({ room }).cancelCurrentRun;
  assert.equal(await adapter.interruptForRestart({ chat, runId: 'run-1' }), 'forced');
  assert.equal(closed, 1, 'Claude adapter propagates the actual SDK fallback outcome');
  room.cancelled = false;

  const signal = AbortSignal.abort();
  room.currentRun.id = 'run-2';
  let effects = 0;
  room.cancelCurrentRun = async () => { effects += 1; return 'clean'; };
  room.steerPrompt = async () => { effects += 1; };
  assert.equal(await adapter.interruptForRestart({ chat, runId: 'run-1', signal }), 'failed');
  await assert.rejects(() => adapter.steerLiveRun({ chat, text: 'notice', runId: 'run-1', signal }), /no_steerable_run/);
  assert.equal(effects, 0, 'abandoned operations cannot touch the next run');

  let releaseLate;
  const delayed = new Promise((resolve) => { releaseLate = resolve; });
  let lateCompleted;
  const completed = new Promise((resolve) => { lateCompleted = resolve; });
  let clock = 0;
  room.currentRun.id = 'run-3';
  const restarted = await runFastRestart({
    now: () => clock, sleep: async (ms) => { clock += ms; },
    listAgents: () => [{ chatId: 'chat', harness: 'claude', sessionId: 'session', runId: 'run-3', busy: true, canSteer: false }],
    steer: async () => {}, getWatcherPaused: () => true, setWatcherPaused: () => {},
    writeRecord: () => {}, triggerRestart: () => {}, interruptTimeoutMs: 20,
    interrupt: async (_agent, signal) => {
      await delayed;
      const result = await adapter.interruptForRestart({ chat, runId: 'run-3', signal });
      lateCompleted(result);
      return result;
    },
  });
  assert.equal(restarted.interruptErrors[0].error, 'restart_interrupt_timeout');
  room.currentRun.id = 'run-4';
  releaseLate();
  assert.equal(await completed, 'failed');
  assert.equal(effects, 0, 'a late operation cannot cancel a later run');

  markPlannedRestartChatRuns([{ chatId: 'chat', harness: 'claude', sessionId: 'session', runId: 'run-1', state: 'pending', unfinished: true }]);
  assert.equal(room.cancelled, false, 'old planned run cannot mask a new run error');
  markPlannedRestartChatRuns([{ chatId: 'chat', harness: 'claude', sessionId: 'session', runId: 'run-4', state: 'pending', unfinished: true }]);
  assert.equal(room.cancelled, true, 'only a durable planned run suppresses shutdown errors');
} finally {
  unregisterChatRunAdapter('claude');
}

// A late Codex steer reply cannot queue a follow-up after the timeout or a run change.
{
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const queued = [];
  const codexRoom = { busy: true, currentRun: { id: 'old' }, _appServer: { turnId: 'turn-old', steer: () => pending } };
  const steering = createCodexSteering({ room: codexRoom, enqueue: (text) => queued.push(text), delivered: () => {}, broadcast: () => {} });
  const controller = new AbortController();
  const late = steering.steer('restart notice', undefined, '', null, controller.signal);
  controller.abort();
  codexRoom.currentRun.id = 'new';
  release({ turnId: 'turn-old' });
  await late;
  assert.deepEqual(queued, []);
}
console.log('restart-kernel-adapter tests passed');
