/**
 * Revision ETags on read routes that stay HTTP requests (`/api/chats`,
 * `/api/chats/:id/quick-replies`, `/api/todos`): an unchanged resource answers
 * 304 without serializing a body, a change answers 200 with a new validator.
 */
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { bumpChatHistoryRevision, clearChatHistoryRevision } from '../lib/persist/chat-history-revisions.js';
import { getChatsReadStats, updateChatAsync } from '../lib/persist/chats-persist.js';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { registerTodosRoutes } from '../lib/routes/todos-routes.js';
import { addTodo } from '../lib/persist/todos-legacy-adapter.js';
import { widgetChatListScope } from '../lib/widget/widget-chat-scope.ts';
import { ifNoneMatchHits, revisionEtag, sendNotModifiedIfFresh } from '../lib/ws/http-etag.js';
import { __stopHistoryRevisionPushForTest } from '../lib/ws/history-revision-push.js';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';

// --- helper unit checks -------------------------------------------------------
const etagA = revisionEtag('chats', ['1', '/api/chats']);
assert.match(etagA, /^W\/"chats-[A-Za-z0-9_-]{22}"$/);
assert.equal(revisionEtag('chats', ['1', '/api/chats']), etagA, 'same key, same validator');
assert.notEqual(revisionEtag('chats', ['2', '/api/chats']), etagA, 'new revision, new validator');
assert.equal(ifNoneMatchHits(etagA, etagA), true);
assert.equal(ifNoneMatchHits(etagA.replace(/^W\//, ''), etagA), true, 'weak comparison ignores W/');
assert.equal(ifNoneMatchHits(`"x", ${etagA}`, etagA), true, 'list of validators');
assert.equal(ifNoneMatchHits('"x"', etagA), false);
assert.equal(ifNoneMatchHits('', etagA), false);
// A response double without set/status never gets a 304.
assert.equal(sendNotModifiedIfFresh({ headers: { 'if-none-match': etagA } }, { json() {} }, etagA), false);

// --- route harness ------------------------------------------------------------
const backend = await useChatsBackendFromEnv();
const chat = { id: 'chat-etag', title: 'Etag', workspaceFolder: '/work/etag', agentTransport: 'sdk' };
await seedChatRows([chat]);
bumpChatHistoryRevision(chat.id, 2);

const todoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-etag-todos-'));
const todoDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-etag-data-'));
addTodo(todoDataDir, todoHome, { title: 'first', status: 'ready' });

const app = express();
app.use(express.json());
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
registerTodosRoutes(app, {
  dataDir: todoDataDir,
  getCurrentCwd: () => todoHome,
  getCurrentWorkspaceFile: () => '',
  getLocalCallbackBaseUrl: () => 'https://127.0.0.1:3011',
  useHttps: true,
  agentModel: '',
});
const server = await new Promise((resolve) => {
  const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
});
const base = `http://127.0.0.1:${server.address().port}`;

// Count body writes done by the routes: `res.json` serializes and ends in `res.send`,
// a 304 ends with `res.end()` and never reaches either.
let bodyWrites = 0;
const origSend = express.response.send;
express.response.send = function patchedSend(...args) {
  if (args.length > 0 && args[0] !== undefined) bodyWrites += 1;
  return origSend.apply(this, args);
};

/**
 * @param {string} url
 * @param {string} [etag]
 */
async function get(url, etag) {
  const headers = etag ? { 'If-None-Match': etag } : {};
  const response = await fetch(`${base}${url}`, { headers });
  const text = await response.text();
  return { status: response.status, etag: response.headers.get('etag') || '', text };
}

try {
  // /api/chats: 200 with validator, 304 on revalidation without a body write.
  const copies = getChatsReadStats().listCopies;
  const first = await get('/api/chats');
  if (backend === 'legacy') assert.equal(getChatsReadStats().listCopies, copies);
  assert.equal(first.status, 200);
  assert.ok(first.etag, 'list carries an ETag');
  bodyWrites = 0;
  const again = await get('/api/chats', first.etag);
  assert.equal(again.status, 304, 'unchanged list answers 304');
  assert.equal(again.text, '');
  assert.equal(bodyWrites, 0, '304 does not serialize the list');
  const otherQuery = await get('/api/chats?includeSummaries=1', first.etag);
  assert.equal(otherQuery.status, 200, 'the query is part of the validator');
  await updateChatAsync(chat.id, { title: 'Etag renamed' });
  const changed = await get('/api/chats', first.etag);
  assert.equal(changed.status, 200, 'a store change answers 200');
  assert.notEqual(changed.etag, first.etag, 'with a new validator');
  assert.match(changed.text, /Etag renamed/);

  // quick-replies: a ready answer is pinned to the history head.
  const qrUrl = `/api/chats/${chat.id}/quick-replies?generate=0`;
  const qr1 = await get(qrUrl);
  assert.equal(qr1.status, 200);
  const qrBody = JSON.parse(qr1.text);
  if (qr1.etag) {
    assert.ok(['cache', 'generated', 'auto', 'disabled'].includes(String(qrBody.source)), 'only ready answers get a validator');
    bodyWrites = 0;
    const qr2 = await get(qrUrl, qr1.etag);
    assert.equal(qr2.status, 304, 'same history head answers 304');
    assert.equal(bodyWrites, 0);
    bumpChatHistoryRevision(chat.id, 3);
    const qr3 = await get(qrUrl, qr1.etag);
    assert.equal(qr3.status, 200, 'a new history head answers 200');
  } else {
    // A pending answer (empty/unavailable) must never be pinned by a validator.
    assert.ok(!['cache', 'generated', 'auto', 'disabled'].includes(String(qrBody.source)) || qrBody.ok !== true || qrBody.stale === true);
  }

  // /api/todos: revision-cached body, 304 without re-serialization.
  const t1 = await get('/api/todos');
  assert.equal(t1.status, 200);
  assert.ok(t1.etag);
  bodyWrites = 0;
  const t2 = await get('/api/todos', t1.etag);
  assert.equal(t2.status, 304);
  assert.equal(bodyWrites, 0, 'todos 304 writes no body');
  addTodo(todoDataDir, todoHome, { title: 'second', status: 'ready' });
  const t3 = await get('/api/todos', t1.etag);
  assert.equal(t3.status, 200, 'a todo change answers 200');
  assert.notEqual(t3.etag, t1.etag);
  assert.match(t3.text, /second/);
} finally {
  express.response.send = origSend;
  __stopHistoryRevisionPushForTest();
  await new Promise((resolve) => server.close(resolve));
  clearChatHistoryRevision(chat.id);
  fs.rmSync(todoHome, { recursive: true, force: true });
  fs.rmSync(todoDataDir, { recursive: true, force: true });
  removeIsolatedDataDir();
}

// bridge/tools: no cheap catalog revision exists and its only client never sends
// If-None-Match, so a serialization-based validator would only cost CPU. Keep it out.
const mcpRoutes = fs.readFileSync(new URL('../lib/routes/mcp-routes.js', import.meta.url), 'utf8');
assert.doesNotMatch(mcpRoutes, /revisionEtag\('mcpt'/);

console.log('routes-etag-revisions.test.js OK');
registerChatsBackendTeardown();
