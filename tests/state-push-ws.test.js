/**
 * State changes reach a subscribed client over the existing chat-list WebSocket
 * channel, without a polling request:
 *  - agent states        → `agentPresence`
 *  - notification count  → `notificationsChanged`
 *  - todo changes        → `todosChanged`
 *  - chat list / history → `chatsChanged` and `chatHistoryRevisions`
 * plus the client side of `chatHistoryRevisions`: a push-only pass that sends no
 * agent-states / history-revisions HTTP, and the ordering rule (a WS frame that
 * arrived during an HTTP revisions request beats its older answer).
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  subscribeChatListUpdates,
  broadcastChatListChanged,
  broadcastTodoReviewChanged,
  broadcastChatHistoryRevisions,
  __clearChatListUpdateClientsForTest,
} from '../lib/chat-list-updates.js';
import { broadcastNotificationsChanged } from '../lib/notifications/notification-live.ts';
import {
  initAgentPresenceBus,
  scheduleAgentPresenceRefresh,
  flushAgentPresenceNow,
  __setPresenceSummarizeForTest,
  __setWatcherPresenceForTest,
  __resetAgentPresenceBusForTest,
} from '../lib/agent-presence-bus.js';
import { __resetAgentPresenceHooksForTest } from '../lib/agent-presence-hooks.js';
import {
  bumpChatHistoryRevision,
  clearChatHasPendingDelegation,
  clearChatHistoryRevision,
  markChatHasPendingDelegation,
} from '../lib/persist/chat-history-revisions.js';
import { createHistoryRevisionPusher } from '../lib/ws/history-revision-push.js';

function socket() {
  const messages = [];
  return Object.assign(new EventEmitter(), {
    readyState: 1,
    bufferedAmount: 0,
    messages,
    send: (payload) => messages.push(JSON.parse(payload)),
  });
}

// --- server: one socket receives every kind of change ---------------------------
__resetAgentPresenceHooksForTest();
__resetAgentPresenceBusForTest();
__clearChatListUpdateClientsForTest();
initAgentPresenceBus();
__setPresenceSummarizeForTest(() => ({}));
__setWatcherPresenceForTest(() => []);

const session = socket();
const widget = socket();
subscribeChatListUpdates(session, { kind: 'session' });
subscribeChatListUpdates(widget, { kind: 'widget', chatIds: ['chat-a'] });
session.messages.length = 0;
widget.messages.length = 0;

// 1. agent states
__setPresenceSummarizeForTest(() => ({
  'chat-a': { state: 'busy', runId: 'r1', delegationId: '', delegationStatus: '', attention: false, waitingAgentCount: 0 },
}));
scheduleAgentPresenceRefresh();
flushAgentPresenceNow();
const presence = session.messages.find((row) => row.type === 'agentPresence');
assert.ok(presence, 'agent state change is pushed');
assert.equal(presence.states['chat-a'].state, 'busy');

// 2. notification counter
broadcastNotificationsChanged({ revision: 7, reason: 'created' });
const notif = session.messages.find((row) => row.type === 'notificationsChanged');
assert.ok(notif, 'notification change is pushed');
assert.equal(notif.revision, 7);

// 3. todo changes
broadcastTodoReviewChanged({ workspaceFolder: '/work/a', todoId: 't-1', reason: 'status' });
const todo = session.messages.find((row) => row.type === 'todosChanged');
assert.ok(todo, 'todo change is pushed');
assert.equal(todo.todoId, 't-1');
assert.equal(widget.messages.some((row) => row.type === 'todosChanged'), false, 'widgets never get todo frames');

// 4a. chat list
broadcastChatListChanged({ reason: 'title', chatId: 'chat-a', title: 'New' });
const list = session.messages.find((row) => row.type === 'chatsChanged');
assert.ok(list, 'chat list change is pushed');
assert.equal(list.title, 'New');

// 4b. history revisions through the sweeper, reading the real in-memory index
clearChatHistoryRevision('chat-a');
clearChatHistoryRevision('chat-b');
const pusher = createHistoryRevisionPusher();
bumpChatHistoryRevision('chat-a', 1);
assert.deepEqual(pusher.sweep(), { changed: 0, sent: 0 }, 'first sweep records the baseline only');
bumpChatHistoryRevision('chat-a', 4);
bumpChatHistoryRevision('chat-b', 2);
const swept = pusher.sweep();
assert.equal(swept.changed, 2);
const revFrame = session.messages.filter((row) => row.type === 'chatHistoryRevisions').at(-1);
assert.ok(revFrame, 'history head change is pushed');
assert.equal(revFrame.revisions['chat-a'].headSeq, 4);
assert.equal(revFrame.revisions['chat-b'].headSeq, 2);
const widgetRev = widget.messages.filter((row) => row.type === 'chatHistoryRevisions').at(-1);
assert.deepEqual(Object.keys(widgetRev.revisions), ['chat-a'], 'widget sees only its allowlisted chats');
assert.deepEqual(pusher.sweep(), { changed: 0, sent: 0 }, 'nothing changed, nothing sent');
markChatHasPendingDelegation('chat-b');
markChatHasPendingDelegation('chat-b');
assert.equal(pusher.sweep().changed, 1, 'a pending delegation is a change');
assert.equal(session.messages.at(-1).revisions['chat-b'].hasPendingDelegation, true);
markChatHasPendingDelegation('chat-b');
assert.equal(pusher.sweep().changed, 0, 'repeating the mark is not');
clearChatHasPendingDelegation('chat-b');
bumpChatHistoryRevision('chat-gone', 1);
clearChatHistoryRevision('chat-gone');
assert.equal(pusher.sweep().changed, 1, 'a chat deleted meanwhile is left out');
// No subscriber: the sweep does no work and drops the baseline.
__clearChatListUpdateClientsForTest();
bumpChatHistoryRevision('chat-a', 5);
assert.deepEqual(pusher.sweep(), { changed: 0, sent: 0 });
assert.equal(broadcastChatHistoryRevisions({}), 0, 'empty frame is never sent');
clearChatHistoryRevision('chat-a');
clearChatHistoryRevision('chat-b');
__resetAgentPresenceBusForTest();

// --- client: socket routing ----------------------------------------------------
const socketSource = fs.readFileSync(new URL('../app_front/features/chat/transport/socketMessages.js', import.meta.url), 'utf8');
assert.match(socketSource, /msg\.type === 'chatHistoryRevisions'[\s\S]{0,300}dispatchEvent\(new CustomEvent\('cretli:chat-history-revisions', \{ detail: msg \}\)\)/);
const pollSource = fs.readFileSync(new URL('../app_front/features/chat/chatHistorySyncPoll.js', import.meta.url), 'utf8');
assert.match(pollSource, /\['cretli:chat-history-revisions', onRevisions\]/, 'the poll module consumes the frame event');

// --- client: push-only pass sends no polling request ---------------------------
// Imported before the DOM stub: lit-html probes `document` at load time.
const poll = await import('../app_front/features/chat/chatHistorySyncPoll.js');
/** @type {string[]} */
const requested = [];
globalThis.document = {
  hidden: false,
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {},
  querySelectorAll: () => [],
  getElementById: () => null,
};
globalThis.fetch = async (url) => {
  requested.push(String(url));
  return new Response(JSON.stringify({ ok: true, histories: {}, revisions: {}, states: {} }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
};

const chats = [{ id: 'chat-a', cursorSessionId: 's-a', title: 'A' }];
/** @type {Array<{ id: string, reason?: string }>} */
const resumeSyncs = [];
poll.initChatHistorySyncPoll({
  getChats: () => chats,
  getActiveChatId: () => 'chat-a',
  syncSdkHistoryOnResume: async (chat, context) => {
    resumeSyncs.push({ id: chat.id, reason: context?.reason });
    return { status: 'success' };
  },
  appLogger: { log() {} },
  hasOpenHarnessWs: () => true,
});
assert.equal(poll.applyChatHistoryRevisionsFrame({ 'chat-a': { headSeq: 3, revision: 3 } }), 1);
assert.equal(poll.applyChatHistoryRevisionsFrame({ 'chat-a': { headSeq: 3, revision: 3 } }), 0, 'duplicate frame from another socket is dropped');
await new Promise((resolve) => setTimeout(resolve, 50));
assert.equal(requested.some((url) => url.includes('history-revisions')), false, 'push pass sends no revisions poll');
assert.equal(requested.some((url) => url.includes('agent-states')), false, 'push pass sends no agent-states poll');
assert.deepEqual(resumeSyncs, [{ id: 'chat-a', reason: 'cross_device_poll' }], 'the pushed head drives the history pull of that chat');
poll.stopChatHistorySyncPoll();

// --- ordering: a WS frame during an HTTP request beats the older answer ---------
const pushed = new Map([
  ['late', { entry: { headSeq: 9, revision: 9, hasPendingDelegation: false }, at: 2000 }],
  ['old', { entry: { headSeq: 2, revision: 2, hasPendingDelegation: false }, at: 500 }],
  ['ahead', { entry: { headSeq: 8, revision: 8, hasPendingDelegation: true }, at: 500 }],
]);
const merged = poll.mergePushedRevisions({
  late: { headSeq: 5, revision: 5 },
  old: { headSeq: 4, revision: 4 },
  ahead: { headSeq: 6, revision: 6 },
}, pushed, 1000);
assert.equal(merged.late.headSeq, 9, 'frame received after the request left wins');
assert.equal(merged.old.headSeq, 4, 'older frame does not roll back a newer HTTP head');
assert.equal(merged.ahead.headSeq, 8, 'a pushed head ahead of HTTP is kept');
assert.equal(merged.ahead.hasPendingDelegation, true);
const onlyPushed = poll.mergePushedRevisions({}, pushed, 1000);
assert.deepEqual(Object.keys(onlyPushed), ['late'], 'chats missing from HTTP take only frames newer than the request');
// A frame that arrived after the request left but carries an older head than the
// answer (the HTTP read saw a later write) must not move the head backwards.
const regress = poll.mergePushedRevisions(
  { stale: { headSeq: 7, revision: 7 } },
  new Map([['stale', { entry: { headSeq: 6, revision: 6, hasPendingDelegation: false }, at: 2000 }]]),
  1000,
);
assert.equal(regress.stale.headSeq, 7, 'newer HTTP head is kept');

// --- push ids outside the monitored set are parked, not dropped -----------------
{
  const pushMod = await import('../app_front/features/chat/chatHistoryPushRevisions.js');
  pushMod.clearPushedRevisions();
  pushMod.recordPushedRevisions({ x: { headSeq: 1, revision: 1 } });
  assert.deepEqual(pushMod.takePendingPushIds(), ['x']);
  pushMod.parkPushIds(['x']);
  assert.equal(pushMod.hasPendingPushIds(), false, 'parked ids do not schedule a pass on their own');
  pushMod.recordPushedRevisions({ y: { headSeq: 1, revision: 1 } });
  assert.deepEqual(pushMod.takePendingPushIds().sort(), ['x', 'y'], 'parked ids ride along with the next pass');
  assert.deepEqual(pushMod.takePendingPushIds(), []);
  pushMod.clearPushedRevisions();
}
{
  // Real pass: a pushed chat that is not monitored is parked and handled once monitored.
  const parkChats = [
    { id: 'chat-a', cursorSessionId: 's-a', title: 'A' },
    { id: 'chat-cold', cursorSessionId: 's-c', title: 'C', archivedAt: '2020-01-01T00:00:00.000Z' },
  ];
  poll.initChatHistorySyncPoll({
    getChats: () => parkChats,
    getActiveChatId: () => 'chat-a',
    syncSdkHistoryOnResume: async () => ({ status: 'success' }),
    appLogger: { log() {} },
    hasOpenHarnessWs: () => true,
  });
  poll.applyChatHistoryRevisionsFrame({ 'chat-cold': { headSeq: 2, revision: 2 } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const pushMod = await import('../app_front/features/chat/chatHistoryPushRevisions.js');
  const left = pushMod.takePendingPushIds();
  assert.ok(left.includes('chat-cold'), 'an unmonitored pushed chat stays queued');
  poll.stopChatHistorySyncPoll();
}

// --- redis room bus: an open socket does not stop the HTTP poll -----------------
{
  /** @type {Array<{ fn: () => void, ms: number }>} */
  const pollTimers = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.window = /** @type {any} */ ({
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    location: new URL('http://localhost/'),
  });
  // Capture only the scheduler's fallback delays; request timeouts (10 s / 20 s) and
  // short timers run normally. A captured timer gets an inert handle.
  const schedulerDelays = new Set([1_500, 15_000, 30_000, 60_000, 120_000]);
  globalThis.setTimeout = /** @type {any} */ ((fn, ms, ...args) => {
    if (schedulerDelays.has(Number(ms))) {
      pollTimers.push({ fn, ms: Number(ms) });
      return /** @type {any} */ ({ captured: pollTimers.length });
    }
    return realSetTimeout(fn, ms, ...args);
  });
  try {
    for (const mode of ['local', 'redis']) {
      pollTimers.length = 0;
      requested.length = 0;
      poll.initChatHistorySyncPoll({
        getChats: () => chats,
        getActiveChatId: () => 'chat-a',
        syncSdkHistoryOnResume: async () => ({ status: 'success' }),
        appLogger: { log() {} },
        hasOpenHarnessWs: () => true,
        getSdkRoomBusMode: () => mode,
      });
      await new Promise((resolve) => realSetTimeout(resolve, 30));
      if (mode === 'local') {
        assert.equal(pollTimers.length, 0, 'local bus + open socket: no periodic timer');
      } else {
        assert.equal(pollTimers.length, 1, 'redis bus + open socket: the fallback timer is armed');
        pollTimers.shift().fn();
        await new Promise((resolve) => realSetTimeout(resolve, 30));
        assert.ok(requested.some((url) => url.includes('agent-states')), 'redis bus keeps polling agent-states');
        assert.equal(pollTimers.length, 1, 'the poll re-arms');
        assert.equal(pollTimers[0].ms, 15_000, 'at the base cadence');
        pollTimers.shift().fn();
        await new Promise((resolve) => realSetTimeout(resolve, 30));
        assert.equal(pollTimers[0].ms, 15_000, 'without backoff');
      }
      poll.stopChatHistorySyncPoll();
    }
  } finally {
    globalThis.setTimeout = realSetTimeout;
    delete globalThis.window;
  }
}

// --- conditional GET: a 304 answers the entry whose validator was sent ----------
{
  const runtime = await import('../app_front/core/api/runtime.js');
  runtime.clearConditionalGetCache();
  const sent = { etag: '"v1"', text: JSON.stringify({ ok: true, items: [1] }) };
  const notModified = new Response(null, { status: 304 });
  assert.deepEqual(await runtime.readConditionalJson('/api/x', notModified, sent), { ok: true, items: [1] },
    'a 304 after the cache dropped the URL in flight still resolves');
  await assert.rejects(runtime.readConditionalJson('/api/x', new Response(null, { status: 304 })));
}

console.log('state-push-ws.test.js OK');
