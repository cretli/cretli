import test from 'node:test';
import assert from 'node:assert/strict';
import { replyQuality, replyTrends, resetReplyQuality, showReplies, chooseReply, acceptReply, sendReplyBatch, rankReplies } from '../app_front/features/chat/quickReplyFeedback.js';

test('local ranking counts accepted sends, separates edits and skips and preserves actions', (t) => {
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return storage.size; }, key: i => [...storage.keys()][i], removeItem: key => storage.delete(key),
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const chat = { workspaceId: 'one' };
  const items = [{ mode: 'idea', text: 'Option A' }, { mode: 'action', action: {} }, { mode: 'verify', text: 'Option B' }];
  showReplies(chat, items);
  chooseReply(chat, 'Option B');
  assert.equal(storage.size, 0);
  acceptReply(chat, 'Option B');
  acceptReply(chat, 'New message');
  assert.deepEqual(rankReplies(chat, items), [...items].reverse());
  assert.deepEqual(rankReplies({ workspaceId: 'two' }, items), items);
  showReplies(chat, items);
  chooseReply(chat, 'Option B');
  acceptReply(chat, 'Changed message');
  showReplies(chat, items);
  acceptReply(chat, 'Option B');
  showReplies(chat, items);
  sendReplyBatch(chat, ['Option A', 'Option B'], true, () => {
    acceptReply(chat, 'Option A\nOption B');
    return 1;
  });
  assert.deepEqual(replyTrends('one').week, { turns: 4, picked: 3 });
  const raw = [...storage.values()][0];
  assert.doesNotMatch(raw, /Option|message/);
  assert.deepEqual(JSON.parse(raw).verify, { used: 3, edited: 1, skipped: 0 });
  assert.deepEqual(JSON.parse(raw).idea, { used: 1, edited: 0, skipped: 3 });
  assert.deepEqual(replyQuality('one'), { used: 3, edited: 1, skipped: 4, rate: 0.5, modes: [['verify', 3], ['idea', 1]] });
  const other = { workspaceId: 'two' };
  for (let i = 0; i < 101; i++) {
    showReplies(other, items);
    chooseReply(other, 'Option A');
    acceptReply(other, 'Option A');
  }
  assert.equal(replyQuality().used, 104);
  resetReplyQuality('one');
  assert.equal(replyQuality('one').rate, null);
  assert.equal(replyQuality().used, 101);
  resetReplyQuality();
  assert.equal(storage.size, 0);
});

test('the composer reports drafts only after accepting the send', async () => {
  const { runRichViewScenario } = await import('./helpers/rich-view-chromium.js');
  const { result, pageErrors } = await runRichViewScenario(async ({ viewUrl }) => {
    const { createSendBar } = await import(new URL('../features/sendBar/views/sendBar.js', viewUrl));
    const drafts = [];
    let accept = false;
    const bar = createSendBar({
      onAccepted: draft => drafts.push(draft),
      onSend: () => accept,
      showArrows: false,
      showStop: false,
    });
    document.body.append(bar.root);
    bar.input.value = 'first';
    bar.submit();
    accept = true;
    bar.input.value = 'edited';
    bar.submit();
    return drafts;
  });
  assert.deepEqual(pageErrors, []);
  assert.deepEqual(result, ['edited']);
});

