/**
 * `manage` voice tool (client side): spoken-safe management summaries, the operator
 * question round-trip, and the card read-out -> name repeat -> (passphrase) -> resolve
 * flow. A misrecognised or unconfirmed answer must never reach `submitDecision`.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createManageToolHandlers, VOICE_MANAGE_ACTIONS } from '../app_front/features/voice/voiceManageTools.js';
import { getVoiceAction } from '../lib/voice/action-registry.ts';
import { deriveVoicePassphrase, VOICE_DECISION_WINDOW_MS } from '../lib/voice/voice-decision-policy.js';
import {
  buildAwaitingDigest, buildTodoSummary, buildTreeSummary, buildWatcherSummary, extractOperatorReply, matchTreeRoot, toSpokenSafe,
  VOICE_SPOKEN_MAX_CHARS,
} from '../lib/voice/voice-management-speech.js';

const PASSPHRASE = 'zielony most';
const record = await deriveVoicePassphrase(PASSPHRASE, { iterations: 10_000 });

const ID = '0a9cccfb-5ed0-4fed-b0a6-3e6278405f6a';
const NOISY = `Fix in /home/user/www/app/lib/voice/x.js (todo ${ID}, commit 7f8f2b19a) see https://example.com/a and \`npm test\` cretli-ref todo=${ID}`;

test('the registry exposes manage with every action the client handles', () => {
  const action = getVoiceAction('manage');
  assert.ok(action);
  assert.deepEqual(action.properties.action.enum, [...VOICE_MANAGE_ACTIONS]);
  assert.equal('passphrase' in action.properties, false, 'the passphrase is never a tool argument');
});

test('spoken-safe text drops paths, URLs, ids and code, and is capped', () => {
  const text = toSpokenSafe(NOISY);
  assert.doesNotMatch(text, /\/home|x\.js|https?:|0a9cccfb|7f8f2b19a|npm test|cretli-ref/);
  assert.match(text, /^Fix in/);
  const long = toSpokenSafe('word '.repeat(400));
  assert.ok(long.length <= VOICE_SPOKEN_MAX_CHARS);
  assert.match(long, /…$/);
});

test('awaiting digest counts cards, names a few and flags human-only ones without ids', () => {
  const cards = [
    { id: ID, kind: 'plan_approval', status: 'pending', title: `Approve plan: Login ${ID}`, workspaceFolder: '/home/u/my-app' },
    { id: 'c2', kind: 'needs_human', status: 'pending', title: 'Watcher needs your decision', workspaceFolder: '/home/u/my-app' },
    { id: 'c3', kind: 'question', status: 'pending', title: 'Which database?', workspaceFolder: '/home/u/shop' },
    { id: 'c4', kind: 'question', status: 'pending', title: 'Fourth', workspaceFolder: '/home/u/shop' },
    { id: 'c5', kind: 'question', status: 'decided', title: 'Old', workspaceFolder: '/home/u/shop' },
  ];
  const digest = buildAwaitingDigest(cards, { workspaceLabel: (folder) => folder.split('/').pop() });
  assert.equal(digest.total, 4);
  assert.equal(digest.humanOnly, 1);
  assert.equal(digest.untrusted, true);
  assert.match(digest.text, /4 cards are waiting/);
  assert.match(digest.text, /my-app/);
  assert.match(digest.text, /and 1 more/);
  assert.doesNotMatch(digest.text, /0a9cccfb|\/home/);
  assert.equal(buildAwaitingDigest([]).text, 'Nothing is waiting for you.');
});

test('watcher, todo and tree summaries are short spoken sentences', () => {
  const watcher = buildWatcherSummary({ watcher: { mode: 'autopilot', paused: false, activeCycles: [{}, {}], stopReason: '' }, snapshot: { readyTodoIds: ['a', 'b', 'c'] } });
  assert.equal(watcher.text, 'The Watcher is in autopilot mode. 2 cycles are running. 3 todos are ready.');
  assert.equal(buildWatcherSummary(null).ok, false);
  const stopped = buildWatcherSummary({ watcher: { mode: 'observe', paused: true, stopReason: `limit in /tmp/x/y.log for ${ID}` } });
  assert.doesNotMatch(stopped.text, /\/tmp|0a9cccfb/);
  assert.match(stopped.text, /paused/);

  const items = [
    { id: 'r1', title: 'Operator in Cretli', status: 'doing' },
    { id: 'l1', parentId: 'r1', title: 'ADR', status: 'done' },
    { id: 'l2', parentId: 'r1', title: 'Voice interface', status: 'doing' },
    { id: 'l3', parentId: 'r1', title: `B5 cards ${ID}`, status: 'ready', blockedReason: 'waits for plan approval in /home/u/plan.md' },
    { id: 'r2', title: 'Car mode', status: 'idea' },
  ];
  const todos = buildTodoSummary(items);
  assert.equal(todos.text, '4 open todos: 2 in progress, 1 ready, 1 ideas. In progress: Voice interface.');
  assert.match(todos.text, /Voice interface/);
  const match = matchTreeRoot(items, 'operator');
  assert.equal(match.root?.id, 'r1');
  const tree = buildTreeSummary(items, match.root);
  assert.equal(tree.leaves, 3);
  assert.equal(tree.done, 1);
  assert.match(tree.text, /1 of 3 steps done/);
  assert.match(tree.text, /Blocked: B5 cards, waits for plan approval/);
  assert.doesNotMatch(tree.text, /0a9cccfb|\/home|plan\.md/);
  // A leaf title finds its root; nothing matching gives no root.
  assert.equal(matchTreeRoot(items, 'voice interface').root?.id, 'r1');
  assert.equal(matchTreeRoot(items, 'nothing like it').root, null);
});

test('operator reply: the newest run notice after the question, summary only', () => {
  const at = (ms) => new Date(ms).toISOString();
  const events = [
    { seq: 1, rec: { kind: 'meta', variant: 'operator', payload: JSON.stringify({ text: 'Operator run aaaa1111 (owner_message) finished: old answer', at: at(1000) }) } },
    { seq: 2, rec: { kind: 'meta', variant: 'operator', payload: JSON.stringify({ text: 'owner question text', at: at(5000) }) } },
    { seq: 3, rec: { kind: 'meta', variant: 'operator', payload: JSON.stringify({ text: `Operator run bbbb2222 (owner_message) finished: B5 waits for the plan approval of ${ID} in /home/u/x.md.\nProposals: x\nTokens: 900.`, at: at(6000) }) } },
  ];
  const reply = extractOperatorReply(events, 5000);
  assert.equal(reply.pending, false);
  assert.match(reply.text, /^B5 waits for the plan approval of in/);
  assert.doesNotMatch(reply.text, /0a9cccfb|\/home|x\.md|Proposals|Tokens/);
  assert.equal(reply.untrusted, true);
  assert.equal(extractOperatorReply(events.slice(0, 2), 5000).pending, true);
  // Flat rows work too.
  assert.equal(extractOperatorReply([{ variant: 'operator', payload: { text: 'Operator run c (x) failed: boom', at: at(7000) } }], 5000).failed, true);
});

/**
 * @param {Partial<import('../app_front/features/voice/voiceManageTools.js').ManageToolDeps>} [overrides]
 */
