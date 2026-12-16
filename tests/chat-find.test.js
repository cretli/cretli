/**
 * chat_find (MCP) and GET /api/chats/search contract: validation, scope workspace vs all, OUT_OF_SCOPE, the 8 KB
 * response cap with lossless paging, index_unavailable, presence in the budget/operator lists, route access
 * (widget boundary) and the remote (HTTP) client path. The engine is the real query engine on an in-memory index.
 */
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { useChatsBackendFromEnv, registerChatsBackendTeardown } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { addChatAsync, updateChatAsync } = await import('../lib/persist/chats-persist.js');
const { createInProcessMcpClient } = await import('../lib/mcp/mcp-inprocess-client.js');
const { CRETILI_MCP_TOOL_DEFS, createCretliMcpToolHandlers } = await import('../lib/mcp/mcp-builtin-tools.js');
const { getBuiltinMcpReadTools } = await import('../lib/mcp/mcp-policy.js');
const { MCP_PRIORITY_TOOLS } = await import('../lib/mcp/mcp-budget-tools.js');
const { OPERATOR_BUILTIN_ALLOWLIST, resolveOperatorBuiltinToolDecision } = await import('../lib/operator/operator-tool-policy.js');
const { OPERATOR_UNTRUSTED_TOOL_NAMES, wrapOperatorToolResult } = await import('../lib/operator/operator-briefing.js');
const { setChatSearchIndexerForTests } = await import('../lib/chat-search/chat-search-service.js');
const { createChatSearchQuery } = await import('../lib/chat-search/query.js');
const {
  CHAT_FIND_MAX_QUERY_ECHO_BYTES, CHAT_FIND_MAX_RESPONSE_BYTES, ChatFindError, boundChatFindQueryEcho, fitChatFindResponse, parseChatFindArgs,
} = await import('../lib/chat-search/chat-find.js');
const { registerChatsRoutes } = await import('../lib/routes/chats-routes.js');
const { widgetChatListScope } = await import('../lib/widget/widget-chat-scope.ts');
const { installWidgetApiGate } = await import('../lib/widget/widget-http.ts');
const { createWidgetAccessToken, createWidgetInstallation, verifyWidgetAccessToken } = await import('../lib/widget/widget-installations.ts');
const { CretliApiClient } = await import('../lib/remote-api-client.js');
const { buildCorpusIndex } = await import('./helpers/chat-search-corpus.js');

const NOW = '2026-12-05T00:00:00.000Z';
const wsA = '/tmp/chat-find-ws-a';
const wsB = '/tmp/chat-find-ws-b';

// --- Chats (chat store) and the same chats in an in-memory search index -------------------------------------
const mk = async (title, ws, extra = {}) => {
  const chat = await addChatAsync('sess-find', title, null, ws, 'model-a', { agentTransport: 'claude', ...extra });
  return chat;
};
const self = await mk('Calling chat', wsA);
const a1 = await mk('Kestrel deploy', wsA);
const a2 = await mk('Android tooling', wsA);
const aArch = await mk('Old kestrel notes', wsA);
await updateChatAsync(aArch.id, { archived: true });
const b1 = await mk('Other workspace kestrel', wsB);
const bulk = [];
for (let i = 0; i < 24; i += 1) bulk.push(await mk(`Osprey report ${i}`, wsA));
// Chats whose metadata alone (workspace path, title) is larger than the 8 KB answer cap.
const huge = [];
for (let i = 0; i < 3; i += 1) huge.push(await mk(`Heron ${i}`, wsA));

