import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createCodexSubagentCapture, createCodexNativeSubagentSink, readCodexSubagentHistory, createCodexNativeSubagentAdapter, mapCodexItem } from '../lib/codex/codex-native-subagents.ts';
import { runCodexAppServerTurn } from '../lib/codex/codex-app-server.ts';
import { normalizeNativeSubagentEvent } from '../lib/native-subagents/contract.js';

const ROOT = 'root-thread'; const A = 'child-a'; const B = 'child-b';
const spawn = (child, path) => ({ method: 'item/started', params: { threadId: ROOT, turnId: 't0', item: { type: 'subAgentActivity', id: `s-${child}`, kind: 'started', agentThreadId: child, agentPath: path } } });
const turnStart = (thread, turn, at) => ({ method: 'turn/started', params: { threadId: thread, turn: { id: turn, status: 'inProgress', startedAt: at } } });
const msg = (thread, turn, id, text) => ({ method: 'item/completed', params: { threadId: thread, turnId: turn, item: { type: 'agentMessage', id, text } } });
const done = (thread, turn, status = 'completed') => ({ method: 'turn/completed', params: { threadId: thread, turn: { id: turn, status, startedAt: 100 } } });
const all = (cap, events) => events.flatMap((e) => cap.observe(e));

test('live: two parallel children keep separate identities, text and status; parent items are ignored', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  const out = all(cap, [spawn(A, '/root/alpha'), spawn(B, '/root/bravo'), turnStart(A, 'ta', 100), turnStart(B, 'tb', 101), msg(A, 'ta', 'ma', 'ALPHA'), msg(B, 'tb', 'mb', 'BRAVO'), msg(ROOT, 't0', 'mp', 'parent text'), done(B, 'tb'), done(A, 'ta')]);
  out.forEach(normalizeNativeSubagentEvent);
  assert.deepEqual(out.filter((e) => e.type === 'discovered').map((e) => [e.nativeAgentId, e.title, e.nativeSessionId]), [[A, 'alpha', 'sess'], [B, 'bravo', 'sess']]);
  assert.deepEqual(out.filter((e) => e.type === 'message').map((e) => [e.nativeAgentId, e.text]), [[A, 'ALPHA'], [B, 'BRAVO']]);
  assert.ok(!out.some((e) => e.text === 'parent text'));
  assert.deepEqual(out.filter((e) => e.type === 'status' && e.status === 'completed').map((e) => e.nativeAgentId), [B, A]);
});

test('live: unknown threads (no announced ancestry) are not accepted', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  assert.deepEqual(all(cap, [turnStart('stranger', 'x', 1), msg('stranger', 'x', 'm', 'hi')]), []);
  assert.deepEqual(all(cap, [{ method: 'thread/started', params: { thread: { id: 'fake', parentThreadId: 'not-mine' } } }]), []);
});

test('live: transport end leaves running child unknown without native terminal evidence', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  all(cap, [spawn(A, '/root/a'), turnStart(A, 'ta', 5)]);
  const fin = cap.finish('app-server-closed');
  assert.equal(fin.length, 1); assert.equal(fin[0].status, 'unknown'); assert.equal(fin[0].evidence, 'app-server-closed');
  assert.deepEqual(cap.finish('again'), []);
});

test('live: a later turn of the same child is a new, newer invocation; replayed old turn keeps its id', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  const out = all(cap, [spawn(A, '/root/a'), turnStart(A, 't1', 10), msg(A, 't1', 'm1', 'one'), done(A, 't1'), turnStart(A, 't2', 20), msg(A, 't2', 'm2', 'two')]);
  const seqs = out.filter((e) => e.type === 'message').map((e) => [e.invocationId, e.invocationSeq]);
  assert.deepEqual(seqs, [['t1', 10], ['t2', 20]]);
});

test('mapCodexItem: command and mcp tools become call/result pairs; partial item has no result', () => {
  const head = { harness: 'codex', nativeSessionId: 's', nativeAgentId: A, invocationId: 't' };
  const cmd = { type: 'commandExecution', id: 'c1', command: 'ls', cwd: '/x', aggregatedOutput: 'out', exitCode: 2, status: 'completed' };
  const full = mapCodexItem(head, cmd, { complete: true });
  assert.deepEqual(full.map((e) => e.type), ['tool_call', 'tool_result']); assert.equal(full[1].isError, true);
  assert.deepEqual(mapCodexItem(head, cmd, { complete: false }).map((e) => e.type), ['tool_call']);
  assert.deepEqual(mapCodexItem(head, { type: 'plan', id: 'p' }, { complete: true }), []);
});

