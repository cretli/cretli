import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { resolveDataPath } from '../lib/runtime-paths.js';
import { getWriteStats, resetWriteStats } from '../lib/persist/atomic-write.js';
import {
  appendContextSendManifest,
  getContextManifestSnapshotWrites,
  getContextPreviewMarker,
  listContextSendManifests,
  setContextPreviewMarker,
  JOURNAL_COMPACT_LINES,
  ASYNC_COMPACT_MIN_BYTES,
  waitForContextManifestCompaction,
  packStore,
  pruneStore,
  unpackStore,
  STORE_MAX_BYTES,
} from '../lib/persist/context-send-manifests-persist.js';

test.after(() => removeIsolatedDataDir());

test('N sends do not trigger N snapshot rewrites and survive a cold reload', () => {
  resetWriteStats();
  const chatId = 'chat-journal';
  listContextSendManifests(chatId); // warm the cache
  const before = getContextManifestSnapshotWrites();
  const n = 15; // stays under MAX_MANIFESTS_PER_CHAT
  for (let i = 0; i < n; i += 1) appendContextSendManifest(chatId, { sendId: `s${i}` });
  assert.ok(getContextManifestSnapshotWrites() - before < 2);
  assert.ok(n < JOURNAL_COMPACT_LINES);
  // Journal exists, snapshot not rewritten per send.
  assert.ok(fs.existsSync(resolveDataPath('context-send-manifests.json.journal')));
  const journalStats = getWriteStats().rows.find((row) => row.key === 'context-send-manifests.json.journal');
  assert.equal(journalStats?.writes, n);
  assert.equal(journalStats?.bytes, fs.statSync(resolveDataPath('context-send-manifests.json.journal')).size);
  assert.equal(listContextSendManifests(chatId).length, n);
  assert.equal(appendContextSendManifest(chatId, { sendId: 's0' }), false);
});

test('identical preview markers are no-ops; a changed marker still journals and survives reload', async () => {
  const chatId = `chat-preview-${Date.now()}`;
  // A recent timestamp: previews older than MANIFEST_MAX_AGE_MS (7 days) are pruned on reload.
  const marker = { revision: 'rev-1', adapter: 'a', previewedAt: new Date(Date.now() - 60_000).toISOString() };
  const journal = resolveDataPath('context-send-manifests.json.journal');
  const size = () => (fs.existsSync(journal) ? fs.statSync(journal).size : 0);
  const writes = getContextManifestSnapshotWrites();
  const start = size();
  setContextPreviewMarker(chatId, marker);
  const afterFirst = size();
  assert.ok(afterFirst > start, 'first marker is journaled');
  setContextPreviewMarker(chatId, { ...marker });
  setContextPreviewMarker(chatId, { ...marker });
  assert.equal(size(), afterFirst, 'identical markers append nothing');
  const changed = { ...marker, revision: 'rev-2' };
  setContextPreviewMarker(chatId, changed);
  assert.ok(size() > afterFirst, 'changed marker is journaled');
  assert.equal(getContextManifestSnapshotWrites(), writes, 'no snapshot rewrite for markers');
  const cold = await import(`../lib/persist/context-send-manifests-persist.js?cold=${Date.now()}`);
  assert.deepEqual(cold.getContextPreviewMarker(chatId), changed, 'changed marker replays after a cold module reload');
});

test('journal replay restores entries when only the journal exists (torn tail ignored)', () => {
  const snap = resolveDataPath('context-send-manifests.json');
  const journal = `${snap}.journal`;
  fs.rmSync(snap, { force: true });
  const row = { sendId: 'r1', recordedAt: new Date().toISOString() };
  fs.writeFileSync(journal, `${JSON.stringify({ op: 'append', chatId: 'c2', row })}\n{"op":"app`);
  const list = listContextSendManifests('c2');
  assert.deepEqual(list.map((r) => r.sendId), ['r1']);
  // Load folded the journal into the snapshot.
  assert.ok(fs.existsSync(snap));
  assert.ok(!fs.existsSync(journal));
});

test('compaction bounds the journal and applies retention to old legacy rows', () => {
  const snap = resolveDataPath('context-send-manifests.json');
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  fs.writeFileSync(snap, JSON.stringify({ v: 1, chats: { stale: [{ sendId: 'x', recordedAt: old }] }, previews: {} }));
  assert.deepEqual(listContextSendManifests('stale'), []);
  for (let i = 0; i < JOURNAL_COMPACT_LINES + 5; i += 1) appendContextSendManifest('c3', { sendId: `k${i}` });
  const data = JSON.parse(fs.readFileSync(snap, 'utf8'));
  assert.ok(!('stale' in data.chats));
  assert.ok(data.chats.c3.length > 0);
});

