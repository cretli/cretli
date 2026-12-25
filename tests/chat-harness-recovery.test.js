import test from 'node:test';
import assert from 'node:assert/strict';
import { cancelSourceResume, recoveryChoices, recoveryReason, syncHarnessRecovery } from '../app_front/features/chat/harnessRecovery.js';
import { encodeNewChatModelChoice } from '../app_front/features/chat/newChatModelOptions.js';

const failure = { type: 'sdkRunFinished', runId: 'r1', status: 'error',
  lastErrorMessage: '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 58h36m21s.' };

test('only terminal provider failures offer a handoff', () => {
  assert.equal(recoveryReason(failure), 'limit');
  for (const lastErrorCode of ['cursor_rate_limit', 'qwen_quota', 'usage_limit_reached']) {
    assert.equal(recoveryReason({ status: 'error', lastErrorCode }), 'limit');
  }
  for (const result of ['HTTP 429', 'Insufficient Balance', 'RESOURCE_EXHAUSTED', 'You’ve hit your usage limit']) {
    assert.equal(recoveryReason({ status: 'run_failed', result }), 'limit');
  }
  for (const result of ['model_not_found', 'Model is at capacity', '503 Service Unavailable']) {
    assert.equal(recoveryReason({ status: 'error', result }), 'unavailable');
  }
  for (const status of ['completed', 'cancelled', 'plan_guard_cancelled', '']) {
    assert.equal(recoveryReason({ ...failure, status }), '');
  }
  assert.equal(recoveryReason({ status: 'error', result: 'command failed' }), '');
});

test('one offer per failed run, even after reconnect, cleared on new prompt', () => {
  const chat = {};
  syncHarnessRecovery(chat, failure);
  assert.equal(chat._harnessRecovery.reason, 'limit');
  chat._harnessRecovery.dismissed = true;
  const snapshot = { type: 'hello', lastRunId: 'r1', lastRunStatus: 'error', lastErrorMessage: 'usage limit' };
  syncHarnessRecovery(chat, snapshot);
  assert.equal(chat._harnessRecovery.dismissed, true);
  syncHarnessRecovery(chat, { type: 'sdkPromptStarted' });
  assert.equal(chat._harnessRecovery, null);
  syncHarnessRecovery(chat, { ...failure, replay: true });
  assert.equal(chat._harnessRecovery, null);
  syncHarnessRecovery(chat, snapshot);
  assert.equal(chat._harnessRecovery.reason, 'limit');
  syncHarnessRecovery(chat, { status: 'completed' });
  assert.equal(chat._harnessRecovery, null);
  for (const other of [{ delegationParentChatId: 'parent' }, { _sdkServerBusy: true }, { _sdkServerQueuedCount: 1 }]) {
    syncHarnessRecovery(other, failure);
    assert.ok(!other._harnessRecovery);
  }
});

test('only confirmed alternatives, favorites first, without locked or disabled models', () => {
  const harnesses = ['current', 'other', 'preferred', 'checking', 'offline'].map(id =>
    ({ id, ready: id !== 'offline', checking: id === 'checking' }));
  const options = harnesses.map(({ id }) => ({ value: encodeNewChatModelChoice(id, 'm'), favorite: id === 'preferred' }));
  options.push({ value: encodeNewChatModelChoice('other', 'locked'), disabled: true });
  assert.deepEqual(recoveryChoices({ harnesses, options }, 'current'), [options[2], options[1]]);
});

test('cancel only this chat’s pending resume and fail closed on a scheduler race', async () => {
  const pause = { id: 'one', subjectId: 'source', subjectType: 'chat', state: 'armed' };
  const items = [pause, { ...pause, subjectId: 'other' }, { ...pause, subjectType: 'delegation' }];
  const calls = [];
  const api = {
    getUsageLimitResumeItems: async () => ({ ok: true, items }),
    cancelUsageLimitResume: async id => { calls.push(id); return { ok: true, changed: true, item: { state: 'cancelled' } }; },
  };
  await cancelSourceResume(api, 'source');
  assert.deepEqual(calls, ['one']);
  api.cancelUsageLimitResume = async () => ({ ok: true, changed: false, item: { state: 'resuming' } });
  await assert.rejects(cancelSourceResume(api, 'source'));
  pause.state = 'resuming';
  await assert.rejects(cancelSourceResume(api, 'source'));
});
