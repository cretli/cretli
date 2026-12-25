import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createChatArchivist, parseArchivistVerdict } from '../lib/chat-archivist.js';
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { collectForkSubtreeIds } from '../lib/chat-tree.js';
import { buildChatFamilyIndex, collectForkSubtreeIdsFromIndex } from '../lib/chat-archive-policy.js';

test.after(removeIsolatedDataDir);
const NOW = Date.parse('2026-11-19T12:00:00Z');
const OLD = new Date(NOW - 10 * 86400000).toISOString();
let counter = 0;
function world(extra = {}) {
  const chats = [{ id: 'root', title: 'Finish task', updatedAt: OLD, workspaceFolder: '/workspace' }];
  const pages = new Map();
  const page = () => ({ ok: true, headSeq: 2, events: [
    { seq: 1, rec: { kind: 'localUser', text: 'Implement the requested fix.' } },
    { seq: 2, rec: { kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text: 'The fix is implemented and tested. All requested work is complete.' }] } } } },
  ] });
  const updates = [];
  const deps = {
    storePath: path.join(ISOLATED_DATA_DIR, `archivist-${counter++}.json`),
    now: () => NOW,
    loadChats: async () => structuredClone(chats),
    history: async (id) => structuredClone(pages.get(id) || page()),
    isChatRunConfirmedIdle: () => true,
    listChildren: () => [], listForChat: () => [],
    listTodos: async () => ({ items: [] }), loadLayout: () => ({ favoriteChatIds: [] }),
    generate: async () => ({ text: JSON.stringify({ verdict: 'completed', reason: 'Explicit completion.', evidence: chats.map((chat) => ({ chatId: chat.id, seq: 2 })) }), provider: 'fake', model: 'test' }),
    updateChat: async (id, patch) => {
      updates.push({ id, patch });
      const ids = collectForkSubtreeIds(chats, id);
      for (const chat of chats) if (ids.has(chat.id)) {
        chat.archivedAt = patch.archived ? new Date(NOW).toISOString() : '';
        chat.updatedAt = new Date(NOW).toISOString();
      }
      return chats.find((chat) => chat.id === id);
    },
    ...extra,
  };
  return { chats, pages, updates, deps, service: createChatArchivist(deps), page };
}

test('assessment uses bounded evidence, does not archive, and persists across instances', async () => {
  const w = world();
  const assessment = await w.service.assess('root');
  assert.equal(assessment.verdict, 'completed');
  assert.deepEqual(w.updates, []);
  assert.equal((await createChatArchivist(w.deps).report()).items[0].id, assessment.id);
  assert.equal(assessment.model, 'test');
});

test('explicit archive and restore cover the whole family and record the decisions', async () => {
  const w = world();
  w.chats.push({ id: 'child', title: 'Child', forkParentChatId: 'root', updatedAt: OLD });
  const assessment = await w.service.assess('root');
  const action = await w.service.archive(assessment.id);
  assert.equal(action.status, 'archived');
  assert.equal(w.updates.length, 1);
  assert.ok(w.chats.every((chat) => chat.archivedAt));
  await w.service.restore(action.id);
  assert.ok(w.chats.every((chat) => !chat.archivedAt));
  assert.deepEqual((await w.service.report()).items.map((row) => row.kind), ['restore', 'archive', 'assessment']);
});

test('unsupported verdicts, malformed JSON, and invented citations cannot authorize archive', async () => {
  for (const text of ['yes', '{}', '{"verdict":"completed","reason":"done","evidence":[{"chatId":"root","seq":99}]}']) {
    const w = world({ generate: async () => ({ text }) });
    const assessment = await w.service.assess('root');
    assert.equal(assessment.verdict, 'uncertain');
    await assert.rejects(() => w.service.archive(assessment.id), { code: 'assessment_required' });
  }
  assert.equal(parseArchivistVerdict('{"verdict":"completed","reason":"done","evidence":[{"chatId":"root","seq":1}]}', [{ chatId: 'root', seq: 1, role: 'user' }]).verdict, 'uncertain');
});

test('completion requires evidence for every family member', async () => {
  const w = world({ generate: async () => ({ text: '{"verdict":"completed","reason":"done","evidence":[{"chatId":"root","seq":2}]}' }) });
  w.chats.push({ id: 'child', forkParentChatId: 'root', updatedAt: OLD });
  assert.equal((await w.service.assess('root')).verdict, 'uncertain');
});