test('oversized legacy snapshot compacts in a worker and replays writes made during compaction', async () => {
  const snap = resolveDataPath('context-send-manifests.json');
  fs.rmSync(`${snap}.journal`, { force: true });
  fs.rmSync(`${snap}.pre-prune.bak`, { force: true });
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const payload = 'x'.repeat(1024 * 1024);
  const rows = Array.from({ length: Math.ceil(ASYNC_COMPACT_MIN_BYTES / payload.length) + 1 }, (_, i) => ({
    sendId: `old-${i}`, recordedAt: old, entries: payload,
  }));
  fs.writeFileSync(snap, JSON.stringify({ v: 1, chats: { old: rows }, previews: {} }));
  listContextSendManifests('old');
  appendContextSendManifest('new', { sendId: 'live' });
  let eventLoopTurn = false;
  setImmediate(() => { eventLoopTurn = true; });
  await waitForContextManifestCompaction();
  assert.equal(eventLoopTurn, true, 'large compaction yields to the event loop');
  const saved = JSON.parse(fs.readFileSync(snap, 'utf8'));
  assert.equal(saved.chats.old, undefined);
  assert.equal(saved.chats.new[0].sendId, 'live');
  assert.ok(fs.existsSync(`${snap}.pre-prune.bak`));
});

test('a corrupt oversized snapshot is left untouched by the compaction worker', async () => {
  const snap = resolveDataPath('context-send-manifests.json');
  fs.rmSync(`${snap}.journal`, { force: true });
  const corrupt = `{"v":1,"chats":${'x'.repeat(ASYNC_COMPACT_MIN_BYTES)}`;
  fs.writeFileSync(snap, corrupt);
  listContextSendManifests('c1');
  appendContextSendManifest('c1', { sendId: 'after-corruption' });
  await waitForContextManifestCompaction();
  assert.equal(fs.statSync(snap).size, Buffer.byteLength(corrupt));
  assert.ok(fs.readFileSync(`${snap}.journal`, 'utf8').includes('after-corruption'));
});

const manifest = (sendId, entries, at = Date.now()) => ({
  sendId, recordedAt: new Date(at).toISOString(), entries, blocks: [{ id: 'b', entryIds: ['e0'] }], budget: { used: 1 },
});
const bigEntries = (tag, count = 60) => Array.from({ length: count }, (_, i) => ({ id: `${tag}-${i}`, contentHash: 'h'.repeat(300) }));

test('the snapshot stores repeated entries once and loads back the same rows', async () => {
  const snap = resolveDataPath('context-send-manifests.json');
  fs.rmSync(`${snap}.journal`, { force: true });
  const chats = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`dup-${i}`, [manifest(`d${i}`, bigEntries(`p${i % 2}`))]]));
  const expected = structuredClone(chats);
  fs.writeFileSync(snap, JSON.stringify({ v: 1, chats, previews: {} }));
  const legacyBytes = fs.statSync(snap).size;
  appendContextSendManifest('dup-new', manifest('n1', bigEntries('p0')));
  const cold = await import(`../lib/persist/context-send-manifests-persist.js?dup=${Date.now()}`);
  assert.deepEqual(cold.listContextSendManifests('dup-7'), expected['dup-7']);
  assert.deepEqual(cold.listContextSendManifests('dup-new')[0].entries, bigEntries('p0'));
  assert.ok(fs.statSync(snap).size < legacyBytes / 10, 'repeated lists are stored once');
  assert.equal(JSON.parse(fs.readFileSync(snap, 'utf8')).v, 2);
  assert.deepEqual(unpackStore(JSON.parse(JSON.stringify(packStore({ chats: structuredClone(expected), previews: {} })))).chats, expected);
});

test('the byte cap also holds when every chat has only protected rows', () => {
  const now = Date.now();
  const chats = Object.fromEntries(Array.from({ length: 700 }, (_, i) => [`own-${i}`, [manifest(`o${i}`, bigEntries(`own${i}`), now - (700 - i) * 1000)]]));
  const store = { chats, previews: {} };
  assert.equal(pruneStore(store, now), true);
  assert.ok(Buffer.byteLength(JSON.stringify(packStore(store))) <= STORE_MAX_BYTES * 1.01);
  assert.equal(Object.keys(store.chats).length, 700, 'no chat loses its newest row');
  assert.equal(store.chats['own-0'][0].compacted, true);
  assert.equal(store.chats['own-699'][0].entries.length, 60);
});