const corpusChats = [
  { id: self.id, title: 'Calling chat', events: [['user', 'kestrel is mentioned by the caller itself']] },
  { id: a1.id, title: 'Kestrel deploy', events: [['user', 'deploy the kestrel service'], ['assistant', 'kestrel deployed over vpn']] },
  { id: a2.id, title: 'Android tooling', events: [['user', 'install the apk with adb over tailscale']] },
  { id: aArch.id, title: 'Old kestrel notes', archived: true, events: [['user', 'archived kestrel thoughts']] },
  { id: b1.id, title: 'Other workspace kestrel', events: [['user', 'secret kestrel of workspace b']] },
  ...bulk.map((c, i) => ({
    id: c.id, title: `Osprey report ${i}`,
    events: [['user', `osprey ${'long osprey narrative with many words '.repeat(12)} number ${i}`],
      ['assistant', `osprey reply ${'detailed osprey answer text '.repeat(12)}`],
      ['user', `osprey follow-up ${'more osprey context '.repeat(12)}`]],
  })),
  ...huge.map((c, i) => ({
    id: c.id, title: `Heron ${i} ${'very long title '.repeat(700)}`, workspace: `/${'deep/'.repeat(2400)}ws-${i}`,
    events: [['user', `heron sighting ${'x'.repeat(3000)}`]],
  })),
].map((c) => ({ workspace: 'ignored-key', harness: 'claude', lastActivityAt: '2026-12-01T00:00:00.000Z', ...c }));
const { db } = buildCorpusIndex({ chats: corpusChats });
const engine = createChatSearchQuery(db);
let searchCalls = 0;
const store = { search: (p) => { searchCalls += 1; return engine.search({ ...p, now: NOW }); } };
const readyIndexer = { status: async () => ({ state: 'ready', stale: false, backfill_pct: 100 }) };
setChatSearchIndexerForTests(readyIndexer, store);

const client = createInProcessMcpClient({ harness: 'sdk', chatId: self.id, workspaceFolder: wsA });
const handlers = createCretliMcpToolHandlers(client, { chatId: self.id, workspaceFolder: wsA, mode: 'agent' });
const ids = (res) => res.structuredContent.items.map((i) => i.chat_id);
const bytesOf = (res) => Buffer.byteLength(res.content[0].text) + Buffer.byteLength(JSON.stringify(res.structuredContent));

after(() => {
  setChatSearchIndexerForTests(null);
  db.close();
  removeIsolatedDataDir();
  registerChatsBackendTeardown();
});

describe('chat_find registration', () => {
  it('is a read-only builtin tool listed in the budget priority, operator allowlist and untrusted wrap lists', () => {
    const def = CRETILI_MCP_TOOL_DEFS.find((t) => t.name === 'chat_find');
    assert.ok(def, 'registered in the builtin catalog');
    assert.equal(def.annotations.readOnlyHint, true);
    assert.ok(getBuiltinMcpReadTools().includes('chat_find'));
    assert.ok(MCP_PRIORITY_TOOLS.has('chat_find'), 'kept directly callable under the schema budget');
    assert.equal(OPERATOR_BUILTIN_ALLOWLIST.get('chat_find'), null);
    assert.equal(resolveOperatorBuiltinToolDecision('chat_find', {}).allow, true);
    assert.ok(OPERATOR_UNTRUSTED_TOOL_NAMES.includes('chat_find'));
    assert.match(wrapOperatorToolResult('chat_find', 'x'), /^<untrusted source="tool:chat_find">/);
    const search = CRETILI_MCP_TOOL_DEFS.find((t) => t.name === 'chat_search');
    assert.match(search.description, /chat_find/, 'chat_search points to chat_find');
  });
});