function fakeClient(threads) {
  const calls = [];
  return { calls, closed: 0, close() { this.closed += 1; }, async request(method, params) {
    calls.push([method, params.threadId]);
    const t = threads[params.threadId]; if (!t) throw new Error('thread not found');
    if (method === 'thread/read') return { thread: t.meta };
    if (method === 'thread/turns/list') return { data: t.turns, nextCursor: null };
    throw new Error('unexpected');
  } };
}
const tree = () => ({
  [ROOT]: { meta: { id: ROOT, sessionId: 'sess', parentThreadId: null }, turns: [{ id: 't0', items: [
    { type: 'subAgentActivity', id: 'x1', kind: 'started', agentThreadId: A, agentPath: '/root/a' }, { type: 'subAgentActivity', id: 'x2', kind: 'started', agentThreadId: B, agentPath: '/root/b' }] }] },
  [A]: { meta: { id: A, parentThreadId: ROOT, agentNickname: 'Ada', model: 'm' }, turns: [{ id: 'ta', status: 'completed', startedAt: 100, items: [{ type: 'agentMessage', id: 'ma', text: 'ALPHA' }] }] },
  [B]: { meta: { id: B, parentThreadId: ROOT }, turns: [{ id: 'tb', status: 'inProgress', startedAt: 101, items: [{ type: 'agentMessage', id: 'mb', text: 'BRAVO' }] }] },
});

test('history: reads announced children, verifies ancestry, no status for in-progress turn, no writes', async () => {
  const client = fakeClient(tree());
  const events = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT, workspaceFolder: '/w' }, { open: async () => client });
  events.forEach(normalizeNativeSubagentEvent);
  assert.equal(client.closed, 1);
  assert.ok(client.calls.every(([m]) => m === 'thread/read' || m === 'thread/turns/list'));
  assert.equal(events.filter((e) => e.type === 'status' && e.nativeAgentId === A)[0].status, 'completed');
  assert.equal(events.filter((e) => e.type === 'status' && e.nativeAgentId === B).length, 0);
  assert.deepEqual(events.filter((e) => e.type === 'message').map((e) => e.text).sort(), ['ALPHA', 'BRAVO']);
});

test('history: a thread that does not confirm the announcing parent is skipped; unknown root yields nothing', async () => {
  const t = tree(); t[B].meta.parentThreadId = 'other-root';
  const events = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => fakeClient(t) });
  assert.ok(!events.some((e) => e.nativeAgentId === B));
  assert.deepEqual(await readCodexSubagentHistory({ id: 'c', codexThreadId: 'missing' }, { open: async () => fakeClient(t) }).catch(() => 'err'), 'err');
  assert.deepEqual(await readCodexSubagentHistory({ id: 'c' }, { open: async () => { throw new Error('must not open'); } }), []);
});

test('live and history events share keys so the projection can dedupe them', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  const live = all(cap, [spawn(A, '/root/a'), turnStart(A, 'ta', 100), msg(A, 'ta', 'ma', 'ALPHA')]).find((e) => e.type === 'message');
  const hist = mapCodexItem({ harness: 'codex', nativeSessionId: 'sess', nativeAgentId: A, invocationId: 'ta', invocationSeq: 100 }, { type: 'agentMessage', id: 'ma', text: 'ALPHA' }, { complete: true })[0];
  assert.equal(normalizeNativeSubagentEvent(live).key, normalizeNativeSubagentEvent(hist).key);
});

test('app-server run: observeAll sees child notifications that the parent filter drops', async () => {
  const seenAll = []; const seenParent = [];
  const client = { async run(_p, onNotification, observeAll) { for (const e of [spawn(A, '/r/a'), msg(A, 'ta', 'm', 'x'), msg(ROOT, 't0', 'p', 'parent')]) { observeAll?.(e); if (e.params.threadId === ROOT) onNotification(e); } } };
  await runCodexAppServerTurn(client, 'go', { observeAll: (e) => seenAll.push(e), onEvent: (e) => seenParent.push(e) });
  assert.equal(seenAll.length, 3); assert.equal(seenParent.length, 2);
});

test('sink: serializes ingest, isolates errors; adapter declares honest capabilities', async () => {
  const calls = []; let fail = true;
  const sink = createCodexNativeSubagentSink(async (ev) => { calls.push(ev.length); if (fail) { fail = false; throw new Error('boom'); } }, () => calls.push('err'));
  sink.setRoot(ROOT, 'sess');
  sink.push(spawn(A, '/r/a')); sink.push(turnStart(A, 'ta', 1));
  await sink.flush();
  assert.deepEqual(calls, [1, 'err', 1]);
  const adapter = createCodexNativeSubagentAdapter();
  assert.deepEqual({ ...adapter.capabilities }, { discovery: true, live: true, history: true, status: true });
});

