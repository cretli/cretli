import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import express from 'express';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { registerMessageBookmarksRoutes } from '../lib/routes/message-bookmarks-routes.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();
const { appendChatHistoryEvents, deleteChatHistory } = await import('../lib/persist/chat-history-service.js');
const { onMessageBookmarksChanged } = await import('../lib/persist/message-bookmarks-persist.js');
const { resolveDataPath } = await import('../lib/runtime-paths.js');

/**
 * Saved messages API: two clients, idempotency, bad seq, access denial, filters, archive, history removal
 * and persistence across a restart.
 */

const A1 = '11111111-1111-4111-8111-111111111111';
const A2 = '22222222-2222-4222-8222-222222222222';
const B1 = '33333333-3333-4333-8333-333333333333';
const NO_PROJECT = '44444444-4444-4444-8444-444444444444';
await seedChatRows([
  { id: A1, title: 'Billing export', workspaceFolder: '/work/a', agentTransport: 'opencode' },
  { id: A2, title: 'Old notes', workspaceFolder: '/work/a', agentTransport: 'opencode', archivedAt: '2026-01-01T00:00:00.000Z' },
  { id: B1, title: 'Other project', workspaceFolder: '/work/b', agentTransport: 'opencode' },
  { id: NO_PROJECT, title: 'Loose chat', agentTransport: 'opencode' },
]);

const assistant = (text) => ({
  kind: 'sdk',
  event: { type: 'assistant', streamTextMode: 'delta', message: { role: 'assistant', content: [{ type: 'text', text }] } },
});
const append = (chatId, rec) => appendChatHistoryEvents(chatId, 'sess', [{ rec }]);
await append(A1, { kind: 'localUser', text: 'Fix the zebra export' }); // seq 1
await append(A1, assistant('The zebra ')); // seq 2
await append(A1, assistant('export is fixed.')); // merged into seq 2
await append(A1, { kind: 'sdk', event: { type: 'tool_call', name: 'bash', call_id: 'c', status: 'completed' } }); // seq 3
await append(A2, { kind: 'localUser', text: 'Archived decision' });
await append(B1, { kind: 'localUser', text: 'Secret of project B' });
await append(NO_PROJECT, { kind: 'localUser', text: 'Loose thought' });

const app = express();
app.use(express.json());
// Stand-in for the auth middleware: it sets these markers from the bearer token.
app.use((req, _res, next) => {
  if (req.headers['x-test-widget']) req.widgetAccess = { installationId: 'w' };
  if (req.headers['x-test-mcp']) req.mcpIntegration = {};
  if (req.headers['x-test-companion']) req.companionDevice = {};
  next();
});
registerMessageBookmarksRoutes(app);
registerChatsRoutes(app, {
  widgetChatListScope,
  dataDir: '',
  agentSessions: new Map(),
  agentCmd: '',
  agentModel: '',
  workspaceDirForAgent: () => '/tmp',
  getCurrentWorkspaceFile: () => null,
  getCurrentCwd: () => '/tmp',
  buildAgentSpawnEnv: () => ({}),
});
const server = await new Promise((resolve) => { const l = app.listen(0, '127.0.0.1', () => resolve(l)); });
const base = `http://127.0.0.1:${server.address().port}`;

const call = async (method, url, body, headers = {}) => {
  const response = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
};
const save = (chatId, seq, extra = {}, headers) => call('POST', '/api/message-bookmarks', { chatId, seq, ...extra }, headers);
const list = (query = '') => call('GET', `/api/message-bookmarks?${query}`);

const changes = [];
onMessageBookmarksChanged((change) => changes.push(change));

// Client one saves, client two sees it.
const first = await save(A1, 1);
assert.equal(first.status, 201);
assert.equal(first.body.bookmark.variant, 'user');
assert.equal(first.body.bookmark.chatTitle, 'Billing export');
assert.deepEqual((await list(`scope=chat&chatId=${A1}`)).body.marks, [{ id: `${A1}:1`, seq: 1 }]);
assert.equal(changes.length, 1);

// Duplicates: same row, no second change notification.
const again = await save(A1, 1);
assert.equal(again.status, 200);
assert.equal(again.body.created, false);
assert.equal((await list()).body.total, 1);
assert.equal(changes.length, 1);