test('open TODOs, live runs, favorites, and pending delegations prevent assessment', async () => {
  for (const deps of [
    { listTodos: async () => ({ items: [{ status: 'doing', linkedChatIds: ['root'] }] }) },
    { isChatRunConfirmedIdle: () => false },
    { loadLayout: () => ({ favoriteChatIds: ['root'] }) },
    { listChildren: () => [{ status: 'running' }] },
    { listForChat: () => [{ status: 'running' }] },
    { listTodos: async () => { throw new Error('unreadable'); } },
  ]) {
    const w = world(deps);
    await assert.rejects(() => w.service.assess('root'));
    assert.deepEqual(w.updates, []);
  }
});

test('a change while the model runs invalidates even a positive answer', async () => {
  const w = world();
  const original = w.deps.generate;
  w.deps.generate = async () => {
    w.pages.set('root', { ...w.page(), headSeq: 3 });
    return original();
  };
  assert.equal((await w.service.assess('root')).reason, 'chat_changed');
});

test('new messages, a new descendant, and open TODOs after assessment block archive', async () => {
  for (const change of [
    (w) => w.pages.set('root', { ...w.page(), headSeq: 3 }),
    (w) => w.chats.push({ id: 'new', updatedAt: OLD, forkParentChatId: 'root' }),
    (w) => { w.deps.listTodos = async () => ({ items: [{ status: 'todo', chatId: 'root' }] }); },
  ]) {
    const w = world();
    const assessment = await w.service.assess('root');
    change(w);
    await assert.rejects(() => w.service.archive(assessment.id));
    assert.deepEqual(w.updates, []);
  }
});

test('provider failures and missing history remain uncertain', async () => {
  const unavailable = world({ generate: async () => { throw new Error('provider error'); } });
  assert.equal((await unavailable.service.assess('root')).reason, 'provider_unavailable');
  const empty = world({ history: async () => ({ ok: true, headSeq: 0, events: [] }) });
  assert.equal((await empty.service.assess('root')).reason, 'insufficient_history');
});

test('an assessment cannot be reused after restore or used after expiry', async () => {
  const w = world();
  const assessment = await w.service.assess('root');
  const action = await w.service.archive(assessment.id);
  await w.service.restore(action.id);
  await assert.rejects(() => w.service.archive(assessment.id), { code: 'assessment_used' });
  let clock = NOW;
  const expired = world({ now: () => clock });
  const old = await expired.service.assess('root');
  clock += 86400001;
  await assert.rejects(() => expired.service.archive(old.id), { code: 'assessment_expired' });
});

test('write failures stay in the journal and corrupt journals fail closed', async () => {
  const w = world({ updateChat: async () => { throw new Error('write failed'); } });
  const assessment = await w.service.assess('root');
  await assert.rejects(() => w.service.archive(assessment.id));
  assert.equal((await w.service.report()).items[0].status, 'failed');
  fs.writeFileSync(w.deps.storePath, '{broken');
  await assert.rejects(() => w.service.archive(assessment.id));
});

test('restoration refuses changed families and preserves unrelated archived descendants', async () => {
  const w = world();
  const assessment = await w.service.assess('root');
  const action = await w.service.archive(assessment.id);
  w.chats.push({ id: 'new', forkParentChatId: 'root', updatedAt: OLD, archivedAt: 'other' });
  await assert.rejects(() => w.service.restore(action.id), { code: 'chat_changed' });
  assert.equal(w.updates.length, 1);
  const mixed = world();
  mixed.chats.push({ id: 'archived-child', forkParentChatId: 'root', updatedAt: OLD, archivedAt: 'old' });
  await assert.rejects(() => mixed.service.assess('root'), { code: 'family_archived_member' });
});

