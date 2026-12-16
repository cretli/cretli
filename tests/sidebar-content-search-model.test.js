import assert from 'node:assert/strict';
import {
  buildContentSearchQuery,
  chatSearchInputValue,
  describeIndexStatus,
  normalizeChatSearchMode,
  resultHits,
  workspaceLabel,
} from '../app_front/features/sidebar/sidebarContentSearchModel.js';
import { pickHistorySeqTarget } from '../app_front/features/chat/history/revealHistorySeq.js';
import {
  noteChatSearchInput,
  readChatSearchInputValue,
  readChatSearchMode,
  readContentQuery,
  setContentQueryListener,
  writeChatSearchMode,
} from '../app_front/features/sidebar/sidebarChatSearchState.js';

// Query building: too short → no request; workspace scope by default; archive filter.
assert.equal(buildContentSearchQuery({ query: ' a ' }), null);
{
  const qs = new URLSearchParams(buildContentSearchQuery({
    query: '  adb   vpn ', workspaceFolder: '/ws/demo', workspaceFile: '/ws/demo.code-workspace',
  }));
  assert.equal(qs.get('q'), 'adb vpn');
  assert.equal(qs.get('scope'), 'workspace');
  assert.equal(qs.get('workspaceFolder'), '/ws/demo');
  assert.equal(qs.get('workspaceFile'), '/ws/demo.code-workspace');
  assert.equal(qs.get('archived'), 'include');
  assert.equal(qs.get('limit'), '20');
}
{
  const qs = new URLSearchParams(buildContentSearchQuery({
    query: 'adb', includeArchived: false, allWorkspaces: true, workspaceFolder: '/ws/demo',
  }));
  assert.equal(qs.get('scope'), 'all');
  assert.equal(qs.get('workspaceFolder'), null, 'all workspaces drops the caller workspace');
  assert.equal(qs.get('archived'), 'exclude');
}
// Without a known workspace the search falls back to every workspace instead of failing.
assert.equal(new URLSearchParams(buildContentSearchQuery({ query: 'adb' })).get('scope'), 'all');
assert.equal(new URLSearchParams(buildContentSearchQuery({ query: 'x'.repeat(400) })).get('q').length, 300);

// Index status mapping.
assert.deepEqual(describeIndexStatus({ state: 'backfill', backfill_pct: 42.7, stale: true }), { kind: 'building', pct: 42 });
assert.deepEqual(describeIndexStatus({ state: 'starting' }), { kind: 'building', pct: 0 });
assert.equal(describeIndexStatus({ state: 'ready', stale: false }).kind, 'ready');
assert.equal(describeIndexStatus({ state: 'ready', stale: true }).kind, 'stale');
assert.equal(describeIndexStatus({ state: 'source_unavailable', stale: true }).kind, 'stale');
assert.equal(describeIndexStatus({ state: 'degraded', stale: true }).kind, 'degraded');
for (const state of ['unavailable', 'failed', 'closed']) assert.equal(describeIndexStatus({ state }).kind, 'unavailable');
assert.equal(describeIndexStatus(null).kind, 'unknown');
assert.equal(describeIndexStatus({ state: 'backfill', backfill_pct: 250 }).pct, 100);

// Modes and labels.
assert.equal(normalizeChatSearchMode('content'), 'content');
assert.equal(normalizeChatSearchMode('anything'), 'titles');
assert.equal(workspaceLabel('/home/u/www/cretli/'), 'cretli');
assert.equal(workspaceLabel('C:\\work\\demo.code-workspace'), 'demo');
assert.equal(workspaceLabel(''), '');

// Hits: title hits have no seq; a family hit opens its own chat.
assert.deepEqual(resultHits({
  chat_id: 'a',
  hits: [
    { seq: 0, role: 'title', snippet: 'T', pointer: null },
    { seq: 12, role: 'user', snippet: 'hello', trimmed: true },
    { seq: 3, role: 'assistant', snippet: 'child', chat_id: 'b' },
  ],
}), [
  { chatId: 'a', seq: null, role: 'title', snippet: 'T', trimmed: false },
  { chatId: 'a', seq: 12, role: 'user', snippet: 'hello', trimmed: true },
  { chatId: 'b', seq: 3, role: 'assistant', snippet: 'child', trimmed: false },
]);
assert.deepEqual(resultHits(null), []);

// Seq target: exact card, else the nearest earlier card, else -1 (older page needed).
assert.equal(pickHistorySeqTarget([5, 7, 9], 7), 1);
assert.equal(pickHistorySeqTarget([5, 7, 9], 8), 1);
assert.equal(pickHistorySeqTarget([9, 5, 7], 100), 0);
assert.equal(pickHistorySeqTarget([5, 7, 9], 4), -1);
assert.equal(pickHistorySeqTarget([], 4), -1);
assert.equal(pickHistorySeqTarget([0, Number.NaN, 3], 4), 2);

// Input ownership: each mode shows its own query (review R1A1-F1 / F3).
assert.equal(chatSearchInputValue({ mode: 'titles', titleQuery: 'fix', contentQuery: 'apk vpn' }), 'fix');
assert.equal(chatSearchInputValue({ mode: 'content', titleQuery: 'fix', contentQuery: 'apk vpn' }), 'apk vpn');
assert.equal(chatSearchInputValue({ mode: 'bogus', titleQuery: 'fix' }), 'fix');
{
  // No localStorage in Node: the mode defaults to titles and writes stay in memory.
  assert.equal(readChatSearchMode(), 'titles');
  /** @type {string[]} */
  const heard = [];
  setContentQueryListener((q) => heard.push(q));
  noteChatSearchInput('typed in titles');
  assert.equal(readContentQuery(), '', 'title-mode input never becomes the content query');
  assert.deepEqual(heard, []);
  assert.equal(writeChatSearchMode('content'), 'content');
  assert.equal(readChatSearchInputValue('fixture title'), '', 'content mode starts with its own empty query');
  noteChatSearchInput('  apk  vpn ');
  assert.equal(readContentQuery(), '  apk  vpn ', 'the typed text is kept as typed');
  assert.equal(readChatSearchInputValue('fixture title'), '  apk  vpn ');
  assert.deepEqual(heard, ['apk vpn'], 'the panel hears the normalized query');
  writeChatSearchMode('titles');
  assert.equal(readChatSearchInputValue('fixture title'), 'fixture title', 'switching back restores the title query');
  writeChatSearchMode('content');
  assert.equal(readChatSearchInputValue('fixture title'), '  apk  vpn ', 'and the content query survives the round trip');
  setContentQueryListener(null);
  writeChatSearchMode('titles');
}

console.log('sidebar-content-search-model.test.js: ok');
