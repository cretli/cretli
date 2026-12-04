import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import * as persist from '../lib/persist/chat-history-persist.js';
import { createLegacyHistoryBackend } from '../lib/persist/chat-history-backend-legacy.js';
import { createChatHistoryAdapter } from '../lib/persist/chat-history-adapter.js';
import { resolveDataPath } from '../lib/runtime-paths.js';
import path from 'node:path';
import { createNativeSubagentService } from '../lib/native-subagents/service.js';
import { defineNativeSubagentAdapter, nativeSubagentId, normalizeNativeSubagentEvent } from '../lib/native-subagents/contract.js';
import { registerNativeSubagentsRoutes } from '../lib/routes/native-subagents-routes.js';

const WS = 'ws-a';
function setup(over = {}) {
  const dir = resolveDataPath('chat-history');
  persist.deleteChatHistory('p1'); persist.deleteChatHistory('p2');
  const parents = new Map([['p1', { id: 'p1', workspaceId: WS, workspaceFolder: '/w/a' }], ['p2', { id: 'p2', workspaceId: 'ws-b', workspaceFolder: '/w/b' }]]);
  const state = { backend: 'sqlite', bootId: 'boot-1' };
  const persistence = createChatHistoryAdapter({ backend: createLegacyHistoryBackend(), kind: 'legacy' });
  const make = (extra = {}) => createNativeSubagentService({ persistence, getParent: async (id) => parents.get(id) || null, bootId: state.bootId, ...over, ...extra });
  return { dir, parents, state, persistence, make, service: make() };
}
const ev = (over) => ({ harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1', invocationId: 'r1', ...over });
const msg = (id, text, over = {}) => ev({ type: 'message', role: 'assistant', nativeMessageId: id, text, ...over });

test('two parallel agents, identical text, different sessions never mix', async () => {
  const { service } = setup();
  await service.ingest('p1', [
    msg('m1', 'same'), msg('m1', 'same', { nativeAgentId: 'a2' }), msg('m1', 'same', { nativeSessionId: 's2' }),
    ev({ type: 'status', status: 'running' }), ev({ type: 'status', status: 'completed', evidence: 'task_notification', nativeAgentId: 'a2' }),
  ]);
  const { subagents } = await service.list('p1');
  assert.equal(subagents.length, 3);
  assert.equal(new Set(subagents.map((s) => s.id)).size, 3);
  for (const s of subagents) assert.equal(s.entryCount, 1);
  assert.deepEqual(subagents.map((s) => `${s.nativeSessionId}/${s.nativeAgentId}:${s.status}`).sort(), ['s1/a1:running', 's1/a2:completed', 's2/a1:unknown']);
});

test('stream, final and repeated import are idempotent and keep seq', async () => {
  const { service } = setup();
  const id = nativeSubagentId({ workspaceId: WS, parentChatId: 'p1', harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1' });
  await service.ingest('p1', [msg('m1', 'he'), msg('m1', 'llo', { append: true, eventId: 'delta-1' })]);
  const again = await service.ingest('p1', [msg('m1', 'he'), msg('m1', 'llo', { append: true, eventId: 'delta-1' })]);
  assert.equal(again.applied, 0);
  assert.equal((await service.readPage('p1', id)).entries[0].text, 'hello');
  await service.ingest('p1', [msg('m1', 'hello world', { final: true })]);
  const r1 = await service.ingest('p1', [msg('m1', 'hello world', { final: true })]);
  assert.equal(r1.applied, 0);
  await service.ingest('p1', [msg('m1', 'stale snapshot')]);
  const page = await service.readPage('p1', id);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].text, 'hello world');
  assert.equal(page.entries[0].seq, 1);
});

test('same message id with different block index and tool call/result merge', async () => {
  const { service } = setup();
  const id = nativeSubagentId({ workspaceId: WS, parentChatId: 'p1', harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1' });
  await service.ingest('p1', [msg('m1', 'a', { blockIndex: 0 }), msg('m1', 'b', { blockIndex: 1 }),
    ev({ type: 'tool_call', nativeToolId: 't1', name: 'Read', input: '{"f":1}' }), ev({ type: 'tool_result', nativeToolId: 't1', output: 'ok' })]);
  const page = await service.readPage('p1', id);
  assert.equal(page.entries.length, 3);
  assert.equal(page.entries[2].output, 'ok');
  assert.equal(page.entries[2].name, 'Read');
  await assert.rejects(() => service.ingest('p1', [ev({ type: 'message', role: 'assistant', text: 'x' })]), { code: 'native_id_required' });
});

test('resume and nested agents keep separate histories; late old-run event cannot change status', async () => {
  const { service } = setup();
  const nestedEv = ev({ type: 'discovered', nativeAgentId: 'child', parentNativeAgentId: 'a1', task: 'sub' });
  await service.ingest('p1', [ev({ type: 'status', status: 'running', invocationSeq: 1 }), ev({ type: 'status', status: 'completed', evidence: 'done', invocationSeq: 1 }), nestedEv]);
  await service.ingest('p1', [ev({ type: 'status', status: 'running', invocationId: 'r2', invocationSeq: 2 })]);
  let { subagents } = await service.list('p1');
  const a1 = subagents.find((s) => s.nativeAgentId === 'a1');
  assert.equal(a1.status, 'running');
  assert.equal(a1.invocationCount, 2);
  assert.equal(subagents.find((s) => s.nativeAgentId === 'child').parentSubagentId, a1.id);
  await service.ingest('p1', [ev({ type: 'status', status: 'failed', evidence: 'late', invocationId: 'r1', invocationSeq: 1 })]);
  ({ subagents } = await service.list('p1'));
  assert.equal(subagents.find((s) => s.nativeAgentId === 'a1').status, 'running');
});

test('terminal status requires harness evidence', async () => {
  assert.throws(() => normalizeNativeSubagentEvent(ev({ type: 'status', status: 'completed' })), { code: 'evidence_required' });
});

test('restart makes active agents unknown until reconciled; data survives', async () => {
  const t = setup();
  await t.service.ingest('p1', [ev({ type: 'status', status: 'running' }), msg('m1', 'hi')]);
  const restarted = t.make({ bootId: 'boot-2' });
  let { subagents } = await restarted.list('p1');
  assert.equal(subagents[0].status, 'unknown');
  assert.equal(subagents[0].entryCount, 1);
  await restarted.ingest('p1', [ev({ type: 'status', status: 'running' })]);
  ({ subagents } = await restarted.list('p1'));
  assert.equal(subagents[0].status, 'running');
  const again = t.make({ bootId: 'boot-2' });
  assert.equal((await again.list('p1')).subagents[0].status, 'running');
});

test('pagination is stable under concurrent ingest and respects limits', async () => {
  const { service } = setup();
  const id = nativeSubagentId({ workspaceId: WS, parentChatId: 'p1', harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1' });
  await service.ingest('p1', Array.from({ length: 10 }, (_, i) => msg(`m${i}`, `t${i}`)));
  const first = await service.readPage('p1', id, { limit: 4 });
  assert.deepEqual(first.entries.map((e) => e.seq), [7, 8, 9, 10]);
  await service.ingest('p1', [msg('m10', 'new')]);
  const older = await service.readPage('p1', id, { before: first.prevCursor, limit: 4 });
  assert.deepEqual(older.entries.map((e) => e.seq), [3, 4, 5, 6]);
  const fwd = await service.readPage('p1', id, { after: 8, limit: 50 });
  assert.deepEqual(fwd.entries.map((e) => e.seq), [9, 10, 11]);
  assert.equal(fwd.nextCursor, null);
  await assert.rejects(() => service.readPage('p1', id, { after: 1, before: 5 }), { code: 'invalid_request' });
  const big = await service.readPage('p1', id, { limit: 100000 });
  assert.equal(big.entries.length, 11);
});

test('large results survive and a page respects its byte budget', async () => {
  const { service } = setup();
  const id = nativeSubagentId({ workspaceId: WS, parentChatId: 'p1', harness: 'claude', nativeSessionId: 's1', nativeAgentId: 'a1' });
  const huge = 'x'.repeat(300 * 1024);
  await service.ingest('p1', Array.from({ length: 6 }, (_, i) => ev({ type: 'tool_result', nativeToolId: `t${i}`, output: huge })));
  const page = await service.readPage('p1', id, { limit: 200 });
  assert.equal(page.entries[0].outputTruncated, false);
  assert.equal(page.entries[0].output, huge);
  assert.ok(page.entries.length < 6 && page.entries.length >= 1);
  assert.ok(page.prevCursor);
});

test('authorization: foreign workspace, unknown parent, bad ids', async () => {
  const { service } = setup();
  await service.ingest('p1', [msg('m1', 'x')]);
  await assert.rejects(() => service.list('p1', { workspaceId: 'ws-b' }), { code: 'parent_not_found' });
  await assert.rejects(() => service.list('p1', { workspaceFolder: '/w/b' }), { code: 'parent_not_found' });
  await assert.rejects(() => service.ingest('nope', [msg('m1', 'x')]), { code: 'parent_not_found' });
  await assert.rejects(() => service.list('../etc'), { code: 'parent_not_found' });
  assert.deepEqual((await service.list('p2')).subagents, []);
  const id = (await service.list('p1')).subagents[0].id;
  await assert.rejects(() => service.get('p2', id), { code: 'subagent_not_found' });
});

test('parent delete removes data; late ingest is rejected and does not resurrect', async () => {
  const t = setup();
  await t.service.ingest('p1', [msg('m1', 'x')]);
  assert.ok(fs.existsSync(path.join(t.dir, 'p1.json')));
  t.parents.delete('p1');
  await t.service.purgeParent('p1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, 'p1.json'), 'utf8')).nativeSubagents, undefined);
  await assert.rejects(() => t.service.ingest('p1', [msg('m2', 'late')]), { code: 'parent_not_found' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, 'p1.json'), 'utf8')).nativeSubagents, undefined);
});

test('archived parent hides data and removed parent refuses reads', async () => {
  const t = setup();
  await t.service.ingest('p1', [msg('m1', 'x')]);
  t.parents.get('p1').archived = true;
  assert.deepEqual(await t.service.list('p1'), { subagents: [], hidden: 'parent_archived' });
  t.parents.delete('p1');
  await t.service.purgeParent('p1');
  await assert.rejects(() => t.service.list('p1'), { code: 'parent_not_found' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.dir, 'p1.json'), 'utf8')).nativeSubagents, undefined);
});

test('rollback-readonly refuses writes explicitly; persistence failure rolls back memory', async () => {
  const t = setup();
  await t.service.ingest('p1', [msg('m1', 'x')]);
  const readonly = t.make({ persistence: { ...t.persistence, mutateNativeSubagents: async () => { throw Object.assign(new Error('readonly'), { code: 'history_rollback_read_only' }); } } });
  await assert.rejects(() => readonly.ingest('p1', [msg('m2', 'y')]), { code: 'history_rollback_read_only' });
  assert.equal((await readonly.list('p1')).subagents[0].entryCount, 1);
  const failing = t.make({ persistence: { ...t.persistence, mutateNativeSubagents: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); } } });
  await assert.rejects(() => failing.ingest('p1', [msg('m3', 'z')]), { code: 'ENOSPC' });
  assert.equal((await failing.list('p1')).subagents[0].entryCount, 1);
});

test('adapter contract declares capabilities; import is server-driven and starts nothing', async () => {
  assert.throws(() => defineNativeSubagentAdapter({ harness: 'x', capabilities: { history: true } }), { code: 'invalid_adapter' });
  assert.throws(() => defineNativeSubagentAdapter({ harness: 'x', capabilities: { fly: true } }), { code: 'invalid_adapter' });
  const { service } = setup();
  let seen = null;
  service.registerAdapter(defineNativeSubagentAdapter({ harness: 'claude', capabilities: { history: true }, readHistory: async (parent) => { seen = parent; return [msg('h1', 'old', { final: true })]; } }));
  service.registerAdapter(defineNativeSubagentAdapter({ harness: 'codex', capabilities: { live: true } }));
  assert.equal((await service.importHistory('p1', 'codex')).code, 'history_unsupported');
  assert.equal((await service.importHistory('p1', 'claude')).applied, 1);
  assert.equal((await service.importHistory('p1', 'claude')).applied, 0);
  assert.equal(seen.id, 'p1');
  await assert.rejects(() => service.importHistory('p2x', 'claude'), { code: 'parent_not_found' });
});

test('subscribers get change notifications; dto carries no transcript', async () => {
  const { service } = setup();
  const seen = [];
  await service.subscribe('p1', (e) => seen.push(e));
  await service.ingest('p1', [msg('m1', 'secret transcript')]);
  assert.equal(seen.length, 1);
  const dto = (await service.list('p1')).subagents[0];
  assert.equal(JSON.stringify(dto).includes('secret transcript'), false);
});

test('module does not touch the usage ledger', () => {
  for (const f of ['contract.js', 'service.js', 'index.js']) {
    assert.equal(/usage/i.test(fs.readFileSync(new URL(`../lib/native-subagents/${f}`, import.meta.url), 'utf8').replace(/usage ledger/gi, '')), false, f);
  }
});

function routeHarness(service) {
  const routes = new Map();
  registerNativeSubagentsRoutes({ get: (u, fn) => routes.set(u, fn) }, { dataDir: '/unused', service });
  const call = async (url, req) => {
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; }, set() {} };
    await routes.get(url)({ query: {}, params: {}, ...req }, res);
    return res;
  };
  return call;
}