test('concurrent archive requests serialize and only one changes the store', async () => {
  const w = world();
  const assessment = await w.service.assess('root');
  const results = await Promise.allSettled([w.service.archive(assessment.id), w.service.archive(assessment.id)]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(w.updates.length, 1);
});

const openItems = [{ title: 'Finish review', detail: 'Review the remaining change.' }, { title: 'Document', detail: 'Write the missing docs.' }];
function followupWorld(extra = {}) {
  return world({ dataDir: path.join(ISOLATED_DATA_DIR, `todos-${counter++}`), listTodos: realListTodos,
    generate: async () => ({ text: JSON.stringify({ verdict: 'needs_action', reason: 'Work remains', openItems }) }), ...extra });
}
import { addTodo as realAddTodo, listTodos as realListTodos } from '../lib/persist/todos-store.js';
import { CHAT_ARCHIVE_GRACE_MS } from '../lib/chat-archive-policy.js';
const selection = [{ index: 0, title: 'Edited review' }, { index: 1, title: 'Document' }];

test('manual grace is retained for both archive operations; idle and old records retain day thresholds', async () => {
  for (const followups of [false, true]) {
    const w = followups ? followupWorld() : world();
    w.chats[0].updatedAt = new Date(NOW - 3600000).toISOString();
    await assert.rejects(() => w.service.assess('root'), { code: 'family_recent' });
    const a = await w.service.assess('root', { mode: 'manual' });
    assert.equal(a.graceMs, CHAT_ARCHIVE_GRACE_MS);
    assert.equal(a.refSeq, 2);
    assert.equal((await (followups ? w.service.archiveWithFollowups(a.id, selection) : w.service.archive(a.id))).status, 'archived');
  }
  const recent = world();
  recent.chats[0].updatedAt = new Date(NOW - 300000).toISOString();
  await assert.rejects(() => recent.service.assess('root', { mode: 'manual' }), { code: 'family_recent', details: { retryAfterMs: CHAT_ARCHIVE_GRACE_MS - 300000 } });
  const old = world();
  const a = await old.service.assess('root');
  const doc = JSON.parse(fs.readFileSync(old.deps.storePath));
  delete doc.items[0].graceMs;
  fs.writeFileSync(old.deps.storePath, JSON.stringify(doc));
  assert.equal((await old.service.archive(a.id)).status, 'archived');
});

test('open items are bounded and filtered without changing verdict; refSeq falls back to head', async () => {
  for (const input of [null, {}, [null, {}, { title: 1, detail: 'x' }, ...Array(8).fill({ title: 'x'.repeat(150), detail: 'y'.repeat(700) })]]) {
    const parsed = parseArchivistVerdict(JSON.stringify({ verdict: 'needs_action', reason: 'pending', openItems: input }), []);
    assert.equal(parsed.verdict, 'needs_action');
    assert.ok(parsed.openItems.length <= 5);
    for (const item of parsed.openItems) { assert.equal(item.title.length, 120); assert.equal(item.detail.length, 600); }
  }
  assert.deepEqual(parseArchivistVerdict(JSON.stringify({ verdict: 'uncertain', reason: 'unknown', openItems }), []).openItems, []);
  const w = followupWorld({ history: async () => ({ headSeq: 7, events: [{ seq: 1, rec: { kind: 'localUser', text: 'Do work' } }] }) });
  assert.equal((await w.service.assess('root')).refSeq, 7);
});

test('followups create unlinked ideas in the root workspace, archive family, replay and restore', async () => {
  const w = followupWorld();
  w.chats.push({ id: 'child', forkParentChatId: 'root', updatedAt: OLD, workspaceFolder: '/workspace' });
  const a = await w.service.assess('root');
  const action = await w.service.archiveWithFollowups(a.id, selection);
  assert.equal(action.status, 'archived');
  assert.equal(action.members.length, 2);
  assert.ok(action.archivedAt);
  const todos = (await realListTodos(w.deps.dataDir, '/workspace')).items;
  assert.equal(todos.length, 2);
  for (const todo of todos) {
    assert.equal(todo.status, 'idea');
    assert.ok(!todo.createdByChatId);
    assert.deepEqual(todo.linkedChatIds || [], []);
    assert.match(todo.body, /cretli-ref chat=root seq=2/);
  }
  assert.deepEqual(await w.service.archiveWithFollowups(a.id, selection), action);
  await w.service.restore(action.id);
  assert.ok(w.chats.every((chat) => !chat.archivedAt));
  assert.equal((await realListTodos(w.deps.dataDir, '/workspace')).items.length, 2);
});

test('changed stamp creates no todo; completed and uncertain cannot create followups', async () => {
  const w = followupWorld();
  const a = await w.service.assess('root');
  w.pages.set('root', { ...w.page(), headSeq: 3 });
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, selection), { code: 'chat_changed' });
  assert.equal((await realListTodos(w.deps.dataDir, '/workspace')).items.length, 0);
  for (const verdict of ['completed', 'uncertain']) {
    const other = world({ generate: async () => ({ text: JSON.stringify({ verdict, reason: 'reason', evidence: [{ chatId: 'root', seq: 2 }] }) }) });
    const assessment = await other.service.assess('root');
    await assert.rejects(() => other.service.archiveWithFollowups(assessment.id, selection), { code: 'assessment_required' });
  }
});

test('failed archive resumes after expiry, skips recorded ids, rejects changed payload and returns ids on changed chat', async () => {
  let clock = NOW;
  const w = followupWorld({ now: () => clock, updateChat: async () => { throw new Error('write failure'); } });
  const a = await w.service.assess('root');
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, selection));
  assert.equal((await w.service.report()).items[0].status, 'failed');
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, [{ index: 0, title: 'Different' }]), { code: 'followups_payload_mismatch' });
  w.pages.set('root', { ...w.page(), headSeq: 3 });
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, selection), (error) => error.code === 'chat_changed' && Object.keys(error.action.todoIds).length === 2);
  w.pages.clear();
  clock += 2 * 86400000;
  w.deps.addTodo = async () => { throw new Error('recorded ids must be skipped'); };
  w.deps.updateChat = async () => { w.chats[0].archivedAt = new Date(clock).toISOString(); return w.chats[0]; };
  // updateChat is captured when the service is constructed.
  const resumed = createChatArchivist(w.deps);
  assert.equal((await resumed.archiveWithFollowups(a.id, selection)).status, 'archived');
  assert.equal((await realListTodos(w.deps.dataDir, '/workspace')).items.length, 2);
});