// A streamed answer is saved whole, not as its first fragment.
assert.equal((await save(A1, 2, { note: ' ship it ' })).body.bookmark.text, 'The zebra export is fixed.');
assert.equal((await list(`scope=chat&chatId=${A1}&q=ship`)).body.items[0].note, 'ship it');

// Wrong seq, non-message event, unknown chat, malformed input.
assert.equal((await save(A1, 99)).body.code, 'message_not_found');
assert.equal((await save(A1, 3)).body.code, 'not_a_message');
assert.equal((await save('55555555-5555-4555-8555-555555555555', 1)).status, 404);
for (const seq of [0, -1, 1.5, '1', null]) assert.equal((await save(A1, seq)).status, 400, `seq ${seq}`);

// Access: only the owner.
for (const header of ['x-test-widget', 'x-test-mcp', 'x-test-companion']) {
  assert.equal((await save(B1, 1, {}, { [header]: '1' })).status, 403);
  assert.equal((await call('GET', '/api/message-bookmarks', null, { [header]: '1' })).status, 403);
  assert.equal((await call('DELETE', `/api/message-bookmarks/${A1}:1`, null, { [header]: '1' })).status, 403);
  assert.equal((await call('PATCH', `/api/message-bookmarks/${A1}:1`, { note: 'x' }, { [header]: '1' })).status, 403);
}
assert.equal((await list()).body.total, 2, 'refused requests changed nothing');

// Filters.
await save(A2, 1);
await save(B1, 1);
await save(NO_PROJECT, 1);
const chatIds = async (query) => (await list(query)).body.items.map((item) => item.chatId).sort();
assert.deepEqual(await chatIds(`scope=chat&chatId=${A1}`), [A1, A1]);
assert.deepEqual(await chatIds(`scope=project&chatId=${A1}`), [A1, A1, A2], 'project includes archived chats only of that project');
assert.equal((await chatIds('scope=all')).length, 5);
assert.deepEqual(await chatIds(`scope=project&chatId=${NO_PROJECT}`), [NO_PROJECT], 'no project never means every project');
assert.equal((await list('scope=chat')).status, 404);
assert.deepEqual(await chatIds('scope=all&q=other project'), [B1], 'search by title');
assert.deepEqual(await chatIds('scope=all&q=secret'), [B1], 'search by content');
assert.equal((await list(`scope=project&chatId=${A1}&q=secret`)).body.total, 0);
assert.equal((await list(`scope=chat&chatId=${A2}`)).body.items[0].archived, true);

// Notes.
assert.equal((await call('PATCH', `/api/message-bookmarks/${encodeURIComponent(`${A1}:1`)}`, { note: 'later' })).body.bookmark.note, 'later');
assert.equal((await call('PATCH', '/api/message-bookmarks/nope', { note: 'x' })).status, 404);
assert.equal((await call('PATCH', `/api/message-bookmarks/${A1}:1`, {})).status, 400);

// Removal is idempotent.
assert.equal((await call('DELETE', `/api/message-bookmarks/${encodeURIComponent(`${B1}:1`)}`)).body.removed, true);
assert.equal((await call('DELETE', `/api/message-bookmarks/${encodeURIComponent(`${B1}:1`)}`)).body.removed, false);

// A restart (fresh process over the same data dir) keeps the saved messages.
const reader = spawnSync(process.execPath, ['--input-type=module', '-e', `
  const m = await import(${JSON.stringify(new URL('../lib/persist/message-bookmarks-persist.js', import.meta.url).href)});
  console.log(JSON.stringify(m.listMessageBookmarks().items.map((item) => [item.id, item.note])));
`], { env: process.env, encoding: 'utf8' });
assert.equal(reader.status, 0, reader.stderr);
assert.equal(JSON.parse(reader.stdout.trim()).length, 4);

// History removal and chat deletion drop the stored copies, not just hide them.
const storedText = () => fs.readFileSync(path.resolve(resolveDataPath('message-bookmarks.json')), 'utf8');
await deleteChatHistory(A2);
assert.ok(!storedText().includes('Archived decision'));
const removed = await call('DELETE', `/api/chats/${A1}`);
assert.equal(removed.status, 200, JSON.stringify(removed.body));
assert.ok(!storedText().includes('zebra'));
assert.deepEqual(await chatIds('scope=all'), [NO_PROJECT]);

server.closeAllConnections?.();
server.close();
registerChatsBackendTeardown();
removeIsolatedDataDir();
console.log('message bookmarks http: ok');
