import './helpers/isolated-data-dir.js';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import {
  CONTEXT_REF_TYPES, CONTEXT_REFS_MAX, normalizeContextRefs, resolveCardContext, summarizeWidgetRef,
} from '../lib/decisions/decision-context.js';
import { DECISION_REF_TYPES, requestDecision } from '../lib/decisions/decision-request.js';
import { closeDecisionStores, createDecision, getDecision } from '../lib/decisions/decision-store.js';
import { registerDecisionsRoutes } from '../lib/routes/decisions-routes.js';
import { addTodo } from '../lib/persist/todos-store.js';

after(() => closeDecisionStores());

const opts = [{ id: 'a', label: 'A', effect: 'a' }, { id: 'b', label: 'B', effect: 'b' }];
const readers = {
  getTodo: async (folder, id) => (folder === '/ws' && id === 't1'
    ? { title: 'x'.repeat(200), body: `## Heading\n\n- ${'y'.repeat(300)}\nsecond\nthird\nfourth`, status: 'ready' } : null),
  getChat: async (id) => ({ c1: { workspaceFolder: '/ws', title: 'Mine', agentTransport: 'claude', model: 'm' }, foreign: { workspaceFolder: '/other', title: 'SECRET' } }[id] || null),
  getDelegation: async (id) => ({ d1: { workspaceFolder: '/ws', requestedRole: 'implement', status: 'completed', childChatId: 'c9', executor: { harness: 'codex', model: 'gpt' } }, foreign: { workspaceFolder: '/other', childChatId: 'SECRET' } }[id] || null),
};

test('context refs: allowlist, limit, duplicates', () => {
  assert.ok(CONTEXT_REF_TYPES.every((type) => DECISION_REF_TYPES.includes(type)));
  assert.deepEqual(normalizeContextRefs(undefined), []);
  assert.deepEqual(normalizeContextRefs([{ type: 'todo', id: ' t1 ', extra: 1 }, { type: 'todo', id: 't1' }]), [{ type: 'todo', id: 't1' }]);
  const many = Array.from({ length: CONTEXT_REFS_MAX + 1 }, (_, i) => ({ type: 'todo', id: `t${i}` }));
  for (const bad of [many, 'x', [{ type: 'material', id: 'm' }], [{ type: 'secret_request', id: 's' }], [{ type: 'todo', id: '' }]]) {
    assert.throws(() => normalizeContextRefs(bad), { code: 'VALIDATION' });
  }
});

test('summaries are clipped and limited to the card workspace', async () => {
  const card = { workspaceFolder: '/ws', context: [{ type: 'todo', id: 't1' }, { type: 'chat', id: 'c1' }, { type: 'delegation', id: 'd1' }, { type: 'chat', id: 'foreign' }, { type: 'delegation', id: 'foreign' }] };
  const [todo, chat, delegation, ...foreign] = await resolveCardContext(card, readers);
  assert.equal(todo.title.length, 80);
  assert.equal(todo.lines.length, 3);
  assert.ok(todo.lines.every((line) => line.length <= 120));
  assert.equal(todo.lines[0], 'Heading');
  assert.equal(todo.status, 'ready');
  assert.deepEqual([chat.title, chat.lines, chat.status], ['Mine', ['claude · m'], 'active']);
  assert.equal(delegation.chatId, 'c9');
  for (const entry of foreign) assert.deepEqual({ ...entry, type: '' }, { type: '', id: 'foreign', title: '', lines: [], status: 'unavailable' });
  assert.ok(!JSON.stringify(foreign).includes('SECRET'));
});

test('missing resource, failed read and missing workspace are unavailable without content', async () => {
  const gone = await summarizeWidgetRef({ type: 'todo', id: 'nope' }, { ...readers, workspaceFolder: '/ws' });
  assert.equal(gone.status, 'unavailable');
  const failed = await summarizeWidgetRef({ type: 'chat', id: 'c1' }, { ...readers, workspaceFolder: '/ws', getChat: async () => { throw new Error('boom'); } });
  assert.equal(failed.status, 'unavailable');
  const noWorkspace = await summarizeWidgetRef({ type: 'todo', id: 't1' }, { ...readers, workspaceFolder: '' });
  assert.equal(noWorkspace.status, 'unavailable');
  assert.deepEqual(await resolveCardContext({ workspaceFolder: '/ws' }, readers), []);
});

test('card stores validated context; old cards stay unchanged; reads add summaries', async () => {
  const { item: todo } = await addTodo(dataDir, '/ws', { title: 'Context todo', body: 'Line one' });
  const request = (key, context) => requestDecision(dataDir, {
    chatId: 'chat-x', workspaceFolder: '/ws', idempotencyKey: key, title: key, options: opts, recommended: 'a', why: 'w',
    ...(context ? { context } : {}),
  });
  await assert.rejects(request('bad', [{ type: 'consent', id: '1' }]), { code: 'VALIDATION' });
  await assert.rejects(createDecision(dataDir, { kind: 'question', workspaceFolder: '/ws', subject: { chatId: 'c', updatedAt: 'u' }, dedupeKey: 'bad2', title: 'T', options: opts, context: 'x' }), { code: 'VALIDATION' });
  const { decision: plain } = await request('plain');
  assert.equal((await getDecision(dataDir, plain.id)).context, undefined);
  const { decision: card } = await request('with', [{ type: 'todo', id: todo.id }]);
  assert.deepEqual((await getDecision(dataDir, card.id)).context, [{ type: 'todo', id: todo.id }]);

  const app = express();
  app.use(express.json());
  registerDecisionsRoutes(app, { dataDir, getCurrentCwd: () => '/ws' });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/decisions`;
    const one = (await (await fetch(`${base}/${card.id}`)).json()).decision;
    assert.equal(one.contextSummaries[0].title, 'Context todo');
    const { items } = await (await fetch(base)).json();
    assert.equal(items.find((item) => item.id === card.id).contextSummaries[0].title, 'Context todo');
    assert.equal(items.find((item) => item.id === plain.id).contextSummaries, undefined);
    assert.equal((await getDecision(dataDir, card.id)).contextSummaries, undefined, 'never stored');
  } finally { server.close(); }
});