test('crash window after addTodo replays its key; already archived recovery precedes snapshot', async () => {
  let crash = true;
  const w = followupWorld({ addTodo: async (...args) => {
    const result = await realAddTodo(...args);
    if (crash) { crash = false; throw new Error('crash before id persistence'); }
    return result;
  } });
  const a = await w.service.assess('root');
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, selection));
  assert.equal((await realListTodos(w.deps.dataDir, '/workspace')).items.length, 1);
  const action = await w.service.archiveWithFollowups(a.id, selection);
  assert.equal((await realListTodos(w.deps.dataDir, '/workspace')).items.length, 2);
  const doc = JSON.parse(fs.readFileSync(w.deps.storePath));
  doc.items.find((row) => row.id === action.id).status = 'pending';
  fs.writeFileSync(w.deps.storePath, JSON.stringify(doc));
  const recovered = await w.service.archiveWithFollowups(a.id, selection);
  assert.equal(recovered.status, 'archived');
  assert.equal(recovered.archivedAt, w.chats[0].archivedAt);
  assert.deepEqual(recovered.members, action.members);
  w.chats.push({ id: 'new', forkParentChatId: 'root', archivedAt: 'different' });
  await assert.rejects(() => w.service.restore(action.id), { code: 'chat_changed' });
});

test('followup validation and expiry happen before any write, with old assessment grace fallback', async () => {
  let clock = NOW;
  const w = followupWorld({ now: () => clock });
  const a = await w.service.assess('root');
  for (const selected of [[], [{ index: 9, title: 'Task' }], [{ index: 0, title: '' }], [{ index: 0, title: 'x'.repeat(121) }], [selection[0], selection[0]]]) {
    await assert.rejects(() => w.service.archiveWithFollowups(a.id, selected), { code: 'invalid_request' });
  }
  assert.equal((await w.service.report()).items.length, 1);
  clock += 86400001;
  await assert.rejects(() => w.service.archiveWithFollowups(a.id, selection), { code: 'assessment_expired' });
  clock = NOW;
  const doc = JSON.parse(fs.readFileSync(w.deps.storePath));
  delete doc.items[0].graceMs;
  fs.writeFileSync(w.deps.storePath, JSON.stringify(doc));
  assert.equal((await w.service.archiveWithFollowups(a.id, selection)).status, 'archived');
});

test('a refused family names the gate: pinned, running, recent fork, too large', async () => {
  const pinned = world();
  pinned.chats.push({ id: 'pin', forkParentChatId: 'root', updatedAt: OLD, watcherPinned: true });
  await assert.rejects(() => pinned.service.assess('root', { mode: 'manual' }), { code: 'family_pinned' });
  const running = world({ isChatRunConfirmedIdle: ({ chatId }) => chatId !== 'busy' });
  running.chats.push({ id: 'busy', forkParentChatId: 'root', updatedAt: OLD });
  await assert.rejects(() => running.service.assess('root', { mode: 'manual' }), { code: 'family_running' });
  const recentFork = world();
  recentFork.chats.push({ id: 'fresh', forkParentChatId: 'root', updatedAt: new Date(NOW - 60000).toISOString() });
  await assert.rejects(() => recentFork.service.assess('root', { mode: 'manual' }), { code: 'family_recent', details: { retryAfterMs: CHAT_ARCHIVE_GRACE_MS - 60000 } });
  const large = world();
  for (let i = 0; i < 10; i += 1) large.chats.push({ id: `fork-${i}`, forkParentChatId: 'root', updatedAt: OLD });
  await assert.rejects(() => large.service.assess('root', { mode: 'manual' }), { code: 'family_too_large', details: { count: 11, max: 10 } });
  assert.deepEqual([pinned, running, recentFork, large].flatMap((w) => w.updates), []);
});

function localWorld(extra = {}) {
  return world({
    config: () => ({ enabled: true, localAI: true, idleMs: 86400000, skipUnread: true }),
    listPending: async () => ({ items: [] }),
    ...extra,
  });
}
const unsure = async () => ({ text: JSON.stringify({ verdict: 'uncertain', reason: 'Missing details.' }) });