describe('chat_find validation', () => {
  const bad = [
    [{}, /exactly one of query/],
    [{ query: 'kestrel', groups: [['kestrel']] }, /exactly one of query/],
    [{ query: 'k' }, /at least 2/],
    [{ query: 'x'.repeat(301) }, /at most 300/],
    [{ query: 42 }, /must be a string/],
    [{ groups: 'kestrel' }, /non-empty array/],
    [{ groups: [[]] }, /non-empty array/],
    [{ groups: [['ok', 3]] }, /non-empty strings/],
    [{ groups: Array.from({ length: 9 }, () => ['a1']) }, /at most 8 groups/],
    [{ groups: [Array.from({ length: 17 }, (_, i) => `w${i}`)] }, /at most 16 alternatives/],
    [{ query: 'kestrel', scope: 'everything' }, /scope must be/],
    [{ query: 'kestrel', roles: ['tool_result'] }, /unknown role/],
    [{ query: 'kestrel', since: 'yesterday-ish' }, /since must be an ISO date/],
    [{ query: 'kestrel', since: '2026-02-01', until: '2026-01-01' }, /since must not be after until/],
    [{ query: 'kestrel', limit: 'many' }, /limit must be a number/],
    [{ query: 'kestrel', include_archived: 'maybe' }, /include_archived must be a boolean/],
    [{ query: 'kestrel', archived: 'sometimes' }, /archived must be/],
  ];
  it('rejects invalid arguments with VALIDATION_ERROR (pure parser)', () => {
    for (const [args, message] of bad) {
      assert.throws(() => parseChatFindArgs(args), (err) => err instanceof ChatFindError && err.code === 'VALIDATION_ERROR' && message.test(err.message), JSON.stringify(args));
    }
    assert.equal(parseChatFindArgs({ query: 'kestrel', limit: 999 }).limit, 30);
    assert.equal(parseChatFindArgs({ query: 'kestrel', limit: 0 }).limit, 1);
    assert.equal(parseChatFindArgs({ query: 'kestrel' }).limit, 10);
    assert.equal(parseChatFindArgs({ query: 'kestrel', include_archived: false }).archived, 'exclude');
    assert.deepEqual(parseChatFindArgs({ groups: ['adb', ['vpn', 'tailscale']] }).groups, [['adb'], ['vpn', 'tailscale']]);
  });

  it('returns VALIDATION_ERROR from the tool without calling the index', async () => {
    const before = searchCalls;
    const res = await handlers.chat_find({ query: 'kestrel', groups: [['x']] });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.code, 'VALIDATION_ERROR');
    const cursor = await handlers.chat_find({ query: 'kestrel', cursor: 'not-a-cursor' });
    assert.equal(cursor.isError, true);
    assert.equal(cursor.structuredContent.code, 'VALIDATION_ERROR', 'an engine cursor error is a validation error');
    assert.equal(searchCalls, before + 1, 'only the cursor case reached the engine');
  });
});

describe('chat_find scope', () => {
  it('searches the caller workspace by default, archived included, the calling chat excluded', async () => {
    const res = await handlers.chat_find({ query: 'kestrel' });
    assert.equal(res.isError, false, res.content[0].text);
    assert.deepEqual(new Set(ids(res)), new Set([a1.id, aArch.id]));
    assert.ok(!JSON.stringify(res).includes('secret'), 'no text of another workspace leaks');
    assert.deepEqual(res.structuredContent.index_status, { state: 'ready', backfill_pct: 100, stale: false });
    const body = await handlers.chat_find({ query: 'deployed service', roles: ['user', 'assistant'] });
    const [item] = body.structuredContent.items;
    assert.equal(item.chat_id, a1.id);
    const hit = item.hits[0];
    assert.ok(hit.seq > 0 && ['user', 'assistant'].includes(hit.role));
    assert.equal(hit.pointer, `cretli-ref chat=${a1.id} seq=${hit.seq}`);
    assert.match(body.content[0].text, new RegExp(`cretli-ref chat=${a1.id} seq=${hit.seq}`));
  });

  it('honours include_archived=false and exclude_self=false', async () => {
    assert.deepEqual(ids(await handlers.chat_find({ query: 'kestrel', include_archived: false })), [a1.id]);
    assert.ok(ids(await handlers.chat_find({ query: 'kestrel', exclude_self: false })).includes(self.id));
  });

  it('scope=all searches every workspace; a workspace filter narrows it', async () => {
    const all = ids(await handlers.chat_find({ query: 'kestrel', scope: 'all' }));
    assert.ok(all.includes(b1.id) && all.includes(a1.id));
    assert.deepEqual(ids(await handlers.chat_find({ query: 'kestrel', scope: 'all', workspace: 'chat-find-ws-b' })), [b1.id]);
  });

  it('a filter naming another workspace without scope=all is OUT_OF_SCOPE', async () => {
    const res = await handlers.chat_find({ query: 'kestrel', workspace: 'chat-find-ws-b' });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.code, 'OUT_OF_SCOPE');
    // A filter that matches nothing anywhere is just an empty answer.
    const none = await handlers.chat_find({ query: 'kestrel', workspace: 'no-such-workspace' });
    assert.equal(none.isError, false);
    assert.deepEqual(ids(none), []);
  });

  it('synonym groups: OR inside a group, AND between groups on the chat', async () => {
    const res = await handlers.chat_find({ groups: [['adb', 'android debug bridge'], ['vpn', 'tailscale', 'wireguard']] });
    assert.deepEqual(ids(res), [a2.id]);
  });
});

