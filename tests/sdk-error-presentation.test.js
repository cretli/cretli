import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { createSocketMessageHandler } from '../app_front/features/chat/transport/socketMessages.js';
import { maybeRecoverMissedSdkRunOutcome } from '../app_front/features/chat/sdkRunOutcomeRecovery.js';

const capacity = 'Selected model is at capacity. Please try a different model.';
const finished = { type: 'sdkRunFinished', status: 'error', result: capacity, lastErrorCode: 'cursor_model_capacity', lastErrorMessage: capacity };
const error = { type: 'sdkError', code: 'cursor_model_capacity', message: capacity };
for (const frames of [[finished, error], [error, finished]]) {
  const shown = [];
  const failures = [];
  const chat = { id: 'dedup-test', _sdkRichView: {
    appendRunFinished() {}, appendError(text) { shown.push(text); },
    appendMetaNotice(text) { shown.push(text); }, onStreamReset() {},
  } };
  const handler = createSocketMessageHandler(chat, {}, {
    shouldHandleSdkRunFinished: () => true, readSdkViewOrderMeta: () => ({}),
    appLogger: { log(...args) { if (args[1] === 'socket message handler failed') failures.push(args); } },
    setAgentState() {}, flushSdkStructuredHistoryNow() {},
  });
  for (const frame of frames) handler({ parsed: frame });
  assert.deepEqual(failures, []);
  assert.deepEqual(shown, [capacity], 'completion and error frames show one red error in either order');
  // A new run may fail with exactly the same text and still deserves its own error.
  chat._lastShownSdkErrorText = '';
  handler({ parsed: error });
  assert.deepEqual(shown, [capacity, capacity]);
}

for (const recoverFirst of [true, false]) {
  const shown = [];
  const chat = { _sdkRichView: {
    appendRunFinished() {}, appendError(text) { shown.push(text); },
    appendMetaNotice(text) { shown.push(text); },
  } };
  const snapshot = { lastRunId: 'reconnected-run', lastRunStatus: 'error', lastRunResult: capacity, lastErrorCode: 'cursor_model_capacity', lastErrorMessage: capacity };
  const { appendSdkErrorOnce } = await import('../app_front/features/chat/sdkErrorPresentation.js');
  if (recoverFirst) maybeRecoverMissedSdkRunOutcome(chat, snapshot);
  appendSdkErrorOnce(chat, capacity, 'cursor_model_capacity');
  if (!recoverFirst) maybeRecoverMissedSdkRunOutcome(chat, snapshot);
  assert.deepEqual(shown, [capacity], 'reconnect recovery and error delivery also share one failure');
}
console.log('All sdk-error-presentation tests passed.');