test('routes: auth, query allow-list, read-only surface', async () => {
  const { service } = setup();
  await service.ingest('p1', [msg('m1', 'x')]);
  const call = routeHarness(service);
  const L = '/api/chats/:parentId/native-subagents';
  assert.equal((await call(L, { params: { parentId: 'p1' }, widgetAccess: {} })).statusCode, 403);
  assert.equal((await call(L, { params: { parentId: 'p1' }, mcpIntegration: {} })).statusCode, 403);
  const ok = await call(L, { params: { parentId: 'p1' } });
  assert.equal(ok.body.subagents.length, 1);
  assert.equal((await call(L, { params: { parentId: 'p1' }, query: { path: '/etc' } })).statusCode, 400);
  assert.equal((await call(L, { params: { parentId: 'p1' }, query: { configHome: '/x' } })).body.code, 'unsupported_parameter');
  assert.equal((await call(L, { params: { parentId: 'p1' }, query: { workspaceId: 'ws-b' } })).statusCode, 404);
  const id = ok.body.subagents[0].id;
  const page = await call(`${L}/:subagentId/messages`, { params: { parentId: 'p1', subagentId: id }, query: { limit: '5' } });
  assert.equal(page.body.entries.length, 1);
  assert.equal((await call(`${L}/:subagentId/messages`, { params: { parentId: 'p1', subagentId: id }, query: { after: '-1' } })).statusCode, 400);
  assert.equal((await call(`${L}/:subagentId`, { params: { parentId: 'p1', subagentId: 'nsa_x' } })).statusCode, 404);
});