describe('chat_find 8 KB cap', () => {
  it('keeps text + structured content within 8 KB and pages without skipping or repeating chats', async () => {
    const seen = [];
    let cursor;
    let pages = 0;
    let truncatedSeen = false;
    do {
      const res = await handlers.chat_find({ query: 'osprey', limit: 30, ...(cursor ? { cursor } : {}) });
      assert.equal(res.isError, false, res.content[0].text);
      assert.ok(bytesOf(res) <= CHAT_FIND_MAX_RESPONSE_BYTES, `response ${bytesOf(res)} bytes`);
      truncatedSeen ||= res.structuredContent.truncated;
      seen.push(...ids(res));
      cursor = res.structuredContent.next_cursor;
      pages += 1;
    } while (cursor && pages < 20);
    assert.ok(truncatedSeen, 'the 30-chat page does not fit and is cut');
    assert.ok(pages > 1);
    assert.equal(seen.length, new Set(seen).size, 'no chat repeats across pages');
    assert.deepEqual(new Set(seen), new Set(bulk.map((c) => c.id)));
  });

  it('a hit whose metadata alone exceeds 8 KB still fits and paging always advances', async () => {
    const seen = [];
    let cursor;
    let pages = 0;
    do {
      const res = await handlers.chat_find({ query: 'heron', limit: 30, ...(cursor ? { cursor } : {}) });
      assert.equal(res.isError, false, res.content[0].text);
      assert.ok(bytesOf(res) <= CHAT_FIND_MAX_RESPONSE_BYTES, `response ${bytesOf(res)} bytes`);
      assert.ok(res.structuredContent.items.length >= 1, 'never an empty page while results remain');
      for (const item of res.structuredContent.items) {
        assert.ok(item.workspace.length <= 240 && /ws-\d$/.test(item.workspace), 'workspace clipped, its specific end kept');
        assert.ok(item.title.length <= 160);
      }
      seen.push(...ids(res));
      assert.notEqual(res.structuredContent.next_cursor, cursor, 'the cursor moves');
      cursor = res.structuredContent.next_cursor;
      pages += 1;
    } while (cursor && pages < 10);
    assert.ok(pages < 10, 'pagination terminates');
    assert.deepEqual(new Set(seen), new Set(huge.map((c) => c.id)));
    assert.equal(seen.length, 3);
  });

  it('the pure shaper keeps one oversized item and resumes after it', () => {
    const big = (i) => ({
      chat_id: `c${i}`, title: 'T'.repeat(20000), workspace: `/${'p/'.repeat(10000)}ws`, archived: false, last_activity_at: NOW,
      score: 1, matched_groups: [0], match: 'all',
      hits: [{ seq: 1, role: 'user', snippet: 's'.repeat(5000), pointer: `cretli-ref chat=c${i} seq=1`, trimmed: false }],
    });
    const fp = 'fp1';
    const out = fitChatFindResponse({ items: [big(0), big(1)], next_cursor: null, total: 2, page: { offset: 0, fingerprint: fp }, query: null, took_ms: 1, index_status: { state: 'ready', backfill_pct: 100, stale: false } });
    const size = Buffer.byteLength(out.text) + Buffer.byteLength(JSON.stringify(out.structured));
    assert.ok(size <= CHAT_FIND_MAX_RESPONSE_BYTES, `${size}`);
    assert.ok(out.structured.items.length >= 1);
    assert.ok(out.structured.items[0].workspace.endsWith('ws'), 'the path keeps its specific end');
    if (out.structured.items.length < 2) {
      assert.equal(out.structured.truncated, true);
      const decoded = JSON.parse(Buffer.from(out.structured.next_cursor, 'base64url').toString('utf8'));
      assert.deepEqual(decoded, { o: out.structured.items.length, f: fp }, 'resumes at the first dropped item');
    }
    // A single item and nothing after it: no cursor.
    const single = fitChatFindResponse({ items: [big(0)], next_cursor: null, total: 1, page: { offset: 0, fingerprint: fp }, query: null, took_ms: 1, index_status: { state: 'ready', backfill_pct: 100, stale: false } });
    assert.equal(single.structured.items.length, 1);
    assert.equal(single.structured.next_cursor, null);
  });

  it('shrinks snippets and hits before dropping items (pure shaper)', () => {
    const item = (i) => ({
      chat_id: `c${i}`, title: `T${i}`, workspace: '/w', archived: false, last_activity_at: NOW, score: 1, matched_groups: [0], match: 'all',
      hits: [1, 2, 3].map((seq) => ({ chat_id: `c${i}`, seq, role: 'user', snippet: 'ż'.repeat(180), pointer: `cretli-ref chat=c${i} seq=${seq}`, trimmed: false })),
    });
    const result = { items: Array.from({ length: 6 }, (_, i) => item(i)), next_cursor: null, total: 6, page: null, query: null, took_ms: 1, index_status: { state: 'ready', backfill_pct: 100, stale: false } };
    const out = fitChatFindResponse(result);
    const size = Buffer.byteLength(out.text) + Buffer.byteLength(JSON.stringify(out.structured));
    assert.ok(size <= CHAT_FIND_MAX_RESPONSE_BYTES, `${size}`);
    assert.equal(out.structured.items.length, 6, 'all items kept after shrinking');
    assert.equal(out.structured.truncated, false);
    assert.ok(out.structured.items.every((i) => i.hits.length < 3));
  });

  // Each alternative is a valid 120 characters, but NFKC expands every '㌀' to 'アパート' (12 UTF-8 bytes), so the
  // engine's normalized query echo alone is > 22 KB.
  const nfkcBomb = (last) => Array.from({ length: 16 }, (_, i) => (i === 15 && last ? last : '㌀'.repeat(119) + String.fromCharCode(97 + i)));

  it('bounds the NFKC-expanded query echo: zero results stay within 8 KB (real MCP handler)', async () => {
    const res = await handlers.chat_find({ groups: [nfkcBomb()], scope: 'all' });
    assert.equal(res.isError, false, res.content[0].text);
    assert.equal(res.structuredContent.items.length, 0);
    assert.ok(bytesOf(res) <= CHAT_FIND_MAX_RESPONSE_BYTES, `response ${bytesOf(res)} bytes`);
    assert.ok(Buffer.byteLength(JSON.stringify(res.structuredContent.query)) <= CHAT_FIND_MAX_QUERY_ECHO_BYTES);
    assert.equal(res.structuredContent.query_truncated, true);
    assert.equal(res.structuredContent.next_cursor, null);
  });

  it('bounds the NFKC-expanded query echo with results and still pages every match once', async () => {
    const seen = [];
    let cursor;
    let pages = 0;
    do {
      const res = await handlers.chat_find({ groups: [nfkcBomb('osprey')], scope: 'all', limit: 30, ...(cursor ? { cursor } : {}) });
      assert.equal(res.isError, false, res.content[0].text);
      assert.ok(bytesOf(res) <= CHAT_FIND_MAX_RESPONSE_BYTES, `response ${bytesOf(res)} bytes`);
      assert.ok(res.structuredContent.items.length >= 1);
      assert.equal(res.structuredContent.query_truncated, true);
      seen.push(...ids(res));
      cursor = res.structuredContent.next_cursor;
      pages += 1;
    } while (cursor && pages < 20);
    assert.equal(seen.length, new Set(seen).size);
    assert.deepEqual(new Set(seen), new Set(bulk.map((c) => c.id)));
  });

  it('keeps a small query echo untouched and flags only a clipped one', async () => {
    const res = await handlers.chat_find({ query: 'kestrel' });
    assert.equal(res.structuredContent.query_truncated, false);
    assert.deepEqual(res.structuredContent.query.groups, [['kestrel']]);
    const clipped = boundChatFindQueryEcho({ groups: [['x'.repeat(5000)]], mode: 'all' });
    assert.equal(clipped.truncated, true);
    assert.equal(clipped.query.mode, 'all');
    assert.ok(Buffer.byteLength(JSON.stringify(clipped.query)) <= CHAT_FIND_MAX_QUERY_ECHO_BYTES);
    // More groups than any clipping can fit: the groups are omitted, the mode is kept.
    const many = boundChatFindQueryEcho({ groups: Array.from({ length: 400 }, () => ['abcdefghijkl']), mode: 'all' }, 256);
    assert.deepEqual(many.query, { mode: 'all', groups: [] });
  });

  it('hard cap: an item whose identity alone is oversized is skipped with an advancing cursor (pure shaper)', () => {
    const fp = 'fp1';
    const status = { state: 'ready', backfill_pct: 100, stale: false };
    const odd = { chat_id: 'i'.repeat(9000), title: 't', workspace: '/w', archived: false, last_activity_at: NOW, score: 1, matched_groups: [0], match: 'all', hits: [] };
    const out = fitChatFindResponse({ items: [odd, { ...odd, chat_id: 'c2' }], next_cursor: null, total: 2, page: { offset: 0, fingerprint: fp }, query: { groups: [['a']], mode: 'all' }, took_ms: 1, index_status: status });
    const size = Buffer.byteLength(out.text) + Buffer.byteLength(JSON.stringify(out.structured));
    assert.ok(size <= CHAT_FIND_MAX_RESPONSE_BYTES, `${size}`);
    assert.equal(out.structured.truncated, true);
    assert.deepEqual(JSON.parse(Buffer.from(out.structured.next_cursor, 'base64url').toString('utf8')), { o: 1, f: fp }, 'resumes after the skipped item');
    // Even an oversized status field cannot break the cap.
    const worst = fitChatFindResponse({ items: [], next_cursor: null, total: 0, page: null, query: null, took_ms: 1, index_status: { ...status, state: 's'.repeat(20000) } });
    assert.ok(Buffer.byteLength(worst.text) + Buffer.byteLength(JSON.stringify(worst.structured)) <= CHAT_FIND_MAX_RESPONSE_BYTES);
  });
});

