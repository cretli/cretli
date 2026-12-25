import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { useChatsBackendFromEnv, registerChatsBackendTeardown, seedChatRows } from './helpers/chats-backends.js';


// Isolated data dir; must be set before the persist modules are imported.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-title-history-'));
process.env.CRETLI_DATA_DIR = dataDir;

await useChatsBackendFromEnv();
const { addChatAsync, applyAutoTitleAsync, deleteChatAsync, inferChatTitleSource, loadChatsAsync, setChatTitleLockedAsync, updateChatAsync } = await import('../lib/persist/chats-persist.js');
const { titleCorrectionStats, appendChatTitleHistory, getChatTitleHistory, MAX_TITLE_HISTORY, setChatTitleHistorySeq } = await import(
  '../lib/persist/chat-title-history-persist.js'
);
const { __clearChatListUpdateClientsForTest, subscribeChatListUpdates } = await import(
  '../lib/chat-list-updates.js'
);

function fakeWs(sent) {
  return { readyState: 1, bufferedAmount: 0, send: (m) => sent.push(JSON.parse(m)), once() {} };
}

try {
  appendChatTitleHistory('quality', { source: 'auto', title: 'Search' });
  appendChatTitleHistory('quality', { kind: 'summary', source: 'auto', summary: 'Updated' });
  appendChatTitleHistory('quality', { source: 'manual', title: 'Search UI' });
  appendChatTitleHistory('quality', { source: 'manual', title: 'Search panel' });
  appendChatTitleHistory('quality', { source: 'auto', title: 'Search bar' });
  assert.deepEqual(titleCorrectionStats(), { automatic: 2, corrected: 1 });
  // migration: placeholder names => default, everything else => manual, temp skipped
  await seedChatRows([
    { id: 'm1', title: 'Claude chat 872', cursorSessionId: 's1' },
    { id: 'm2', title: 'Codex chat 865', cursorSessionId: 's2' },
    { id: 'm3', title: 'Chat 3', cursorSessionId: 's3' },
    { id: 'm4', title: 'Fix login bug', cursorSessionId: 's4' },
    { id: 'm5', title: '[Temp] Chat title', cursorSessionId: 's5', isTemporary: true, forkKind: 'title' },
  ]);
  const migrated = Object.fromEntries((await loadChatsAsync()).map((c) => [c.id, c.titleSource]));
  assert.equal(migrated.m1, 'default');
  assert.equal(migrated.m2, 'default');
  assert.equal(migrated.m3, 'default');
  assert.equal(migrated.m4, 'manual');
  assert.equal(migrated.m5, undefined);
  assert.equal(inferChatTitleSource({ title: 'SDK chat 1' }), 'default');

  // new chats: default title => default; explicit title => manual
  const fresh = await addChatAsync('sess-a', 'Claude chat 5', undefined, undefined, undefined, {});
  assert.equal(fresh.titleSource, 'default');
  const named = await addChatAsync('sess-b', 'My project', undefined, undefined, undefined, {});
  assert.equal(named.titleSource, 'manual');
  const temp = await addChatAsync('sess-t', '[Temp] Chat title', undefined, undefined, undefined, {
    isTemporary: true,
    forkKind: 'title',
  });
  assert.equal(temp.titleSource, undefined);

  // auto applies on default, appends history, broadcasts
  const sent = [];
  subscribeChatListUpdates(fakeWs(sent));
  const r1 = await applyAutoTitleAsync(fresh.id, 'api: add title service', { reason: 'first' });
  assert.equal(r1.applied, true);
  assert.equal(r1.chat.titleSource, 'auto');
  assert.equal(r1.chat.titleRev, 1);
  // The frame carries the row content so a client patches one chat instead of refetching the list.
  assert.deepEqual(sent.at(-1), {
    type: 'chatsChanged',
    reason: 'title',
    chatId: fresh.id,
    title: 'api: add title service',
    titleSource: 'auto',
  });
  let hist = getChatTitleHistory(fresh.id);
  assert.equal(hist.length, 1);
  assert.equal(hist[0].source, 'auto');
  assert.equal(hist[0].reason, 'first');

  // dedup identical title
  const r2 = await applyAutoTitleAsync(fresh.id, 'api: add title service');
  assert.equal(r2.applied, false);
  assert.equal(r2.skipped, 'unchanged');
  assert.equal(getChatTitleHistory(fresh.id).length, 1);

  // manual rename: source manual, history, auto no longer overrides
  const renamed = await updateChatAsync(fresh.id, { title: 'Mine' });
  assert.equal(renamed.titleSource, 'manual');
  assert.equal(getChatTitleHistory(fresh.id).at(-1).source, 'manual');
  assert.deepEqual(sent.at(-1), {
    type: 'chatsChanged',
    reason: 'title',
    chatId: fresh.id,
    title: 'Mine',
    titleSource: 'manual',
  }, 'a manual rename broadcasts its new title too');
  const blocked = await applyAutoTitleAsync(fresh.id, 'something else');
  assert.equal(blocked.applied, false);
  assert.equal(blocked.skipped, 'manual');
  assert.equal((await loadChatsAsync()).find((c) => c.id === fresh.id).title, 'Mine');

  // explicit regenerate overrides manual
  const forced = await applyAutoTitleAsync(fresh.id, 'forced: regenerated', { force: true, reason: 'regenerate' });
  assert.equal(forced.applied, true);
  assert.equal(forced.chat.titleSource, 'auto');

  // title lock: the source flips while the text stays — the frame must carry both, or the
  // client would have to refetch the whole list to learn the lock state.
  const lockable = await addChatAsync('sess-l', 'Plain chat', undefined, undefined, undefined, {});
  await applyAutoTitleAsync(lockable.id, 'Generated title', { force: true });
  sent.length = 0;
  await setChatTitleLockedAsync(lockable.id, true);
  assert.deepEqual(sent.at(-1), {
    type: 'chatsChanged',
    reason: 'title',
    chatId: lockable.id,
    title: 'Generated title',
    titleSource: 'manual',
  }, 'the lock toggle broadcasts the title with its new source');

  // race: generation started at rev N, manual rename in the meantime => stale / manual wins
  const racer = await addChatAsync('sess-r', 'Codex chat 9', undefined, undefined, undefined, {});
  const observed = (await loadChatsAsync()).find((c) => c.id === racer.id).titleRev || 0;
  await updateChatAsync(racer.id, { title: 'Typed by user' });
  const lost = await applyAutoTitleAsync(racer.id, 'late auto title', { expectedVersion: observed });
  assert.equal(lost.applied, false);
  assert.equal((await loadChatsAsync()).find((c) => c.id === racer.id).title, 'Typed by user');
  // stale with force still blocked by CAS
  const stale = await applyAutoTitleAsync(racer.id, 'late auto title', { expectedVersion: observed, force: true });
  assert.equal(stale.skipped, 'stale');

  // unknown chat / empty title
  assert.equal((await applyAutoTitleAsync('nope', 'x')).skipped, 'not_found');
  assert.equal((await applyAutoTitleAsync(fresh.id, '  ')).skipped, 'empty');

  // summary field on auto-title + summary-only entries (including empty title) + setChatTitleHistorySeq skips summary entries
  const withSum = await addChatAsync('sess-sum', 'Claude chat 77', undefined, undefined, undefined, {});
  const sumRes = await applyAutoTitleAsync(withSum.id, 'UI: unified analysis', {
    reason: 'quick_replies',
    summary: 'Combined quick replies with auto-title updates.',
  });
  assert.equal(sumRes.applied, true);
  let sumHist = getChatTitleHistory(withSum.id);
  assert.equal(sumHist.length, 1);
  assert.equal(sumHist[0].summary, 'Combined quick replies with auto-title updates.');
  assert.equal(sumHist[0].reason, 'quick_replies');

  assert.equal(appendChatTitleHistory(withSum.id, {
    title: '',
    source: 'auto',
    reason: 'quick_replies',
    kind: 'summary',
    summary: 'Added unit tests for summary history.',
    seq: 12,
  }), true);
  // duplicate seq for summary-only entry is rejected
  assert.equal(appendChatTitleHistory(withSum.id, {
    title: '',
    source: 'auto',
    reason: 'quick_replies',
    kind: 'summary',
    summary: 'Different wording same seq.',
    seq: 12,
  }), false);
  // setChatTitleHistorySeq skips summary entries and annotates the title entry
  assert.equal(setChatTitleHistorySeq(withSum.id, 'UI: unified analysis', 9), true);
  sumHist = getChatTitleHistory(withSum.id);
  assert.equal(sumHist.length, 2);
  assert.equal(sumHist[0].seq, 9);
  assert.equal(sumHist[1].kind, 'summary');
  assert.equal(sumHist[1].seq, 12);

  // history cap
  const capped = await addChatAsync('sess-c', 'Qwen chat 1', undefined, undefined, undefined, {});
  for (let i = 0; i < MAX_TITLE_HISTORY + 5; i += 1) await applyAutoTitleAsync(capped.id, `topic ${i}`, { force: true });
  const capHist = getChatTitleHistory(capped.id);
  assert.equal(capHist.length, MAX_TITLE_HISTORY);
  assert.equal(capHist.at(-1).title, `topic ${MAX_TITLE_HISTORY + 4}`);

  // list stays small: history is not embedded in chats.json
  assert.equal(Object.prototype.hasOwnProperty.call((await loadChatsAsync()).find((c) => c.id === capped.id), 'titleHistory'), false);

  // delete cleans history
  await deleteChatAsync(capped.id);
  assert.equal(getChatTitleHistory(capped.id).length, 0);

  // PATCH route ignores client-supplied titleSource
  const src = fs.readFileSync(new URL('../lib/routes/chats-routes.js', import.meta.url), 'utf8');
  assert.match(src, /delete body\.titleSource;/);
  assert.match(src, /delete body\.titleHistory;/);

  console.log('chat-title-history.test.js OK');
} finally {
  __clearChatListUpdateClientsForTest();
  fs.rmSync(dataDir, { recursive: true, force: true });
}

registerChatsBackendTeardown();