function harness(overrides = {}) {
  let clock = 1_000_000;
  const state = {
    cards: [
      { id: 'q1', kind: 'needs_human', status: 'pending', revision: 1, workspaceFolder: '/ws', subject: { chatId: 'chat-1' }, title: 'Watcher needs your decision', options: [{ id: 'retry', label: 'Retry' }, { id: 'defer', label: 'Defer' }] },
      { id: 'p1', kind: 'plan_approval', status: 'pending', revision: 4, workspaceFolder: '/ws', subject: { todoId: 't1' }, title: 'Approve plan: Login refactor', options: [{ id: 'approve', label: 'Approve plan' }, { id: 'reject', label: 'Reject plan' }] },
      { id: 'x1', kind: 'needs_human', status: 'pending', revision: 1, workspaceFolder: '/ws', subject: { chatId: 'chat-1' }, title: 'Push hotfix to main', options: [{ id: 'yes', label: 'Push' }, { id: 'no', label: 'Wait' }] },
    ],
    authority: { enabled: false, passphrase: null },
    spoken: PASSPHRASE,
    submitted: [],
    asked: [],
    thread: [],
    driverAsked: [],
    driverSpoke: true,
  };
  const driverConfirm = {
    ask: (action, target) => state.driverAsked.push(`${action}:${target}`),
    consume: (action, target) => state.driverSpoke && state.driverAsked.includes(`${action}:${target}`),
  };
  const tools = createManageToolHandlers({
    now: () => clock,
    listCards: async () => state.cards,
    getWatcherView: async () => ({ watcher: { mode: 'observe' } }),
    listTodos: async () => [],
    askOperator: async (text) => { state.asked.push(text); return { ok: true }; },
    readOperatorThread: async () => state.thread,
    getAuthority: async () => state.authority,
    capturePassphrase: async () => state.spoken,
    submitDecision: async (input) => { state.submitted.push(input); return { ok: true }; },
    getActiveChatId: async () => 'chat-1',
    ...overrides,
  });
  const call = (args) => tools.manage(args, { driverConfirm });
  return { state, tools, call, tick: (ms) => { clock += ms; } };
}