test('automatic assessment accepts explicit handoff and never archives the other owner', async () => {
  const w = localWorld({ listTodos: async () => ({ items: [
    { id: 'todo', createdByChatId: 'root', status: 'doing', claimedByChatId: 'owner' },
  ] }) });
  w.chats.push({ id: 'owner', workspaceFolder: '/workspace', updatedAt: new Date(NOW).toISOString() });
  const generate = w.deps.generate;
  w.deps.generate = input => {
    assert.match(input.prompt, /"transferred":true/);
    return generate(input);
  };
  await w.service.sweep();
  assert.deepEqual(w.updates, [{ id: 'root', patch: { archived: true, archivedDescendants: [] } }]);
  assert.equal(w.chats[1].archivedAt, undefined);
});

test('open tasks, pending decisions, unread results, missing owners and disabled AI block automatic calls', async () => {
  for (const extra of [
    { listTodos: async () => ({ items: [{ createdByChatId: 'root', status: 'ready' }] }) },
    { listTodos: async () => ({ items: [{ linkedChatIds: ['root'], status: 'doing', claimedByChatId: 'missing' }] }) },
    { listPending: async () => ({ items: [{ subject: { chatId: 'root' } }] }) },
    { config: () => ({ enabled: true, localAI: false, idleMs: 1 }) },
    { unread: true },
  ]) {
    const w = localWorld(extra);
    if (extra.unread) w.chats[0].lastFinishedAt = OLD;
    await w.service.sweep();
    assert.equal((await w.service.report()).items.length, 0);
    assert.equal(w.updates.length, 0);
  }
});

test('uncertainty survives restart and keeping a chat suppresses repeat assessments', async () => {
  const w = localWorld({ generate: unsure });
  await Promise.all([w.service.sweep(), w.service.sweep()]);
  const service = createChatArchivist(w.deps);
  const [row] = service.pending('root');
  assert.equal(row.reason, 'Missing details.');
  await service.decide(row.id, 'keep');
  await service.sweep();
  assert.deepEqual(service.pending(), []);
  assert.equal((await service.report()).items.length, 1);
  assert.equal(w.updates.length, 0);
});

test('human archive tolerates opening the chat but refuses new messages', async () => {
  for (const changed of [true, false]) {
    const w = localWorld({ generate: unsure });
    await w.service.sweep();
    const [row] = w.service.pending();
    w.chats[0].lastSeenAt = new Date(NOW).toISOString();
    if (changed) {
      w.pages.set('root', { ...w.page(), headSeq: 3 });
      await assert.rejects(w.service.decide(row.id, 'archive'), /chat_changed/);
      assert.equal(w.updates.length, 0);
    } else {
      const action = await w.service.decide(row.id, 'archive');
      assert.equal(action.status, 'archived');
      await w.service.restore(action.id);
      assert.equal(w.updates.length, 2);
    }
    assert.deepEqual(w.service.pending(), []);
  }
});

test('a later user question prevents automatic archive even with valid earlier evidence', async () => {
  const w = localWorld();
  const page = w.page();
  page.events.push({ seq: 3, rec: { kind: 'localUser', text: 'What about the second issue?' } });
  w.pages.set('root', page);
  await w.service.sweep();
  assert.equal(w.updates.length, 0);
  assert.equal(w.service.pending().length, 1);
});

test('provider outage and disable during inference never fall back to idle archiving', async () => {
  const w = localWorld({ generate: async () => { throw new Error('offline'); } });
  assert.equal((await w.service.sweep()).reason, 'provider_unavailable');
  assert.deepEqual(w.service.pending(), []);
  assert.equal(w.updates.length, 0);
  const other = localWorld();
  const generate = other.deps.generate;
  const cfg = other.deps.config();
  other.deps.config = () => cfg;
  other.deps.generate = async input => {
    cfg.enabled = false;
    return generate(input);
  };
  const service = createChatArchivist(other.deps);
  await service.sweep();
  assert.equal(other.updates.length, 0);
});

test('a server-posted decision blocks archival without an assistant marker', async () => {
  const w = localWorld({ getWidget: id => id === 'choice' ? { type: 'decision', state: 'live' } : null });
  const page = w.page();
  page.events.push({ seq: 3, rec: { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: 'choice' }) } });
  w.pages.set('root', page);
  await w.service.sweep();
  assert.equal(w.service.pending()[0].reason, 'unresolved_widget');
  assert.equal(w.updates.length, 0);
});

function widgetWorld(extra = {}) {
  const w = localWorld(extra);
  const page = w.page();
  page.events[1].rec.event.message.content[0].text = 'Choose a task.\ncretli-widget id=choice';
  w.pages.set('root', page);
  return w;
}