test('reload: random native ids, late old completion/items cannot replace a newer invocation', async () => {
  const { emptyNativeDocument, applyNativeEvent, readNativeDocument } = await import('../lib/native-subagents/projection.js');
  const doc = emptyNativeDocument('parent');
  const ingest = (events) => events.forEach(e => applyNativeEvent(doc, normalizeNativeSubagentEvent(e), 'w', 'stamp', 'boot'));
  const first = createCodexSubagentCapture(); first.setRoot(ROOT, 'sess');
  ingest(all(first, [spawn(A, '/root/a'), turnStart(A, 'z-random', 10), msg(A, 'z-random', 'm1', 'one'), turnStart(A, 'a-random', 20)]));
  const rows = readNativeDocument(doc, { workspaceKey: 'w', bootId: 'boot', identityMappings: true }).subagents;
  assert.deepEqual(rows[0].invocationSeqs, { 'z-random': 10, 'a-random': 20 });
  const restored = createCodexSubagentCapture({ existing: rows }); restored.setRoot(ROOT, 'sess');
  ingest(all(restored, [msg(A, 'unseen-old', 'late', 'late'), done(A, 'z-random'), turnStart(A, 'b-new', 30), msg(A, 'a-random', 'm2', 'two'), done(A, 'a-random')]));
  let row = readNativeDocument(doc, { workspaceKey: 'w', bootId: 'boot' }).subagents[0];
  assert.equal(row.currentInvocationId, 'b-new'); assert.equal(row.status, 'running');
  ingest(restored.finish('unexpected-transport-loss'));
  row = readNativeDocument(doc, { workspaceKey: 'w', bootId: 'boot' }).subagents[0];
  assert.equal(row.status, 'unknown');
});

test('live discovery: sendInput/wait targets never establish child ancestry; session changes discard restored children', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  for (const tool of ['sendInput', 'wait', 'closeAgent']) {
    assert.deepEqual(cap.observe({ method: 'item/completed', params: { threadId: ROOT, item: { type: 'collabAgentToolCall', tool, receiverThreadIds: ['unrelated'] } } }), []);
  }
  cap.observe(spawn(A, '/root/a')); cap.setRoot('new-root', 'new-session');
  assert.deepEqual(cap.observe(turnStart(A, 'foreign', 100)), []);
});

test('parent completion and native interruption: only native evidence terminates a child', () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  all(cap, [spawn(A, '/root/a'), turnStart(A, 'ta', 1)]);
  assert.deepEqual(cap.observe(done(ROOT, 'parent')), []);
  assert.equal(cap.observe(msg(A, 'ta', 'after', 'still active'))[0].text, 'still active');
  const interrupted = spawn(A, '/root/a'); interrupted.method = 'item/completed'; interrupted.params.item.kind = 'interrupted';
  assert.equal(cap.observe(interrupted).find(e => e.type === 'status').status, 'stopped');
});

test('history: pagination, old-protocol fallback, errors close the client', async () => {
  const t = tree(); const c = fakeClient(t); const request = c.request.bind(c);
  let pages = 0;
  c.request = async (method, params) => {
    if (method === 'thread/turns/list' && params.threadId === A) {
      pages += 1; return { data: params.cursor ? [] : t[A].turns, nextCursor: params.cursor ? null : 'page-2' };
    }
    return request(method, params);
  };
  await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => c });
  assert.equal(pages, 2); assert.equal(c.closed, 1);
  const fallback = fakeClient(t); const req = fallback.request.bind(fallback);
  fallback.request = async (method, params) => method === 'thread/turns/list' ? Promise.reject(new Error('method not found'))
    : params.includeTurns ? { thread: { ...t[params.threadId].meta, turns: t[params.threadId].turns } } : req(method, params);
  assert.ok((await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => fallback })).some(e => e.text === 'ALPHA'));
  const failed = fakeClient(t); failed.request = async () => { throw new Error('read failed'); };
  await assert.rejects(readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => failed }), { code: 'codex_history_unavailable' });
  assert.equal(failed.closed, 1);
});

