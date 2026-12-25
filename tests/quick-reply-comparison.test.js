import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankReplyPair, replyTopic, selectReplyPair, parseQuickReplySuggestions, createQuickReplySuggestionService, resolveQuickReplyProvider } from '../lib/chat-quick-reply-suggestions.js';
import { isValidAiQuickRepliesSettings, getChatQuickRepliesAiSettings } from '../lib/chat-quick-replies.js';
import { createReplyStats } from '../lib/persist/quick-reply-stats.js';
import { flushCoalescedWrite } from '../lib/persist/atomic-write.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pairPreferences, rateReply, rankComparedReplies, modelScore, acceptReply, countReplyClick, chooseReply, modelReplyQuality, showReplies } from '../app_front/features/chat/quickReplyFeedback.js';

test('comparison pins models and rejects duplicate providers or recursive targets', () => {
  const local = { provider: 'ollama', model: 'example:4b' };
  const aiSuggestions = { enabled: true, provider: 'compare', comparison: [local] };
  assert.equal(isValidAiQuickRepliesSettings(aiSuggestions), true);
  assert.deepEqual(getChatQuickRepliesAiSettings(aiSuggestions).comparison, [local]);
  assert.equal(isValidAiQuickRepliesSettings({ comparison: [local, local] }), false);
  assert.equal(isValidAiQuickRepliesSettings({ comparison: [aiSuggestions] }), false);
  const result = resolveQuickReplyProvider({ chatQuickReplies: { enabled: true, aiSuggestions } });
  assert.equal(result.candidates[0].model, local.model);
});

test('parallel comparison keeps successes and shared attribution, then serves the cache', async () => {
  let calls = 0;
  const slow = Promise.withResolvers();
  const candidates = ['openai', 'ollama', 'gemini'].map(provider => ({
    provider, model: provider + '-demo', adapter: {
      async generate({ onCost }) {
        calls++;
        await Promise.resolve();
        assert.equal(calls, 3);
        if (provider === 'gemini') throw new Error('unavailable');
        if (provider === 'ollama') await slow.promise;
        if (provider === 'openai') onCost(0.002);
        return JSON.stringify(['Compare the results', 'Check the ' + provider + ' output']);
      },
    },
  }));
  const service = createQuickReplySuggestionService({
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', count: 2, tone: 'neutral', modes: ['next'] } } }),
    loadChat: async id => ({ id }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Measure load time' } }, { seq: 2, rec: { kind: 'assistantText', text: 'Here are the measurements.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  const prewarm = service.getSuggestions('demo', { generate: true });
  const first = await service.getSuggestions('demo', { after: 0 });
  assert.equal(first.source, 'partial');
  assert.deepEqual(first.suggestions, ['Compare the results', 'Check the openai output']);
  assert.equal((await service.getSuggestions('demo', { after: 0 })).progress, first.progress);
  const rest = service.getSuggestions('demo', { after: first.progress });
  slow.resolve();
  const result = await rest;
  assert.deepEqual(result.items, (await prewarm).items);
  assert.deepEqual(result.suggestions.slice(0, 2), first.suggestions);
  assert.deepEqual(result.meta.failed, ['gemini']);
  assert.equal(result.items.length, 3);
  assert.deepEqual(result.items[0].sources.map(row => row.usd), [0.002, 0]);
  assert.deepEqual((await service.getSuggestions('demo')).items, result.items);
  assert.equal(calls, 3);
  assert.deepEqual(service.modelStats().map(row => [row.provider, row.calls, row.useful, row.errors, row.usd]).sort(),
    [['gemini', 1, 0, 1, 0], ['ollama', 1, 1, 0, 0], ['openai', 1, 1, 0, 0.002]]);
});

test('model statistics count answered turns, credit shared suggestions and omit reply text', t => {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key), setItem: (key, value) => values.set(key, value),
  } });
  t.after(() => original ? Object.defineProperty(globalThis, 'localStorage', original) : Reflect.deleteProperty(globalThis, 'localStorage'));
  const chat = { workspaceId: 'demo' };
  const sources = ['a', 'b'].map(provider => ({ provider, model: 'demo', topic: 'coding' }));
  const items = [{ text: 'Shared reply', mode: 'answer', sources }, { text: 'Other reply', mode: 'next', sources: [sources[0]] }];
  showReplies(chat, items);
  chooseReply(chat, items[0].text);
  assert.deepEqual(modelReplyQuality('demo'), []);
  countReplyClick(chat, sources);
  acceptReply(chat, items[0].text);
  countReplyClick(chat, [sources[0]]);
  assert.deepEqual(modelReplyQuality('demo').map(row => row.clicks), [2, 1]);
  showReplies(chat, items);
  chooseReply(chat, items[1].text);
  acceptReply(chat, 'edited');
  assert.deepEqual(modelReplyQuality('demo').map(row => [row.provider, row.turns, row.picked]), [['a', 2, 2], ['b', 2, 1]]);
  assert.deepEqual(modelReplyQuality('demo', 7).map(row => row.picked), [2, 1]);
  assert.deepEqual(modelReplyQuality("demo", 7).map(r => [r.clicked, r.measured]), [[1, 2], [1, 2]]);
  const replies = [1, 0].map(i => ({ text: sources[i].provider, sources: [sources[i]], mode: 'next' }));
  assert.equal(rankComparedReplies(chat, replies)[0].text, 'a');
  assert.equal(rankComparedReplies(chat, replies, ['b'])[0].text, 'b');
  for (let i = 0; i < 5; i++) rateReply(chat, 'next', -1, [sources[0]]);
  rateReply(chat, 'next', 1, [sources[1]]);
  assert.equal(rankComparedReplies(chat, replies)[0].text, 'b');
  assert.deepEqual(pairPreferences(chat, sources).map(r => r.bonus), [-0.25, 0.05]);
  assert.deepEqual(pairPreferences(chat, sources).map(r => r.topics), [{ coding: 0.05 }, { coding: 0 }]);
  assert.equal(rateReply(chat, 'action', 1), false);
  assert.ok(modelScore(null, { averageMs: 200, averageUsd: 0 }) > modelScore(null, { averageMs: 800, averageUsd: 0.002 }));
  assert.doesNotMatch([...values.values()].join(), /Shared reply|Other reply/);
});