test('live choices and missing cards require human review even after a linked task was completed', async () => {
  for (const widget of [null, { type: 'consent' }, { type: 'decision' }, { type: 'secret_request' },
    { type: 'todo', props: { todo_ids: ['done', 'other'] } }]) {
    const w = widgetWorld({
      getWidget: (id, chatId) => {
        assert.equal(id, 'choice');
        assert.equal(chatId, 'root');
        return widget && { ...widget, state: 'live' };
      },
      listTodos: async () => ({ items: [
        { id: 'done', status: 'done', createdByChatId: 'root' },
        { id: 'other', status: 'doing' },
      ] }),
    });
    await w.service.sweep();
    assert.equal(w.service.pending()[0].reason, 'unresolved_widget');
    assert.equal(w.updates.length, 0);
  }
});

test('completed card supplies newer status and optional offers do not expand the user request', async () => {
  const w = widgetWorld({
    getWidget: () => ({ type: 'todo', state: 'live', props: { todo_ids: ['task'] } }),
    listTodos: async () => ({ items: [{ id: 'task', status: 'done', updatedAt: new Date(NOW).toISOString(), createdByChatId: 'root' }] }),
  });
  let prompt;
  const generate = w.deps.generate;
  w.deps.generate = input => { prompt = input.prompt; return generate(input); };
  await w.service.sweep();
  assert.match(prompt, /"updatedAfterChat":true/);
  assert.match(prompt, /Optional offers/);
  assert.match(prompt, /"unresolved":false/);
  assert.equal(w.updates.length, 1);
});

test('a widget that changes after assessment invalidates the archive action', async () => {
  let state = 'done';
  const w = widgetWorld({ getWidget: () => ({ type: 'decision', state }) });
  const assessment = await w.service.assess('root', { automatic: true, idleDays: 1 });
  state = 'live';
  await assert.rejects(w.service.archive(assessment.id), /chat_changed/);
  assert.equal(w.updates.length, 0);
});

test('completion elsewhere refreshes an unresolved card without a new source message', async () => {
  let time = NOW;
  const task = { id: 'target', status: 'ready' };
  const w = widgetWorld({
    now: () => time,
    getWidget: () => ({ type: 'todo', state: 'live', props: { todo_ids: ['target'] } }),
    listTodos: async () => ({ items: [task] }),
  });
  await w.service.sweep();
  assert.equal(w.service.pending().length, 1);
  time += 3600001;
  await w.service.sweep();
  assert.equal((await w.service.report()).items.length, 1);
  task.status = 'done';
  time += 3600001;
  await w.service.sweep();
  assert.equal(w.service.pending().length, 0);
  assert.equal(w.updates.length, 1);
});

test('a completed task cannot answer an explicit request for deployment permission', async () => {
  for (const question of ['Zrestartować teraz?', 'Should I deploy now?']) {
    const w = localWorld({ listTodos: async () => ({ items: [{ id: 'todo', status: 'done', createdByChatId: 'root' }] }) });
    const page = w.page();
    page.events[1].rec.event.message.content[0].text += '\n' + question;
    w.pages.set('root', page);
    await w.service.sweep();
    assert.equal(w.service.pending()[0]?.reason, 'pending_operation');
    assert.equal(w.updates.length, 0);
  }
});

test('a disputed optional commit is reviewed while an explicit commit request stays open', async () => {
  for (const explicit of [true, false]) {
    const w = localWorld({ generate: async () => ({ text: JSON.stringify({ verdict: 'needs_action', reason: 'Missing commit.' }) }) });
    const page = w.page();
    page.events[0].rec.text = explicit ? 'Commit the changes.' : 'Show progress.';
    page.events[1].rec.event.message.content[0].text += ' If you want, I can commit.';
    w.pages.set('root', page);
    const result = await w.service.sweep();
    assert.equal(result.verdict, explicit ? 'needs_action' : 'uncertain');
    assert.equal(w.updates.length, 0);
  }
});

test('local sweep processes 22 finished delegates independently, then their parent', async () => {
  const delegates = Array.from({ length: 22 }, (_, i) => ({
    id: 'child-' + i, forkParentChatId: 'root', delegationParentChatId: 'root', updatedAt: OLD,
  }));
  const jobs = delegates.map(({ id }) => ({ childChatId: id, status: 'completed',
    assignment: 'Test the patch', report: 'All tests passed', finalReportAcceptedAt: OLD }));
  const w = localWorld({
    listForChat: id => jobs.filter(job => job.childChatId === id),
    listChildren: id => id === 'root' ? jobs : [],
    generate: async ({ prompt }) => {
      const id = w.chats.slice(1).find(chat => !chat.archivedAt)?.id || 'root';
      if (id !== 'root') assert.match(prompt, /All tests passed/);
      return { text: JSON.stringify({ verdict: 'completed', reason: 'Done', evidence: [{ chatId: id, seq: 2 }] }) };
    },
  });
  w.chats.push(...delegates);
  for (const chat of delegates) w.pages.set(chat.id, { ok: true, headSeq: 2, events: [] });
  for (let i = 0; i <= delegates.length; i++) await w.service.sweep();
  assert.deepEqual(w.updates.map(row => row.id), [...delegates.map(chat => chat.id), 'root']);
  assert.equal(w.updates.at(-1).patch.archivedDescendants.length, 22);
});

