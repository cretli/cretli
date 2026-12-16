/**
 * /api/chats/content-search on the chat search index: the response shape stays the one of the bounded scan
 * (tests/chat-content-search-http.test.js), scope and archived rules hold, tool text is never searched, and the
 * route falls back to the scan when the index is not ready or the query fails.
 */
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { after, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { appendChatHistoryEvents } = await import('../lib/persist/chat-history-persist.js');
const { registerChatsRoutes } = await import('../lib/routes/chats-routes.js');
const { widgetChatListScope } = await import('../lib/widget/widget-chat-scope.ts');
const { createChatSearchQuery } = await import('../lib/chat-search/query.js');
const { CONTENT_SEARCH_MAX_RESULTS, CONTENT_SEARCH_SNIPPET_CHARS } = await import('../lib/chat-content-search.js');
const { buildCorpusIndex } = await import('./helpers/chat-search-corpus.js');

const wsA = '/work/idx-a';
const wsB = '/work/idx-b';
const rows = [
  { id: 'ia-1', title: 'Billing export', workspaceFile: wsA, agentTransport: 'opencode', updatedAt: '2026-03-01T00:00:00.000Z' },
  { id: 'ia-2', title: 'Login bug', workspaceFile: wsA, agentTransport: 'opencode', updatedAt: '2026-03-02T00:00:00.000Z' },
  { id: 'ia-arch', title: 'Old invoices', workspaceFile: wsA, agentTransport: 'opencode', archivedAt: '2026-01-01T00:00:00.000Z' },
  { id: 'ib-1', title: 'Other workspace', workspaceFile: wsB, agentTransport: 'opencode' },
  ...Array.from({ length: 12 }, (_, i) => ({ id: `im-${i}`, title: `Many ${i}`, workspaceFile: wsA, agentTransport: 'opencode', updatedAt: '2026-02-01T00:00:00.000Z' })),
];
await seedChatRows(rows);
// History rows only feed the fallback scan; the index below holds the same text.
const say = (chatId, text) => appendChatHistoryEvents(chatId, 'sess-idx', [{ rec: { kind: 'localUser', text } }]);
await say('ia-1', 'Please fix the zebraledger export for March.');
await say('ia-2', 'The zebraledger login redirect loops.');

const corpus = [
  { id: 'ia-1', events: [['user', 'Please fix the zebraledger export for March.']] },
  { id: 'ia-2', events: [['user', 'The zebraledger login redirect loops.'], ['tool', 'grep toolonlymarker']] },
  { id: 'ia-arch', archived: true, events: [['user', 'Archived zebraledger discussion.']] },
  { id: 'ib-1', events: [['user', 'Secret zebraledger of another workspace.']] },
  { id: 'ia-tool', events: [['tool', 'echo toolonlymarker']] },
  ...Array.from({ length: 12 }, (_, i) => ({ id: `im-${i}`, events: [['assistant', `needleword ${'long padding text '.repeat(40)} end ${i}`]] })),
].map((c) => ({ title: c.id, workspace: 'k', harness: 'opencode', lastActivityAt: '2026-03-01T00:00:00.000Z', ...c }));
const { db } = buildCorpusIndex({ chats: corpus });
const engine = createChatSearchQuery(db);

let deps = { search: (p) => engine.search(p), status: async () => ({ state: 'ready', stale: false, backfill_pct: 100 }) };
const app = express();
registerChatsRoutes(app, {
  widgetChatListScope, dataDir: '', agentSessions: new Map(), agentCmd: '', agentModel: '',
  workspaceDirForAgent: () => '/tmp', getCurrentWorkspaceFile: () => null, getCurrentCwd: () => '/tmp',
  buildAgentSpawnEnv: () => ({}),
  chatSearch: { search: (p) => deps.search(p), status: () => deps.status() },
});
const server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
const port = server.address().port;
const getJson = async (query) => {
  const response = await fetch(`http://127.0.0.1:${port}/api/chats/content-search?${query}`);
  return { status: response.status, body: await response.json() };
};
const ws = (file, extra = '') => `workspaceFile=${encodeURIComponent(file)}${extra}`;

after(() => {
  server.close();
  db.close();
  removeIsolatedDataDir();
  registerChatsBackendTeardown();
});

it('answers from the index with the scan response shape', async () => {
  const found = await getJson(`q=zebraledger&${ws(wsA)}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.engine, 'index');
  assert.equal(found.body.ok, true);
  assert.equal(found.body.untrusted, true);
  assert.equal(found.body.query, 'zebraledger');
  assert.deepEqual(Object.keys(found.body).sort(), ['engine', 'ok', 'query', 'results', 'scannedChats', 'timedOut', 'truncated', 'untrusted']);
  assert.deepEqual(found.body.results.map((r) => r.chatId).sort(), ['ia-1', 'ia-2']);
  for (const row of found.body.results) {
    assert.deepEqual(Object.keys(row).sort(), ['at', 'chatId', 'snippet', 'title']);
    assert.match(row.snippet, /zebraledger/);
    assert.ok(Number.isFinite(Date.parse(row.at)), 'hit carries a time');
  }
  assert.equal(found.body.results.find((r) => r.chatId === 'ia-2').title, 'Login bug', 'title comes from the chat list');
  assert.equal(found.body.timedOut, false);
  assert.ok(!JSON.stringify(found.body).includes('Secret'), 'another workspace never leaks');
});

it('keeps the archived rule, ignores tool text and caps results and snippets', async () => {
  const withArchived = await getJson(`q=zebraledger&${ws(wsA, '&archived=include')}`);
  assert.deepEqual(withArchived.body.results.map((r) => r.chatId).sort(), ['ia-1', 'ia-2', 'ia-arch']);
  assert.equal((await getJson(`q=toolonlymarker&${ws(wsA)}`)).body.results.length, 0);
  const many = await getJson(`q=needleword&${ws(wsA)}`);
  assert.equal(many.body.engine, 'index');
  assert.equal(many.body.results.length, CONTENT_SEARCH_MAX_RESULTS);
  assert.equal(many.body.truncated, true);
  assert.ok(many.body.results.every((r) => r.snippet.length <= CONTENT_SEARCH_SNIPPET_CHARS && !/\s{2,}/.test(r.snippet)));
  assert.equal((await getJson(`q=z&${ws(wsA)}`)).status, 400, 'validation is unchanged');
  assert.equal((await getJson('q=zebraledger')).status, 400, 'a workspace is still required');
});

it('falls back to the bounded scan when the index is not ready or fails', async () => {
  const saved = deps;
  try {
    deps = { ...saved, status: async () => ({ state: 'backfill', stale: true, backfill_pct: 30 }) };
    const backfill = await getJson(`q=zebraledger&${ws(wsA)}`);
    assert.equal(backfill.body.engine, 'scan');
    assert.deepEqual(backfill.body.results.map((r) => r.chatId), ['ia-2', 'ia-1']);
    assert.deepEqual(Object.keys(backfill.body.results[0]).sort(), ['at', 'chatId', 'snippet', 'title']);

    deps = { ...saved, search: () => { throw new Error('worker died'); } };
    const failed = await getJson(`q=zebraledger&${ws(wsA)}`);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.engine, 'scan');
    assert.equal(failed.body.results.length, 2);

    deps = { ...saved, status: async () => ({ state: 'unavailable', stale: true }) };
    assert.equal((await getJson(`q=zebraledger&${ws(wsA)}`)).body.engine, 'scan');
  } finally {
    deps = saved;
  }
});