test('usage trends count turns, respect local calendar boundaries and require a sample', t => {
  const date = new Date(2026, 3, 2, 1);
  const day = Date.UTC(2026, 3, 2) / 86400000;
  const days = {
    [day]: { turns: 18, picked: 1 },
    [day - 6]: { turns: 1, picked: 1 },
    [day - 7]: { turns: 10, picked: 9 },
    [day - 29]: { turns: 10, picked: 9 },
    [day - 30]: { turns: 100, picked: 50 },
    [day + 1]: { turns: 50, picked: 10 },
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => key.endsWith(':one') ? JSON.stringify({ days }) : null,
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'));
  assert.equal(replyTrends('two', date).month.turns, 0);
  assert.equal(replyTrends('one', date).declining, false);
  days[day].turns++;
  assert.deepEqual(replyTrends('one', date), {
    week: { turns: 20, picked: 2 }, month: { turns: 40, picked: 20 }, declining: true,
  });
});

test('typed and edited intents personalize only the current workspace without adding clicks', t => {
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const chat = { workspaceId: 'one' };
  const items = [
    { mode: 'next', text: 'Kontynuuj' },
    { mode: 'answer', text: 'Tak' },
    { mode: 'action', action: {} },
    { mode: 'next', text: 'Napraw import' },
    { mode: 'answer', text: 'Nie' },
    { mode: 'next', text: 'Sprawdź raport' },
  ];
  showReplies(chat, items);
  acceptReply(chat, 'ok, napraw prywatny dokument');
  assert.equal(rankReplies(chat, items)[0], items[3]);
  assert.equal(replyQuality('one').used, 0);
  assert.equal(replyTrends('one').week.picked, 0);
  assert.deepEqual(rankReplies({ workspaceId: 'two' }, items), items);
  for (let i = 0; i < 2; i++) {
    showReplies(chat, items);
    chooseReply(chat, 'Kontynuuj');
    acceptReply(chat, 'Sprawdź raport.');
  }
  assert.deepEqual(rankReplies(chat, items), [items[5], items[1], items[2], items[3], items[4], items[0]]);
  assert.equal(replyQuality('one').edited, 2);
  assert.doesNotMatch([...storage.values()][0], /prywatny|raport|Napraw|Kontynuuj/);
  resetReplyQuality('one');
  assert.deepEqual(rankReplies(chat, items), items);
});

test('local personalization distinguishes near matches, repeated skips, opt-out and project resets', async t => {
  const { personalQuality, setLocalLearning, rankComparedReplies } = await import('../app_front/features/chat/quickReplyFeedback.js');
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const chat = { workspaceId: 'personal' };
  const make = text => ({ text, mode: 'next', sources: [{ provider: 'demo', model: 'test' }] });
  const first = make('Zapisz wyniki pomiarów');
  const other = make('Otwórz plik');
  for (const text of ['Prosze zapisz teraz wyniki pomiarow!', 'Nie zapisz wyniki pomiarów']) {
    showReplies(chat, [first, other]);
    acceptReply(chat, text);
  }
  assert.equal(personalQuality('personal').matched, 1);
  assert.equal(personalQuality('personal').first, 1);
  assert.equal(replyQuality('personal').used, 0);
  for (let i = 0; i < 3; i++) {
    showReplies(chat, [other]);
    acceptReply(chat, 'Czy mogę?');
  }
  const fresh = make('Odczytaj plik');
  const question = make('Jaki wynik?');
  for (const rank of [rankReplies, rankComparedReplies]) {
    assert.equal(rank(chat, [other, fresh])[0], fresh);
    assert.equal(rank(chat, [fresh, question])[0], question);
    assert.equal(rank(chat, [make('Czy możesz podać mi wszystkie wyniki z tego raportu teraz?'), question])[0], question);
    assert.equal(rank({ workspaceId: 'different' }, [other, question])[0], other);
  }
  assert.doesNotMatch([...storage.values()].join(), /wyniki|plik|mogę/);
  setLocalLearning(false);
  showReplies(chat, [first]);
  acceptReply(chat, first.text);
  assert.equal(personalQuality('personal').turns, 5);
  assert.equal(rankComparedReplies(chat, [fresh, question])[0], fresh);
  setLocalLearning(true);
  resetReplyQuality('personal');
  assert.equal(personalQuality('personal').typed, 0);
  assert.equal(rankReplies(chat, [fresh, question])[0], fresh);
});

test('local next steps respect choices, context, learned sequences and scope', async t => {
  const { localNextSteps } = await import('../app_front/features/chat/quickReplySteps.js');
  const { setLocalLearning } = await import('../app_front/features/chat/quickReplyFeedback.js');
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const chat = { workspaceId: 'steps' };
  const user = { textContent: 'Co dalej?', matches: s => s === '.sdk-rich-user-body' };
  const suggest = (rawMd, existing = [], fixed = [], scope = chat, modes = 'auto') =>
    localNextSteps({ querySelectorAll: () => [user, { dataset: { rawMd }, matches: () => false }] },
      scope, { modes }, existing, fixed, true).map(item => item.text);
  const plan = 'Teraz proponuję **nowy plan**.';
  assert.deepEqual(suggest(plan), ['Do it', 'Refine the plan']);
  assert.deepEqual(suggest('Zmieniłem kod.'), ['Run the tests', 'Check for regressions']);
  assert.deepEqual(suggest('Build failed.'), ['Fix it', 'Find the cause']);
  assert.deepEqual(suggest('Gotowe.'), ['What’s next?', 'Summarize changes']);
  assert.deepEqual(suggest('Gotowe. Kontynuować?'), []);
  assert.deepEqual(suggest(plan, [{ mode: 'answer' }]), []);
  assert.deepEqual(suggest(plan, [{ text: 'Do it!' }], ['Refine the plan']), []);
  assert.deepEqual(suggest(plan, [], [], chat, ['verify']), []);
  acceptReply(chat, 'Co dalej?');
  acceptReply(chat, 'Dopracuj plan');
  assert.equal(suggest(plan)[0], 'Refine the plan');
  assert.equal(suggest(plan, [], [], { workspaceId: 'other' })[0], 'Do it');
  acceptReply(chat, 'Co dalej?');
  acceptReply(chat, 'Wykonaj');
  acceptReply(chat, 'Co dalej?');
  acceptReply(chat, 'Wykonaj');
  assert.equal(suggest(plan)[0], 'Do it');
  assert.doesNotMatch([...storage.values()].join(), /dalej|wykonaj|dopracuj/i);
  resetReplyQuality('steps');
  assert.equal(storage.size, 0);
  setLocalLearning(false);
  acceptReply(chat, 'Co dalej?');
  acceptReply(chat, 'Dopracuj plan');
  assert.equal(suggest(plan)[0], 'Do it');
});

test('observation scores duplicates before filtering and simulates skips from past hits only', async t => {
  const { localNextSteps } = await import('../app_front/features/chat/quickReplySteps.js');
  const { commandReadiness, predictionQuality, setLocalLearning } = await import('../app_front/features/chat/quickReplyFeedback.js');
  const storage = new Map();
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return storage.size; }, key: i => [...storage.keys()][i],
    getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  } });
  t.after(() => old ? Object.defineProperty(globalThis, 'localStorage', old) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const chat = { workspaceId: 'shadow' };
  const container = { querySelectorAll: () => [{ dataset: { rawMd: 'Plan' }, matches: () => false }] };
  function turn(ai, sent) {
    const items = [{ mode: 'next', text: ai }];
    let prediction;
    const steps = localNextSteps(container, chat, {}, items, [], true, value => { prediction = value; });
    if (ai === 'Do it') assert.deepEqual(steps.map(item => item.text), ['Refine the plan']);
    showReplies(chat, [...items, ...steps], null, prediction);
    acceptReply(chat, sent);
  }
  for (let i = 0; i < 10; i++) turn('Do it', 'Do it!');
  assert.equal(predictionQuality('shadow').skips, 0);
  turn('Another choice', 'Another choice');
  for (let i = 0; i < 9; i++) turn('Another choice', 'Do it');
  assert.deepEqual(predictionQuality(), {
    turns: 20, localHits: 19, aiHits: 11, eligible: 10, skips: 9, skipHits: 8, aiOnly: 1,
  });
  assert.equal(predictionQuality('other').turns, 0);
  assert.doesNotMatch([...storage.values()].join(), /Another choice|Do it|Refine the plan/i);
  setLocalLearning(false);
  turn('Do it', 'Do it');
  assert.equal(predictionQuality('shadow').turns, 20);
  const { trustedSteps, setLocalSaving } = await import('../app_front/features/chat/quickReplyFeedback.js');
  setLocalLearning(true);
  for (let i = 0; i < 9; i++) turn('Do it', 'Do it');
  setLocalSaving(true);
  assert.deepEqual(trustedSteps(chat), []);
  turn('Do it', 'Do it');
  assert.deepEqual(trustedSteps(chat), ['execute']);
  assert.deepEqual(commandReadiness('shadow')[0].rows[0],
    { id: 'execute', uses: 29, attempts: 30, correct: 29, ready: true });
  const other = { workspaceId: 'other' };
  acceptReply(other, 'Wykonaj');
  assert.equal(commandReadiness().length, 2);
  assert.deepEqual(commandReadiness('other')[0].rows[0],
    { id: 'execute', uses: 1, attempts: 0, correct: 0, ready: false });
  resetReplyQuality('other');
  for (let i = 0; i < 5; i++) turn('Do it', 'Other');
  assert.deepEqual(trustedSteps(chat), ['execute']);
  turn('Do it', 'Other');
  assert.deepEqual(trustedSteps(chat), []);
  resetReplyQuality('shadow');
  assert.equal(predictionQuality().turns, 0);
});