test('R1A3-F8: bounded discovery uses durable metadata, authorizes each parent, and hides archived/deleted parents', async () => {
  const t = setup();
  await t.service.ingest('p1', [ev({ type: 'discovered', task: 'Background task' }), msg('m1', 'private transcript')]);
  await t.service.ingest('p2', [ev({ type: 'discovered', task: 'Foreign workspace task' })]);
  const service = t.make(); // Fresh facade: discovery does not depend on a selected parent or memory cache.
  const call = routeHarness(service);
  const url = '/api/native-subagents/discovery';
  const scoped = await call(url, { query: { parents: 'p1,p2,missing', workspaceId: WS } });
  assert.equal(scoped.statusCode, 200);
  assert.equal(scoped.body.parents.p1[0].task, 'Background task');
  assert.deepEqual(scoped.body.parents.p2, []);
  assert.deepEqual(scoped.body.parents.missing, []);
  assert.equal(JSON.stringify(scoped.body).includes('private transcript'), false);
  assert.equal('nativeSessionId' in scoped.body.parents.p1[0], false);
  assert.equal((await call(url, { query: { parents: 'p1', workspaceFolder: '/w/b' } })).body.parents.p1.length, 0);
  for (const auth of [{ widgetAccess: {} }, { mcpIntegration: {} }]) {
    assert.equal((await call(url, { query: { parents: 'p1' }, ...auth })).statusCode, 403);
  }
  for (const query of [{}, { parents: '../etc' }, { parents: Array(17).fill('p1').join(',') }, { parents: 'p1', path: '/etc' }]) {
    assert.equal((await call(url, { query })).statusCode, 400);
  }
  t.parents.get('p1').archived = true;
  assert.deepEqual((await service.discover(['p1'])).parents.p1, []);
  t.parents.delete('p1');
  assert.deepEqual((await service.discover(['p1'])).parents.p1, []);
  const broken = t.make({ persistence: { readNativeSubagents: async () => { throw Object.assign(new Error('Unavailable'), { code: 'storage_unavailable' }); } } });
  await assert.rejects(() => broken.discover(['p2']), { code: 'storage_unavailable' });
});

