import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDecisionAnswerPrompt, consumeQueuedHumanAnswer, formatDecisionAnswerShort, wakeChatWithDecisionAnswer, wakeChatWithHumanAnswer } from '../lib/decisions/decision-chat-wake.js';

const card = { id: 'd-1', kind: 'question', title: 'Desktop: H.264 mode', question: 'Which stream format?' };
const option = { id: 'jpeg', label: 'Keep JPEG', effect: 'No new dependency' };

function deps(overrides = {}) {
  const calls = { start: [], enqueue: [] };
  return {
    calls,
    deps: {
      getChat: async (id) => ({ id, sdkMode: 'agent' }),
      isClosedCycleChat: () => false,
      findQueued: () => null,
      startChatRun: async (input) => { calls.start.push(input); return { accepted: true, runId: 'run-1' }; },
      enqueueMailboxMessage: async (input) => { calls.enqueue.push(input); return { ok: true, message: { status: 'queued' } }; },
      ...overrides,
    },
  };
}

test('prompt names the question, the chosen option and the free-text answer', () => {
  const prompt = buildDecisionAnswerPrompt(card, { optionId: '__other__', option: null, text: 'Do JPEG and FFmpeg' });
  assert.match(prompt, /^\[DECISION ANSWER\]/);
  assert.match(prompt, /Which stream format\?/);
  assert.match(prompt, /Free-text answer/);
  assert.match(prompt, /Do JPEG and FFmpeg/);
  assert.equal(formatDecisionAnswerShort({ optionId: 'jpeg', option, text: '' }), 'Keep JPEG');
  assert.equal(formatDecisionAnswerShort({ optionId: '__other__', option: null, text: 'Both' }), 'Both');
});

test('an idle chat gets a new run with a decision origin', async () => {
  const { calls, deps: d } = deps();
  const result = await wakeChatWithDecisionAnswer({ card, chatId: 'chat-1', optionId: 'jpeg', option, deps: d });
  assert.deepEqual(result, { ok: true, delivery: 'started_run', runId: 'run-1' });
  assert.equal(calls.start.length, 1);
  assert.deepEqual(calls.start[0].origin, { kind: 'system', subtype: 'decision' });
  assert.equal(calls.start[0].requestId, 'decision:d-1');
  assert.equal(calls.start[0].displayText, 'Keep JPEG');
  assert.equal(calls.enqueue.length, 0);
});

test('a busy chat queues the answer in the mailbox for the idle drain', async () => {
  const { calls, deps: d } = deps({
    startChatRun: async () => { throw Object.assign(new Error('busy'), { code: 'recipient_busy' }); },
  });
  const result = await wakeChatWithDecisionAnswer({ card, chatId: 'chat-1', optionId: 'jpeg', option, deps: d });
  assert.deepEqual(result, { ok: true, delivery: 'queued' });
  assert.equal(calls.enqueue[0].kind, 'decision');
  assert.equal(calls.enqueue[0].idempotencyKey, 'decision:d-1');
  assert.equal(calls.enqueue[0].displayText, 'Keep JPEG');
  assert.equal(calls.enqueue[0].subtype, 'decision');
  assert.match(calls.enqueue[0].body, /^\[DECISION ANSWER\]/);
});

test('a queued wake-up can be marked consumed when the active turn already read the answer', async () => {
  const consumed = [];
  const ok = await consumeQueuedHumanAnswer({
    requestId: 'decision:d-1',
    chatId: 'chat-1',
    deps: {
      findQueued: (key) => (key === 'decision:d-1' ? { id: 'm-1', status: 'queued', toChatId: 'chat-1' } : null),
      consumeQueued: async (arg) => { consumed.push(arg); return { status: 'delivered', delivery: 'skipped_already_delivered' }; },
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(consumed, [{ idempotencyKey: 'decision:d-1', toChatId: 'chat-1' }]);

  const alreadyDelivered = await consumeQueuedHumanAnswer({
    requestId: 'decision:d-1',
    chatId: 'chat-1',
    deps: {
      findQueued: () => ({ id: 'm-1', status: 'delivered', toChatId: 'chat-1' }),
      consumeQueued: async () => { throw new Error('must not consume delivered row'); },
    },
  });
  assert.equal(alreadyDelivered, false);
});

test('a progress note for a busy chat is dropped, not queued', async () => {
  const { calls, deps: d } = deps({
    startChatRun: async () => { throw Object.assign(new Error('busy'), { code: 'recipient_busy' }); },
  });
  const result = await wakeChatWithHumanAnswer({
    chatId: 'chat-1', requestId: 'play:1:approved', prompt: 'p', displayText: 'd', queueWhenBusy: false, deps: d,
  });
  assert.deepEqual(result, { ok: true, delivery: 'skipped_busy' });
  assert.equal(calls.enqueue.length, 0);
});

test('a replayed answer already in the mailbox never starts a second run', async () => {
  const { calls, deps: d } = deps({ findQueued: () => ({ id: 'm-1' }) });
  await wakeChatWithDecisionAnswer({ card, chatId: 'chat-1', optionId: 'jpeg', option, deps: d });
  assert.equal(calls.start.length, 0);
  assert.equal(calls.enqueue.length, 1);
});

test('a closed cycle chat or a missing adapter is not woken', async () => {
  const closed = deps({ isClosedCycleChat: () => true });
  assert.equal((await wakeChatWithDecisionAnswer({ card, chatId: 'c', optionId: 'jpeg', option, deps: closed.deps })).ok, false);
  assert.equal(closed.calls.start.length, 0);
  const noAdapter = deps({ startChatRun: async () => { throw Object.assign(new Error('x'), { code: 'adapter_unavailable' }); } });
  const result = await wakeChatWithDecisionAnswer({ card, chatId: 'c', optionId: 'jpeg', option, deps: noAdapter.deps });
  assert.equal(result.ok, false);
  assert.equal(noAdapter.calls.enqueue.length, 0);
});