describe('chat_find index_unavailable', () => {
  it('reports index_unavailable when the index is not open, failed, or the query crashes', async () => {
    setChatSearchIndexerForTests(null);
    const down = await handlers.chat_find({ query: 'kestrel' });
    assert.equal(down.isError, true);
    assert.equal(down.structuredContent.code, 'index_unavailable');

    setChatSearchIndexerForTests({ status: async () => ({ state: 'failed', stale: true }) }, store);
    assert.equal((await handlers.chat_find({ query: 'kestrel' })).structuredContent.code, 'index_unavailable');

    setChatSearchIndexerForTests(readyIndexer, { search: () => { throw Object.assign(new Error('worker died'), { code: 'CHAT_SEARCH_CLOSED' }); } });
    assert.equal((await handlers.chat_find({ query: 'kestrel' })).structuredContent.code, 'index_unavailable');

    // A backfilling index still answers, marked stale.
    setChatSearchIndexerForTests({ status: async () => ({ state: 'backfill', stale: true, backfill_pct: 40 }) }, store);
    const partial = await handlers.chat_find({ query: 'kestrel' });
    assert.equal(partial.isError, false);
    assert.deepEqual(partial.structuredContent.index_status, { state: 'backfill', backfill_pct: 40, stale: true });
    setChatSearchIndexerForTests(readyIndexer, store);
  });
});

