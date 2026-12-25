import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import { createSession } from '../lib/auth.js';
import { setClaudeSdkForTests } from '../lib/claude/claude-sdk.ts';
import { appPointerLabel, MAX_CHAT_POINTERS, mergeAppPointers, normalizeAppPointers } from '../lib/chat-app-pointers.js';
import { getMockChatRunStartCount, registerMockChatRunAdapter, resetMockChatRuns, seedMockChatRun } from '../lib/chat-run/mock-adapter.ts';
import { getChatByIdAsync, updateChatAsync } from '../lib/persist/chats-persist.js';
import { getActiveChatsRuntime } from '../lib/persist/chats-runtime.js';
import { registerChatsRoutes } from '../lib/routes/chats-routes.js';
import { registerChatsBackendTeardown, useChatsBackendFromEnv } from './helpers/chats-backends.js';

process.env.ANTHROPIC_API_KEY = 'test-key';
setClaudeSdkForTests({ query() { throw new Error('No real runs allowed'); } });
const backend = await useChatsBackendFromEnv();

const app = express();
app.use(express.json());
registerChatsRoutes(app, { dataDir: ISOLATED_DATA_DIR, agentModel: 'test-model', workspaceDirForAgent: () => '/tmp' });
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
test.after(() => server.close());
const Cookie = `cr_session_http=${encodeURIComponent(createSession())}`;