test('local sweep keeps protected siblings and their parent while archiving an idle fork', async () => {
  const w = localWorld({
    loadLayout: () => ({ favoriteChatIds: ['star'] }),
    listForChat: id => id === 'active' ? [{ status: 'running', childChatId: id }] : [],
    generate: async () => ({ text: JSON.stringify({ verdict: 'completed', reason: 'Done',
      evidence: [{ chatId: 'done', seq: 2 }] }) }),
  });
  for (const id of ['star', 'unread', 'active', 'done']) w.chats.push({
    id, forkParentChatId: 'root', updatedAt: OLD,
    ...(id === 'active' ? { delegationParentChatId: 'root' } : {}),
    ...(id === 'unread' ? { lastFinishedAt: OLD } : {}),
  });
  await w.service.sweep();
  await w.service.sweep();
  assert.deepEqual(w.updates.map(row => row.id), ['done']);
});

test('local assessment traverses archived intermediates to protect a live grandchild', async () => {
  const w = localWorld();
  w.chats.push({ id: 'middle', forkParentChatId: 'root', archivedAt: OLD, updatedAt: OLD },
    { id: 'new', forkParentChatId: 'middle', updatedAt: new Date(NOW).toISOString() });
  await w.service.sweep();
  assert.equal(w.updates.length, 0);
});

test('accepted delegation report cannot override a later human request or a blocked outcome', async () => {
  for (const taskOutcome of ['blocked', 'failure', 'success']) {
    const w = localWorld({ listForChat: id => [{ childChatId: id, status: 'completed', taskOutcome,
      assignment: 'Test', report: 'Passed', finalReportAcceptedAt: OLD }] });
    w.chats[0].delegationParentChatId = 'controller';
    if (taskOutcome === 'success') {
      const page = w.page();
      page.events.push({ seq: 3, rec: { kind: 'localUser', text: 'Also test on another device.' } });
      page.headSeq = 3;
      w.pages.set('root', page);
    }
    await w.service.sweep();
    assert.equal(w.updates.length, 0);
  }
});

test('automatic history records the project, model and reason even after a chat move', async () => {
  const w = localWorld();
  await w.service.sweep();
  w.chats[0].workspaceFolder = '/moved';
  const [action, assessment] = (await w.service.report()).items;
  assert.equal(action.kind, 'archive');
  assert.equal(action.status, 'archived');
  for (const row of [action, assessment]) {
    assert.equal(row.project, '/workspace');
    assert.equal(row.automatic, true);
    assert.equal(row.provider, 'fake');
    assert.equal(row.model, 'test');
    assert.equal(row.reason, 'Explicit completion.');
  }
});

const REPORT = 'All five findings were verified. PASS.';
function delegatedWorld({ jobs, events = [], extra = {} } = {}) {
  let prompt = '';
  const w = localWorld({
    listForChat: id => jobs || [{ childChatId: id, status: 'completed', taskOutcome: 'success', assignment: 'review',
      report: REPORT, finalReportAcceptedAt: OLD, createdAt: OLD }],
    generate: async (input) => {
      prompt = input.prompt;
      return { text: JSON.stringify({ verdict: 'completed', reason: 'Report delivered.', evidence: [{ chatId: 'root', seq: 9 }] }) };
    },
    ...extra,
  });
  w.chats[0].delegationParentChatId = 'controller';
  const text = 'Review the delegated task.';
  w.pages.set('root', { ok: true, headSeq: 9, events: [
    { seq: 1, rec: { kind: 'localUser', text, contextMessageId: 'kick', origin: { kind: 'delegation', sourceChatId: 'controller' } } },
    { seq: 2, rec: { kind: 'sdk', event: { type: 'user', message: { content: [{ type: 'text', text }] }, contextMessageId: 'kick' } } },
    ...events,
  ] });
  return { w, prompt: () => prompt };
}

test('a delegation kickoff is not a human request, so the accepted report is the evidence', async () => {
  const { w, prompt } = delegatedWorld();
  await w.service.sweep();
  assert.match(prompt(), /All five findings were verified/);
  assert.match(prompt(), /"requiredCitations":\[\{"chatId":"root","seq":9\}\]/);
  assert.equal(w.updates.length, 1);
});