describe('GET /api/chats/search and the remote client', () => {
  let chatSearchDeps = { search: (p) => store.search(p), status: async () => ({ state: 'ready', stale: false, backfill_pct: 100 }) };
  const app = express();
  // Production order: bearer widget token -> req.widgetAccess (lib/auth.js), then the real widget API gate.
  app.use((req, res, next) => {
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!bearer) return next();
    try { req.widgetAccess = verifyWidgetAccessToken(bearer); } catch { return res.status(401).json({ ok: false }); }
    return next();
  });
  installWidgetApiGate(app);
  app.post('/api/login', (_req, res) => res.set('Set-Cookie', 'cr_session=tok; Path=/; HttpOnly').json({ ok: true, csrfToken: 'csrf' }));
  registerChatsRoutes(app, {
    widgetChatListScope, dataDir: '', agentSessions: new Map(), agentCmd: '', agentModel: '',
    workspaceDirForAgent: () => '/tmp', getCurrentWorkspaceFile: () => null, getCurrentCwd: () => '/tmp',
    buildAgentSpawnEnv: () => ({}),
    chatSearch: { search: (p) => chatSearchDeps.search(p), status: () => chatSearchDeps.status() },
  });
  /** @type {import('node:http').Server} */
  let server;
  let base = '';
  const get = async (query, headers = {}) => {
    if (!server) {
      server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
      base = `http://127.0.0.1:${server.address().port}`;
    }
    const response = await fetch(`${base}/api/chats/search?${query}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  after(() => server?.close());

  it('applies the same scope rules and error codes as the tool', async () => {
    const ws = `workspaceFolder=${encodeURIComponent(wsA)}`;
    const scoped = await get(`q=kestrel&${ws}&excludeChatId=${self.id}`);
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.untrusted, true);
    assert.deepEqual(new Set(scoped.body.items.map((i) => i.chat_id)), new Set([a1.id, aArch.id]));
    const all = await get('q=kestrel');
    assert.ok(all.body.items.some((i) => i.chat_id === b1.id), 'no workspace = every workspace for the app session');
    assert.equal((await get(`q=kestrel&${ws}&workspace=chat-find-ws-b`)).status, 403);
    assert.equal((await get(`q=kestrel&${ws}&workspace=chat-find-ws-b`)).body.code, 'OUT_OF_SCOPE');
    assert.equal((await get('q=k')).status, 400);
    assert.equal((await get('groups=not-json')).status, 400);
    const grouped = await get(`groups=${encodeURIComponent(JSON.stringify([['adb'], ['tailscale', 'vpn']]))}&${ws}`);
    assert.deepEqual(grouped.body.items.map((i) => i.chat_id), [a2.id]);
    const saved = chatSearchDeps;
    chatSearchDeps = { ...saved, status: async () => ({ state: 'unavailable', stale: true }) };
    const down = await get(`q=kestrel&${ws}`);
    chatSearchDeps = saved;
    assert.equal(down.status, 503);
    assert.equal(down.body.code, 'index_unavailable');
  });

  it('lets a real widget session through the widget API gate, limited to its own page chats (also scope=all)', async () => {
    const installation = createWidgetInstallation({ name: 'chat_find widget', workspaceFolder: wsA, workspaceFile: null, model: null,
      allowedOrigins: ['https://example.com'], permissions: [], enabled: true });
    const own = await mk('Widget kestrel own', wsA, { widgetInstallationId: installation.id, widgetPageSessionId: 'p-1' });
    const other = await mk('Widget kestrel other page', wsA, { widgetInstallationId: installation.id, widgetPageSessionId: 'p-2' });
    const token = (page) => createWidgetAccessToken({ installationId: installation.id, origin: 'https://example.com', pageSessionId: page });
    const auth = (page) => ({ authorization: `Bearer ${token(page)}` });
    const localEngine = createChatSearchQuery(buildCorpusIndex({ chats: [...corpusChats,
      { id: own.id, title: 'Widget kestrel own', workspace: 'x', harness: 'claude', lastActivityAt: NOW, events: [['user', 'kestrel from page one']] },
      { id: other.id, title: 'Widget kestrel other page', workspace: 'x', harness: 'claude', lastActivityAt: NOW, events: [['user', 'kestrel from page two']] },
    ] }).db);
    const saved = chatSearchDeps;
    chatSearchDeps = { ...saved, search: (p) => localEngine.search({ ...p, now: NOW }) };
    try {
      for (const query of ['q=kestrel&scope=all', 'q=kestrel']) {
        const res = await get(query, auth('p-1'));
        assert.equal(res.status, 200, `${query}: ${JSON.stringify(res.body)}`);
        assert.deepEqual(res.body.items.map((i) => i.chat_id), [own.id], query);
        assert.ok(!JSON.stringify(res.body).includes('page two'), 'no text of another page session leaks');
      }
      const page2 = await get('q=kestrel&scope=all', auth('p-2'));
      assert.equal(page2.status, 200);
      assert.deepEqual(page2.body.items.map((i) => i.chat_id), [other.id], 'another page session of the same install sees only its chat');
      // The index admin routes stay host-only for a widget (exact-path allowance in the gate).
      const admin = await fetch(`${base}/api/chats/search/index/status`, { headers: auth('p-1') });
      assert.equal(admin.status, 403);
      const unrestricted = await get('q=kestrel&scope=all');
      assert.ok(unrestricted.body.items.length > 2, 'the app session is not limited');
    } finally {
      chatSearchDeps = saved;
    }
  });

  it('the remote MCP client reaches the same contract over HTTP', async () => {
    await get('q=kestrel');
    const apiClient = new CretliApiClient({ baseUrl: base, password: 'good' });
    const remote = createCretliMcpToolHandlers(apiClient, { chatId: self.id, workspaceFolder: wsA, mode: 'agent' });
    const res = await remote.chat_find({ query: 'kestrel' });
    assert.equal(res.isError, false, res.content[0].text);
    assert.deepEqual(new Set(ids(res)), new Set([a1.id, aArch.id]));
    const denied = await remote.chat_find({ query: 'kestrel', workspace: 'chat-find-ws-b' });
    assert.equal(denied.structuredContent.code, 'OUT_OF_SCOPE');
    const paged = await remote.chat_find({ query: 'osprey', limit: 30 });
    assert.ok(bytesOf(paged) <= CHAT_FIND_MAX_RESPONSE_BYTES);
    assert.ok(paged.structuredContent.next_cursor, 'the cut page resumes over HTTP too');
    const saved = chatSearchDeps;
    chatSearchDeps = { ...saved, status: async () => ({ state: 'failed', stale: true }) };
    const down = await remote.chat_find({ query: 'kestrel' });
    chatSearchDeps = saved;
    assert.equal(down.structuredContent.code, 'index_unavailable');
  });
});