async function call(url, body, method = body ? 'POST' : 'GET') {
  const response = await fetch(origin + url, {
    method,
    headers: { 'Content-Type': 'application/json', Cookie },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, ...await response.json() };
}
const intent = (fields) => ({ operationId: randomUUID(), intentCreatedAt: Date.now(), ...fields });
const create = (fields = {}) => intent({ agentTransport: 'claude', title: 'Bubble', workspaceFolder: '/tmp', ...fields });
const bin = { package: 'com.example.app', view: 'Timeline', label: 'Delete', resourceId: 'entry-delete', context: 'Nap', mark: 'arrow', image: 1 };
function freshMock() {
  resetMockChatRuns();
  registerMockChatRunAdapter('claude');
}

test('input is bounded and an invalid pointer is dropped', () => {
  for (const bad of [undefined, null, 'x', {}, [null, 1, [], 'x', {}, { package: 'only.app' }, { label: 5 }]]) {
    assert.deepEqual(normalizeAppPointers(bad), []);
  }
  const [pointer] = normalizeAppPointers([{ ...bin, label: ` a\n\tb${'c'.repeat(500)}`, mark: 'evil', image: -1, extra: 'x' }]);
  assert.equal(pointer.label.length, 80);
  assert.ok(pointer.label.startsWith('a bc'));
  assert.equal('extra' in pointer || 'mark' in pointer || 'image' in pointer, false);
  assert.equal(normalizeAppPointers([{ label: `${'a'.repeat(79)}😀` }])[0].label, 'a'.repeat(79));
  assert.equal(normalizeAppPointers(Array(50).fill(bin)).length, 10);
});

test('the latest place comes first, once, and the list stays bounded', () => {
  const nap = normalizeAppPointers([bin]);
  const other = normalizeAppPointers([{ ...bin, view: 'Settings' }]);
  let all = mergeAppPointers(undefined, nap, '2026-01-01T00:00:00.000Z');
  all = mergeAppPointers(all, other, '2026-01-02T00:00:00.000Z');
  // An old message repeated late does not become the latest one.
  assert.deepEqual(mergeAppPointers(all, nap, '2026-01-01T00:00:00.000Z'), all);
  all = mergeAppPointers(all, nap, '2026-01-03T00:00:00.000Z');
  assert.deepEqual(all.map((p) => p.view), ['Timeline', 'Settings']);
  for (let i = 0; i < 40; i += 1) all = mergeAppPointers(all, normalizeAppPointers([{ label: `e${i}` }]), new Date(1.8e12 + i).toISOString());
  assert.equal(all.length, MAX_CHAT_POINTERS);
  assert.equal(all[0].label, 'e39');
});

test('the label names the view and the element', () => {
  assert.equal(appPointerLabel([bin]), 'Timeline · Delete');
  assert.equal(appPointerLabel([{ view: 'Timeline' }]), 'Timeline');
  assert.equal(appPointerLabel([{ view: 'Same', label: 'Same' }]), 'Same');
  assert.equal(appPointerLabel([{ resourceId: 'entry-delete' }]), 'entry-delete');
  assert.equal(appPointerLabel(undefined), '');
});

test('a new chat keeps its pointer and the list shows it; a repeat changes nothing', async () => {
  freshMock();
  const body = create({ initialMessage: 'hide it', appPointers: [bin] });
  const { chat, initialRun } = await call('/api/chats', body);
  assert.equal(initialRun.started, true);
  const stored = await getChatByIdAsync(chat.id);
  assert.equal(stored.appPointers.length, 1);
  assert.equal(stored.appPointers[0].resourceId, 'entry-delete');
  const page = await call('/api/chats/page?view=list&limit=100');
  const row = page.chats.find((item) => item.id === chat.id);
  assert.equal(row.appPointerLabel, 'Timeline · Delete');
  assert.equal('appPointers' in row, false);
  const again = await call('/api/chats', body);
  assert.equal(again.replayed, true);
  assert.deepEqual(await getChatByIdAsync(chat.id), stored);
  assert.equal(getMockChatRunStartCount(), 1);
});

test('a message to an existing chat adds its pointer; junk never refuses the message', async () => {
  freshMock();
  const { chat } = await call('/api/chats', create());
  const url = `/api/chats/${chat.id}/messages`;
  const junk = await call(url, intent({ prompt: 'one', appPointers: { a: 1 } }));
  assert.equal(junk.operation.state, 'accepted', JSON.stringify(junk));
  assert.equal((await getChatByIdAsync(chat.id)).appPointers, undefined);
  freshMock();
  const good = await call(url, intent({ prompt: 'two', appPointers: [bin] }));
  assert.equal(good.operation.state, 'accepted', JSON.stringify(good));
  assert.equal((await getChatByIdAsync(chat.id)).appPointerLabel, 'Timeline · Delete');
});

test('a message that was not accepted leaves no pointer', async () => {
  freshMock();
  const { chat } = await call('/api/chats', create());
  seedMockChatRun(chat.id);
  const busy = await call(`/api/chats/${chat.id}/messages`, intent({ prompt: 'x', appPointers: [bin] }));
  assert.notEqual(busy.operation.state, 'accepted', JSON.stringify(busy));
  assert.equal((await getChatByIdAsync(chat.id)).appPointers, undefined);
});

test('hostile pointers never fail the message', async () => {
  freshMock();
  const { chat } = await call('/api/chats', create());
  const deep = '['.repeat(10_000) + ']'.repeat(10_000);
  const { operationId, intentCreatedAt } = intent({});
  const response = await fetch(`${origin}/api/chats/${chat.id}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie },
    body: `{"operationId":"${operationId}","intentCreatedAt":${intentCreatedAt},"prompt":"x","appPointers":${deep}}`,
  });
  assert.equal((await response.json()).operation.state, 'accepted');
});

test('a chat created without a message has no pointer, also after a repeat', async () => {
  freshMock();
  const body = create({ appPointers: [bin] });
  const { chat } = await call('/api/chats', body);
  await call('/api/chats', body);
  assert.equal((await getChatByIdAsync(chat.id)).appPointers, undefined);
});

test('a chat update cannot write pointers', async () => {
  freshMock();
  const { chat } = await call('/api/chats', create());
  const forged = { addAppPointers: { pointers: [{ label: 'X', extra: 1 }], at: '9999' }, appPointers: [bin], appPointerLabel: 'X' };
  assert.equal((await call(`/api/chats/${chat.id}`, forged, 'PATCH')).ok, true);
  const stored = await getChatByIdAsync(chat.id);
  assert.equal(stored.appPointers, undefined);
  assert.equal(stored.appPointerLabel, undefined);
});

/** The chat as a restarted server would find it: read from disk, past every cache of this process. */
function onDisk(id) {
  if (backend === 'legacy') {
    const rows = JSON.parse(fs.readFileSync(path.join(ISOLATED_DATA_DIR, 'chats.json'), 'utf8'));
    return (Array.isArray(rows) ? rows : rows.chats).find((row) => row.id === id);
  }
  for (const name of fs.readdirSync(os.tmpdir()).filter((entry) => entry.startsWith('cretli-chats-b2-'))) {
    const file = path.join(os.tmpdir(), name, 'chats.sqlite');
    if (!fs.existsSync(file)) continue;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare('SELECT c.light_json, d.extra_json FROM chats c JOIN chat_details d ON d.chat_id = c.id WHERE c.id = ?').get(id);
      if (row) return { ...JSON.parse(row.extra_json), ...JSON.parse(row.light_json) };
    } catch { /* A leftover of another test run without this schema. */ } finally {
      db.close();
    }
  }
  return undefined;
}

test('both routes keep pointers on disk, also beside writes of a running agent', async () => {
  freshMock();
  const { chat: fresh } = await call('/api/chats', create({ initialMessage: 'one', appPointers: [bin] }));
  freshMock();
  const { chat: old } = await call('/api/chats', create());
  const [sent] = await Promise.all([
    call(`/api/chats/${old.id}/messages`, intent({ prompt: 'two', appPointers: [bin] })),
    // One agent writes one thing after another.
    (async () => {
      for (let i = 0; i < 8; i += 1) await updateChatAsync(old.id, i % 2 ? { claudeSessionId: 'session-1' } : { summary: `part ${i}` });
    })(),
  ]);
  assert.equal(sent.operation.state, 'accepted', JSON.stringify(sent));
  for (const id of [fresh.id, old.id]) {
    const row = onDisk(id);
    assert.equal(row?.appPointerLabel, 'Timeline · Delete');
    assert.equal(row.appPointers[0].resourceId, 'entry-delete');
  }
  const agent = await getChatByIdAsync(old.id);
  assert.equal(agent.claudeSessionId, 'session-1');
  assert.equal(agent.summaries.length, 4);
});

test('the scenarios above ran on the requested backend', () => {
  assert.equal(getActiveChatsRuntime().backendKind, backend);
});

registerChatsBackendTeardown();