test('a typed message, later activity or a newer unfinished round disables the delegation report', async () => {
  const job = { childChatId: 'root', status: 'completed', taskOutcome: 'success', assignment: 'review', report: REPORT, finalReportAcceptedAt: OLD, createdAt: OLD };
  const later = new Date(Date.parse(OLD) + 3600000).toISOString();
  for (const options of [
    { events: [{ seq: 3, rec: { kind: 'localUser', text: 'Also check the docs.' } }] },
    { events: [{ seq: 3, rec: { kind: 'sdk', event: { type: 'user', message: { content: 'Also check the docs.' } } } }] },
    { events: [{ seq: 3, rec: { kind: 'sdk', createdAt: later, event: { type: 'tool_call' } } }] },
    { jobs: [{ ...job, status: 'interrupted', createdAt: later }, job] },
  ]) {
    const { w, prompt } = delegatedWorld(options);
    await w.service.sweep();
    assert.doesNotMatch(prompt(), /All five findings/);
    assert.equal(w.updates.length, 0);
  }
});

test('human chats get no citation hint and the last reply keeps its ending', async () => {
  const w = localWorld();
  const page = w.page();
  page.events[1].rec.event.message.content[0].text = `${'x'.repeat(5000)} Everything requested is done.`;
  w.pages.set('root', page);
  const generate = w.deps.generate;
  let prompt = '';
  w.deps.generate = input => { prompt = input.prompt; return generate(input); };
  await w.service.sweep();
  assert.doesNotMatch(prompt, /requiredCitations/);
  assert.match(prompt, /Everything requested is done/);
  assert.equal(w.updates.length, 1);
});

test('pending results from older evidence rules are assessed once more, human decisions are not', async () => {
  let verdict = { verdict: 'completed', reason: 'Done', evidence: [{ chatId: 'root', seq: 1 }] };
  let calls = 0;
  const w = localWorld({ generate: async () => { calls += 1; return { text: JSON.stringify(verdict) }; } });
  await w.service.sweep();
  assert.equal(w.service.pending()[0].reason, 'missing_evidence');
  await createChatArchivist(w.deps).sweep();
  assert.equal(calls, 1);
  const file = `${w.deps.storePath}.reviews.json`;
  const rows = JSON.parse(fs.readFileSync(file));
  delete rows[0][1].rules;
  rows[0][1].reason = 'The model explained its doubt in words.';
  fs.writeFileSync(file, JSON.stringify(rows));
  verdict = { ...verdict, evidence: [{ chatId: 'root', seq: 2 }] };
  await createChatArchivist(w.deps).sweep();
  assert.equal(calls, 2);
  assert.equal(w.updates.length, 1);
  w.chats[0].archivedAt = '';
  w.chats[0].updatedAt = OLD;
  fs.writeFileSync(file, JSON.stringify([['root', { status: 'kept', updatedAt: OLD }]]));
  await createChatArchivist(w.deps).sweep();
  assert.equal(calls, 2);
});

test('a sweep over blocked families gives other work a turn between them', async () => {
  let turns = 0;
  let running = true;
  const count = () => { turns += 1; if (running) setImmediate(count); };
  const w = world({
    config: () => ({ enabled: true, localAI: true, idleMs: 7 * 86400000 }),
    isChatRunConfirmedIdle: () => false,
  });
  for (let i = 0; i < 7; i += 1) w.chats.push({ id: `chat-${i}`, title: 'Busy', updatedAt: OLD, workspaceFolder: '/workspace' });
  setImmediate(count);
  await w.service.sweep();
  running = false;
  assert.ok(turns >= 7, `expected a turn per family, got ${turns}`);
  assert.deepEqual(w.updates, []);
});

test('collectForkSubtreeIdsFromIndex matches the list walk, also for cycles and unknown roots', () => {
  const chats = [{ id: 'loop-a', forkParentChatId: 'loop-b' }, { id: 'loop-b', forkParentChatId: 'loop-a' }, { id: 'self', forkParentChatId: 'self' }];
  for (let i = 0; i < 200; i += 1) chats.push({ id: `c${i}`, forkParentChatId: i % 6 === 0 ? '' : ` c${(i * 7) % 90} ` });
  chats.push({ id: 'orphan', forkParentChatId: 'missing' });
  const index = buildChatFamilyIndex(chats);
  for (const root of [...chats.map((chat) => chat.id), 'missing', '', null]) {
    assert.deepEqual([...collectForkSubtreeIdsFromIndex(index, root)].sort(), [...collectForkSubtreeIds(chats, root)].sort(), String(root));
  }
});