test('voice-tier card: read, then the repeated name and option resolve it with a voice binding', async () => {
  const { state, call } = harness();
  const read = await call({ action: 'card_read', text: 'watcher needs your' });
  assert.equal(read.ok, true);
  assert.equal(read.voice, 'voice');
  assert.equal(read.name, 'watcher needs your');
  assert.deepEqual(read.options.map((option) => option.option), [1, 2]);
  const done = await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 2 });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(state.submitted.length, 1);
  assert.equal(state.submitted[0].optionId, 'defer');
  assert.deepEqual({ ...state.submitted[0].voice, readAt: 0 }, {
    cardId: 'q1', revision: 1, workspaceFolder: '/ws', chatId: 'chat-1', readAt: 0, readInSession: true, nameConfirmed: true, passphraseVerified: false,
  });
});

test('mistaken recognition never executes: bare yes, wrong name, no read-out, no driver speech, another action in between, expiry', async () => {
  {
    const { state, call } = harness();
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'not_read');
    await call({ action: 'card_read', text: 'watcher needs your' });
    assert.equal((await call({ action: 'card_confirm', text: 'tak', option: 1 })).code, 'name_mismatch');
    // The failed attempt closed the window: the right name now needs a new read-out.
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'not_read');
    assert.equal(state.submitted.length, 0);
  }
  {
    const { state, call } = harness();
    await call({ action: 'card_read', text: 'watcher needs your' });
    await call({ action: 'awaiting' });
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'not_read');
    await call({ action: 'card_read', text: 'watcher needs your' });
    state.driverSpoke = false;
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'needs_driver');
    assert.equal(state.submitted.length, 0);
  }
  {
    const { state, call, tools, tick } = harness();
    await call({ action: 'card_read', text: 'watcher needs your' });
    tools.clearWindow(); // what realtimeTools does when any other tool runs
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'not_read');
    await call({ action: 'card_read', text: 'watcher needs your' });
    tick(VOICE_DECISION_WINDOW_MS + 1);
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'not_read');
    await call({ action: 'card_read', text: 'watcher needs your' });
    state.cards[0] = { ...state.cards[0], revision: 2 };
    assert.equal((await call({ action: 'card_confirm', text: 'Watcher needs your decision', option: 1 })).code, 'stale');
    assert.equal(state.submitted.length, 0);
  }
});

test('touch-only cards are read but never confirmed by voice', async () => {
  const { state, call } = harness({});
  state.authority = { enabled: true, passphrase: record };
  const read = await call({ action: 'card_read', text: 'push hotfix main' });
  assert.equal(read.voice, 'touch_only');
  assert.equal((await call({ action: 'card_confirm', text: 'push hotfix main', option: 1 })).code, 'not_read');
  assert.equal(state.submitted.length, 0);
});

test('human-only card: read-only while full voice authority is off', async () => {
  const { state, call } = harness();
  const read = await call({ action: 'card_read', text: 'login refactor' });
  assert.equal(read.voice, 'touch_only');
  assert.match(read.hint, /full voice authority/);
  assert.equal((await call({ action: 'card_confirm', text: 'login refactor', option: 1 })).code, 'not_read');
  assert.equal(state.submitted.length, 0);
});