test('comparison merges equivalent test requests and respects a temporary rate limit across chats', async () => {
  let time = 1000;
  let calls = 0;
  const candidates = ['openai', 'gemini'].map(provider => ({
    provider, model: 'demo', adapter: {
      async generate() {
        if (provider === 'openai') return '["Uruchom testy", "Sprawdź raport"]';
        calls++;
        time += 25;
        if (calls <= 2) throw Object.assign(new Error('limited'), { status: 429, retryAfterMs: 2000 });
        return '["Wykonaj testy.", "Nie uruchamiaj testów"]';
      },
    },
  }));
  const service = createQuickReplySuggestionService({
    now: () => time,
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', count: 2, tone: 'neutral', modes: ['next'] } } }),
    loadChat: async id => ({ id }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Co dalej?' } },
      { seq: 2, rec: { kind: 'assistantText', text: 'Można już uruchomić testy.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  const stats = () => service.modelStats().find(row => row.provider === 'gemini');
  await service.getSuggestions('one');
  assert.equal(stats().retryInMs, 2000);
  assert.equal(stats().pauseStatus, 429);
  assert.equal(stats().averageMs, 25);
  const next = await service.getSuggestions('two');
  assert.deepEqual(next.meta.failed, ['gemini']);
  assert.equal(next.items.length, 2);
  assert.equal(calls, 1);
  assert.equal(stats().skipped, 1);
  await service.getSuggestions('two', { force: true });
  assert.equal(calls, 2);
  time += 2000;
  const result = await service.getSuggestions('three');
  assert.equal(calls, 3);
  assert.equal(stats().retryInMs, 0);
  assert.deepEqual(result.suggestions, ['Uruchom testy', 'Sprawdź raport', 'Nie uruchamiaj testów']);
  assert.equal(result.items[0].sources.length, 2);
});

test('daily metrics survive reload and expire at local calendar boundaries', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qr-stats-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'stats.json');
  let date = 1;
  const now = () => +new Date(2026, 2, date, 12);
  const stats = createReplyStats(now, file);
  const source = { provider: 'example', model: 'demo', usd: 0.001 };
  stats.record(source, 300, 'useful', 'coding');
  date = 24;
  stats.record(source, 100, 'empty');
  flushCoalescedWrite(file);
  const restored = createReplyStats(now, file);
  date = 30;
  const [row] = restored.totals().values();
  assert.equal([...restored.totals('coding').values()][0].calls, 1);
  assert.equal(restored.totals('planning').size, 0);
  assert.equal(row.averageMs, 200);
  assert.equal(row.week.averageMs, 100);
  assert.equal(row.usd, 0.002);
  date++;
  const [next] = restored.totals().values();
  assert.equal(restored.totals('coding').size, 0);
  assert.equal(next.week.calls, 0);
  assert.equal(next.calls, 1);
});

test('economy tries Ollama first, falling back only on empty or failed output', async () => {
  assert.equal(isValidAiQuickRepliesSettings({ economy: 'true' }), false);
  const order = [];
  let output = '["Check the logs"]';
  const candidates = ['openai', 'ollama'].map(provider => ({
    provider, model: 'demo', adapter: { async generate() {
      order.push(provider);
      if (provider === 'openai') return '["Check the report"]';
      if (!output) throw new Error('offline');
      return output;
    } },
  }));
  const service = createQuickReplySuggestionService({
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', economy: true, tone: 'neutral', modes: ['next'] } } }),
    loadChat: async id => ({ id }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Measure load time' } },
      { seq: 2, rec: { kind: 'assistantText', text: 'Here are the measurements.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  const first = await service.getSuggestions('one', { after: 0 });
  assert.equal(first.source, 'generated');
  assert.deepEqual(first.suggestions, ['Check the logs']);
  assert.deepEqual(order.splice(0), ['ollama']);
  for (output of ['[]', null]) {
    const result = await service.getSuggestions('two', { force: true });
    assert.deepEqual(result.suggestions, ['Check the report']);
    assert.deepEqual(order.splice(0), ['ollama', 'openai']);
    assert.deepEqual(result.meta.failed, output ? [] : ['ollama']);
  }
});

test('pair selection favors reliable models and rotates challengers without changing settings', () => {
  const targets = ['a', 'b', 'c', 'ollama'].map(provider => ({ provider, model: 'demo' }));
  const history = new Map(targets.map(({ provider, model }, i) => [
    JSON.stringify([provider, model]), { calls: 10, useful: [7, 9, 3, 1][i], averageMs: 200, priced: 0 },
  ]));
  const pair = (turn, economy) => selectReplyPair(targets, history, turn, economy).map(row => row.provider);
  assert.deepEqual(pair(1), ['b', 'a']);
  assert.deepEqual(pair(10), ['b', 'c']);
  assert.deepEqual(pair(20), ['b', 'ollama']);
  assert.deepEqual(pair(1, true), ['ollama', 'b']);
  assert.equal(isValidAiQuickRepliesSettings({ smartPair: 1 }), false);
  assert.equal(getChatQuickRepliesAiSettings({ smartPair: true }).smartPair, true);
});

test('completed work drops echoes and generic follow-ups but preserves a requested retry', () => {
  const raw = '["Dzięki", "Co dalej?", "Zrestartuj backend", "Pokaż raport", "Sprawdź logi"]';
  const options = { assistantText: 'Gotowe. Backend został zrestartowany.', previousRequest: 'Pokaż raport' };
  assert.deepEqual(parseQuickReplySuggestions(raw, options).map(r => r.text), ['Sprawdź logi']);
  assert.ok(parseQuickReplySuggestions(raw, { assistantText: 'Backend nie działa. Zrestartować go?' })
    .some(r => r.text === 'Zrestartuj backend'));
});

test('pair feedback changes the next comparison only in its project and expires', async () => {
  let time = 1000;
  const calls = [];
  const comparison = ['openai', 'gemini', 'claude-api'].map(provider => ({ provider, model: 'demo' }));
  const candidates = comparison.map(m => ({ ...m, adapter: {
    async generate() { calls.push(m.provider); return '["Run tests"]'; },
  } }));
  const service = createQuickReplySuggestionService({
    now: () => time,
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', smartPair: true, comparison, modes: ['next'] } } }),
    loadChat: async id => ({ id, workspaceId: id[0] }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Next?' } },
      { seq: 2, rec: { kind: 'assistantText', text: 'Ready to test.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  assert.equal(await service.setPairPreferences('a1', [{ ...comparison[2], bonus: 1 }]), false);
  assert.equal(await service.setPairPreferences('a1', [{ ...comparison[2], bonus: 0.25 }]), true);
  await service.getSuggestions('a2');
  const snapshot = service.lastSelection();
  assert.equal(snapshot.ranking[0].bonus, 0.25);
  assert.equal(snapshot.topic, 'general');
  assert.doesNotMatch(JSON.stringify(snapshot), /Next|Ready to test|adapter/);
  assert.deepEqual(calls.splice(0), ['claude-api', 'openai']);
  await service.getSuggestions('b1');
  assert.deepEqual(calls.splice(0), ['openai', 'claude-api']);
  time += 86400000;
  await service.getSuggestions('a3');
  assert.deepEqual(calls, ['openai', 'claude-api']);
});

test('topic selection favors explicit intent and falls back to edit signals', () => {
  assert.equal(replyTopic('Zaplanuj etapy', 'HTTP 429'), 'planning');
  assert.equal(replyTopic('Napraw błąd w kodzie'), 'diagnostics');
  assert.equal(replyTopic('Continue', 'Implemented a feature'), 'coding');
  assert.equal(replyTopic('OK', '', true), 'coding');
  assert.equal(replyTopic('Hello'), 'general');
});

test('topic evidence changes the pair and rotation remains explainable', () => {
  const targets = ['a', 'b', 'c'].map(provider => ({ provider, model: 'demo' }));
  const rows = new Map(targets.map(({ provider, model }) => [JSON.stringify([provider, model]),
    { calls: 20, useful: 10, averageMs: 200, priced: 0 }]));
  const topic = new Map([['["c","demo"]', { calls: 8, useful: 8, averageMs: 200, priced: 0 }]]);
  const result = rankReplyPair(targets, rows, 1, false, undefined, topic);
  assert.deepEqual(result.selected.map(r => r.provider), ['c', 'a']);
  assert.ok(Math.abs(result.ranking[0].adjustment - 0.2) < 1e-10);
  assert.equal(rankReplyPair(targets, rows, 10).ranking[2].reason, 'rotation');
});

test('adaptive mode skips a sufficient second call, samples every tenth turn and retries sparse results', async () => {
  assert.equal(isValidAiQuickRepliesSettings({ adaptive: 'true' }), false);
  assert.equal(getChatQuickRepliesAiSettings({ adaptive: true }).smartPair, true);
  const calls = [];
  let sparse = false;
  const candidates = ['openai', 'claude-api'].map(provider => ({
    provider, model: 'demo', adapter: { async generate({ onCost }) {
      calls.push(provider);
      onCost(0.002);
      return sparse ? '["Check the logs","Check the logs"]' : '["Check the logs","Run the tests","Inspect the report"]';
    } },
  }));
  const service = createQuickReplySuggestionService({
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', adaptive: true, count: 3, tone: 'neutral', modes: ['next'] } } }),
    loadChat: async id => ({ id }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Measure load time' } },
      { seq: 2, rec: { kind: 'assistantText', text: 'Here are the measurements.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  for (let i = 1; i <= 12; i++) {
    sparse = i === 12;
    await service.getSuggestions('adaptive-' + i);
    assert.equal(calls.splice(0).length, i === 10 || sparse ? 2 : 1);
  }
  const [row] = service.modeStats();
  assert.equal(row.complete, 11);
  assert.equal(row.saved, 10);
  assert.equal(row.priced, 1);
  assert.equal(row.usd, 0.002);
});

test('daily mode counts survive model writes and expire after thirty days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mode-stats-'));
  const file = join(dir, 'stats.json');
  let time = Date.UTC(2026, 0, 1, 12);
  try {
    const stats = createReplyStats(() => time, file);
    stats.recordMode('economy', 80, true, [null, 0.01]);
    stats.record({ provider: 'ollama', model: 'demo', usd: 0 }, 80, 'useful');
    flushCoalescedWrite(file);
    const restored = createReplyStats(() => time, file);
    assert.deepEqual(restored.modeStats(), [{ mode: 'economy', turns: 1, complete: 1, saved: 2, priced: 1, usd: 0.01, averageMs: 80 }]);
    time += 30 * 86400000;
    assert.deepEqual(restored.modeStats(), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('automatic strategy follows the topic and restricts local preferences to that topic', async () => {
  assert.equal(isValidAiQuickRepliesSettings({ autoStrategy: 1 }), false);
  const comparison = ['openai', 'ollama'].map(provider => ({ provider, model: 'demo' }));
  const aiSuggestions = { enabled: true, provider: 'compare', autoStrategy: true, comparison,
    count: 3, tone: 'neutral', modes: ['next'] };
  assert.equal(getChatQuickRepliesAiSettings(aiSuggestions).smartPair, true);
  let request;
  const calls = [];
  let candidates = comparison.map(target => ({ ...target, adapter: { async generate() {
    calls.push(target.provider);
    return '["Check the logs","Run the tests","Inspect the report"]';
  } } }));
  const service = createQuickReplySuggestionService({
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true, aiSuggestions } }),
    loadChat: async id => ({ id, workspaceId: 'demo' }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: request } },
      { seq: 2, rec: { kind: 'assistantText', text: 'Ready.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  const preference = topics => service.setPairPreferences('chat', [{ ...comparison[1], bonus: 0, topics }]);
  assert.equal(await preference({ coding: 0.2 }), false);
  assert.equal(await preference({ unknown: 0.1 }), false);
  assert.equal(await preference({ coding: 0.1 }), true);
  async function check(text, topic, mode, count) {
    request = text;
    const result = await service.getSuggestions('chat', { force: true });
    const selection = service.lastSelection();
    assert.equal(selection.topic, topic);
    assert.equal(selection.mode, mode);
    assert.equal(result.items[0].sources[0].topic, topic);
    assert.equal(calls.length, count);
    if (mode === 'economy') assert.equal(calls[0], 'ollama');
    calls.length = 0;
    const local = selection.ranking.find(row => row.provider === 'ollama');
    if (local) assert.equal(local.bonus, topic === 'coding' ? 0.1 : 0);
  }
  await check('Co dalej?', 'general', 'economy', 1);
  await check('Napisz kod', 'coding', 'adaptive', 1);
  await check('Zaplanuj etapy', 'planning', 'adaptive', 1);
  await check('Napraw błędy', 'diagnostics', 'parallel', 2);
  await check('x'.repeat(161), 'general', 'adaptive', 1);
  candidates = candidates.slice(0, 1);
  await check('Co dalej?', 'general', 'adaptive', 1);
  assert.deepEqual(service.modeStats().map(row => row.turns), [1, 4, 1]);
});

test('trusted steps defer prewarming, count automatic calls once and retain the tenth AI turn', async () => {
  let calls = 0;
  let seq = 2;
  let summaryMode = 'on_title_change';
  const comparison = ['openai', 'gemini'].map(provider => ({ provider, model: 'demo' }));
  const candidates = comparison.map(m => ({ ...m, adapter: {
    async generate({ onCost }) { calls++; onCost(0.002); return '["Run tests"]'; },
  } }));
  const service = createQuickReplySuggestionService({
    loadSettings: () => ({ autoTitle: { mode: 'off' }, chatQuickReplies: { enabled: true,
      aiSuggestions: { enabled: true, provider: 'compare', smartPair: true, comparison, summaryMode, modes: ['next'] } } }),
    loadChat: async id => ({ id }),
    readHistoryPage: async () => ({ events: [{ seq: 1, rec: { kind: 'localUser', text: 'Next?' } },
      { seq, rec: { kind: 'assistantText', text: 'I recommend a new plan.' } }] }),
    resolveProvider: () => ({ ok: true, ...candidates[0], candidates }),
  });
  const read = options => service.getSuggestions('demo', options);
  await read({ localStep: 'execute' });
  assert.equal(calls, 2);
  assert.equal(await service.setPairPreferences('demo', [], ['execute']), true);
  for (seq = 3; seq <= 11; seq++) {
    assert.equal((await read({ prewarm: true })).source, 'deferred');
    assert.equal((await read({ localStep: 'execute' })).source, 'local_step');
    assert.equal((await read({ localStep: 'execute' })).source, 'local_step');
  }
  assert.equal(calls, 2);
  const local = service.modeStats().find(row => row.mode === 'local');
  assert.equal(local.saved, 18);
  assert.ok(Math.abs(local.usd - 0.036) < 1e-8);
  await read({ localStep: 'execute' });
  assert.equal(calls, 4);
  seq++;
  await read({ localStep: 'execute' });
  await read({ force: true });
  assert.equal(calls, 6);
  seq++;
  await Promise.all([read({ prewarm: true }), read({})]);
  assert.equal(calls, 8);
  seq++;
  summaryMode = 'every_turn';
  await read({ prewarm: true });
  assert.equal(calls, 10, 'a shared summary still runs');
  assert.equal(service.modeStats().find(row => row.mode === 'local').saved, 20);
});