test('SDK history without timestamps orders resumed invocations and does not invent timestamps', async () => {
  const t = tree();
  t[A].turns = [
    { id: 'z-old', status: 'completed', startedAt: null, items: [{ type: 'agentMessage', id: 'm-old', text: 'one' }] },
    { id: 'a-new', status: 'interrupted', startedAt: null, items: [{ type: 'agentMessage', id: 'm-new', text: 'two' }] },
  ];
  const events = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => fakeClient(t) });
  assert.deepEqual(events.filter(e => e.type === 'status' && e.nativeAgentId === A).map(e => [e.invocationId, e.invocationSeq, e.status]), [['z-old', 0, 'completed'], ['a-new', 1, 'stopped']]);
});

test('native activity alias reaches parent tool renderer and is recovered from history', async () => {
  const { normalizeCodexThreadEvent } = await import('../lib/agent-harness/codex-event-normalizer.ts');
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  const event = spawn(A, '/root/a');
  assert.equal(cap.observe(event)[0].toolCallAlias, event.params.item.id);
  const tool = normalizeCodexThreadEvent(event)[0];
  assert.equal(tool.name, 'Agent'); assert.equal(tool.call_id, event.params.item.id);
  const history = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => fakeClient(tree()) });
  assert.equal(history.find(e => e.type === 'discovered' && e.nativeAgentId === A).toolCallAlias, 'x1');
});

test('history pagination is bounded and SDK capability advertises no child live stream', async () => {
  const c = fakeClient(tree()); const request = c.request.bind(c); let pages = 0;
  c.request = async (method, params) => method === 'thread/turns/list' && params.threadId === A
    ? (pages += 1, { data: tree()[A].turns, nextCursor: 'more' }) : request(method, params);
  const events = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => c });
  assert.equal(pages, 20);
  assert.equal(events.find(e => e.type === 'history_completeness' && e.nativeAgentId === A).completeness, 'partial');
  const previous = process.env.CRETLI_CODEX_APP_SERVER;
  try { process.env.CRETLI_CODEX_APP_SERVER = '0'; assert.equal(createCodexNativeSubagentAdapter().capabilities.live, false); }
  finally { if (previous == null) delete process.env.CRETLI_CODEX_APP_SERVER; else process.env.CRETLI_CODEX_APP_SERVER = previous; }
});

test('projection retains the original Codex tool alias when a resume activity supplies another', async () => {
  const { emptyNativeDocument, applyNativeEvent, readNativeDocument } = await import('../lib/native-subagents/projection.js');
  const doc = emptyNativeDocument('parent');
  const head = { harness: 'codex', nativeSessionId: 'sess', nativeAgentId: A };
  for (const event of [
    { ...head, type: 'discovered', toolCallAlias: 'spawn-alias' },
    { ...head, type: 'status', invocationId: 'first', invocationSeq: 1, status: 'running' },
    { ...head, type: 'discovered', toolCallAlias: 'resume-alias' },
  ]) applyNativeEvent(doc, normalizeNativeSubagentEvent(event), 'w', 'stamp', 'boot');
  const row = readNativeDocument(doc, { workspaceKey: 'w', bootId: 'boot' }).subagents[0];
  assert.equal(row.toolCallAlias, 'spawn-alias');
  assert.ok(Object.hasOwn(row.invocationAliases, 'spawn-alias'));
  assert.ok(Object.hasOwn(row.invocationAliases, 'resume-alias'));
});

test('same-second native turns retain distinct order through live, persisted reload, and history', async () => {
  const cap = createCodexSubagentCapture(); cap.setRoot(ROOT, 'sess');
  const live = all(cap, [spawn(A, '/root/a'), turnStart(A, 'z-first', 100), turnStart(A, 'a-next', 100)]);
  assert.deepEqual(live.filter(e => e.type === 'status').map(e => e.invocationSeq), [100, 101]);
  const restored = createCodexSubagentCapture({ existing: [{ harness: 'codex', nativeSessionId: 'sess', nativeAgentId: A, currentInvocationId: 'a-next', currentInvocationSeq: 101, invocationSeqs: { 'z-first': 100, 'a-next': 101 } }] });
  restored.setRoot(ROOT, 'sess');
  assert.equal(restored.observe(done(A, 'z-first'))[0].invocationSeq, 100);
  assert.equal(restored.observe(turnStart(A, 'b-third', 100))[0].invocationSeq, 102);
  const t = tree(); t[A].turns = [{ id: 'z-first', startedAt: 100, status: 'completed' }, { id: 'a-next', startedAt: 100, status: 'interrupted' }];
  const history = await readCodexSubagentHistory({ id: 'c', codexThreadId: ROOT }, { open: async () => fakeClient(t) });
  assert.deepEqual(history.filter(e => e.type === 'status' && e.nativeAgentId === A).map(e => e.invocationSeq), [100, 101]);
});