test('human-only card with full voice authority: wrong or missing passphrase refuses, the right one resolves', async () => {
  {
    const { state, call } = harness();
    state.authority = { enabled: true, passphrase: record };
    state.spoken = 'czerwony most';
    assert.equal((await call({ action: 'card_read', text: 'login refactor' })).voice, 'full_voice');
    assert.equal((await call({ action: 'card_confirm', text: 'login refactor', option: 1 })).code, 'passphrase_wrong');
    state.spoken = '';
    await call({ action: 'card_read', text: 'login refactor' });
    assert.equal((await call({ action: 'card_confirm', text: 'login refactor', option: 1 })).code, 'passphrase_wrong');
    assert.equal(state.submitted.length, 0);
  }
  {
    // The passphrase capture is slow: the 60 s window is checked again afterwards.
    let tickRef;
    const slow = harness({ capturePassphrase: async () => { tickRef(VOICE_DECISION_WINDOW_MS + 1); return PASSPHRASE; } });
    tickRef = slow.tick;
    slow.state.authority = { enabled: true, passphrase: record };
    await slow.call({ action: 'card_read', text: 'login refactor' });
    assert.equal((await slow.call({ action: 'card_confirm', text: 'login refactor', option: 1 })).code, 'window_expired');
    assert.equal(slow.state.submitted.length, 0);
  }
  {
    const { state, call } = harness();
    state.authority = { enabled: true, passphrase: record };
    await call({ action: 'card_read', text: 'login refactor' });
    const done = await call({ action: 'card_confirm', text: 'Login refactor', option: 1 });
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(state.submitted.length, 1);
    assert.equal(state.submitted[0].optionId, 'approve');
    assert.equal(state.submitted[0].voice.passphraseVerified, true);
    assert.equal(JSON.stringify(state.submitted[0]).includes('zielony'), false, 'the passphrase never leaves the client check');
    assert.equal(JSON.stringify(done).includes('zielony'), false, 'nor goes back to the model');
  }
});

test('ask forwards the question to the operator and reply reads only an answer written after it', async () => {
  const { state, call, tick } = harness();
  assert.equal((await call({ action: 'reply' })).code, 'nothing_asked');
  assert.equal((await call({ action: 'ask', text: '' })).code, 'text_required');
  const asked = await call({ action: 'ask', text: 'Dlaczego B5 stoi?' });
  assert.equal(asked.ok, true);
  assert.deepEqual(state.asked, ['Dlaczego B5 stoi?']);
  assert.equal((await call({ action: 'reply' })).pending, true);
  tick(2000);
  state.thread = [{ rec: { variant: 'operator', payload: { text: 'Operator run 1 (owner_message) finished: B5 waits for your plan approval.', at: new Date(1_002_000).toISOString() } } }];
  const reply = await call({ action: 'reply' });
  assert.equal(reply.text, 'B5 waits for your plan approval.');
  const disabled = harness({ askOperator: async () => ({ ok: false, error: 'operator_disabled' }) });
  assert.equal((await disabled.call({ action: 'ask', text: 'status?' })).code, 'operator_disabled');
});

test('spoken confirmations on the existing card path are marked as voice; touch stays unmarked', async () => {
  const { decisionRequestInit } = await import('../app_front/features/decisions/decisionLogic.js');
  const { createCarChoiceFlow, CAR_TOUCH } = await import('../app_front/features/car/carChoice.js');
  const card = { id: 'q1', kind: 'needs_human', status: 'pending', revision: 1, workspaceFolder: '/ws', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] };
  assert.equal(JSON.parse(decisionRequestInit({ card, optionId: 'a', source: 'voice' }, false).body).source, 'voice');
  assert.equal('source' in JSON.parse(decisionRequestInit({ card, optionId: 'a' }, false).body), false);
  const sent = [];
  const flow = createCarChoiceFlow({ getCards: () => [card], submit: async (pick) => { sent.push(pick.source); return { ok: true }; } });
  flow.choose({ option: 1 });
  assert.equal((await flow.confirm({ source: 'voice' })).ok, true);
  // The flow is idempotent per card + revision, so the touch pick answers a newer revision.
  card.revision = 2;
  flow.choose({ option: 2, source: CAR_TOUCH });
  assert.equal((await flow.confirm({ source: CAR_TOUCH })).ok, true);
  assert.deepEqual(sent, ['voice', CAR_TOUCH]);
});