test('R1A1-F1: append requires an event id and repeated native ids cannot cross invocations', async () => {
  const { service } = setup();
  await assert.rejects(() => service.ingest('p1', [msg('m1', 'delta', { append: true })]), { code: 'event_id_required' });
  await service.ingest('p1', [msg('m1', 'one', { final: true }), msg('m1', 'two', { invocationId: 'r2', invocationSeq: 2, final: true })]);
  const id = (await service.list('p1')).subagents[0].id;
  assert.deepEqual((await service.readPage('p1', id)).entries.map((e) => [e.invocationId, e.text]), [['r1', 'one'], ['r2', 'two']]);
  await service.ingest('p1', [msg('m2', 'a', { append: true, eventId: 'same-id' })]);
  await assert.rejects(() => service.ingest('p1', [msg('m2', 'b', { append: true, eventId: 'same-id' })]), { code: 'native_event_conflict' });
});

test('R1A1-F1: retention never revives a trimmed entry on delta replay', async () => {
  const { applyNativeEvent, emptyNativeDocument } = await import('../lib/native-subagents/projection.js');
  const doc = emptyNativeDocument('p1');
  const first = normalizeNativeSubagentEvent(msg('m0', 'old', { append: true, eventId: 'delta-old' }));
  const apply = (event) => applyNativeEvent(doc, event, WS, '2026-01-01T00:00:00.000Z', 'boot-1');
  const id = apply(first).id;
  for (let index = 1; index <= 2000; index++) apply(normalizeNativeSubagentEvent(msg(`m${index}`, 'x')));
  assert.equal(doc.entries[id].length, 2000);
  assert.equal(doc.agents[id].completeness, 'partial');
  assert.equal(apply(first).changed, false);
  assert.equal(doc.entries[id][0].seq, 2);
});

test('R1A1-F1: identifiers containing separators cannot collide across invocations', async () => {
  const { service } = setup();
  await service.ingest('p1', [msg('b:m:c', 'first', { invocationId: 'a', final: true }), msg('c', 'second', { invocationId: 'a:m:b', invocationSeq: 2, final: true })]);
  const id = (await service.list('p1')).subagents[0].id;
  assert.deepEqual((await service.readPage('p1', id)).entries.map((entry) => entry.text), ['first', 'second']);
});
