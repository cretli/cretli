/**
 * Legacy `chats.json` store: seen/finished read markers are applied in memory and written by one deferred flush
 * (or by the next ordinary write), instead of a whole-file rewrite per marker. A write also records the content
 * revision of the bytes it wrote, so the next snapshot read does not re-parse the file.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  addChat,
  flushChatReadMarks,
  getChatById,
  getChatsReadStats,
  hasPendingChatReadMarks,
  loadChatsSnapshot,
  markChatReadState,
  peekChatsSnapshot,
  resetChatsCacheForTests,
  saveChats,
  updateChat,
} from '../lib/persist/chats-legacy-store.js';

const dataFile = path.join(process.env.CRETLI_DATA_DIR, 'chats.json');
const storeUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'persist', 'chats-legacy-store.js')).href;

function onDisk(id) {
  return JSON.parse(fs.readFileSync(dataFile, 'utf8')).chats.find((c) => c.id === id);
}

function seed() {
  resetChatsCacheForTests();
  saveChats([], { allowShrink: true });
  addChat('s-a', 'A', undefined, '/w', undefined, { id: 'a' });
  addChat('s-b', 'B', undefined, '/w', undefined, { id: 'b' });
}

test('a seen marker is visible at once but written only by the deferred flush', () => {
  seed();
  const before = fs.statSync(dataFile).mtimeMs;
  const state = markChatReadState('a', { seenAt: '2026-11-01T10:00:00.000Z' });
  assert.equal(state?.lastSeenAt, '2026-11-01T10:00:00.000Z');
  assert.equal(hasPendingChatReadMarks(), true);
  assert.equal(fs.statSync(dataFile).mtimeMs, before, 'no whole-file rewrite for a read marker');
  assert.equal(onDisk('a').lastSeenAt, undefined);
  // Every reader of this process sees the marker.
  assert.equal(getChatById('a')?.lastSeenAt, '2026-11-01T10:00:00.000Z');
  const snap1 = peekChatsSnapshot();
  assert.equal(snap1.chats.find((c) => c.id === 'a')?.lastSeenAt, '2026-11-01T10:00:00.000Z');
  assert.match(snap1.revision, /^pending:/);
  // A second marker changes the revision (equal revision = equal rows).
  markChatReadState('b', { finishedAt: '2026-11-01T10:01:00.000Z' });
  const snap2 = loadChatsSnapshot();
  assert.notEqual(snap2.revision, snap1.revision);

  assert.deepEqual(flushChatReadMarks(), { written: true });
  assert.equal(hasPendingChatReadMarks(), false);
  assert.equal(onDisk('a').lastSeenAt, '2026-11-01T10:00:00.000Z');
  assert.equal(onDisk('b').lastFinishedAt, '2026-11-01T10:01:00.000Z');
  assert.deepEqual(flushChatReadMarks(), { written: false });
});

test('the next ordinary write carries pending markers along', () => {
  seed();
  markChatReadState('a', { seenAt: '2026-11-02T10:00:00.000Z' });
  updateChat('b', { title: 'B2' });
  assert.equal(hasPendingChatReadMarks(), false);
  assert.equal(onDisk('a').lastSeenAt, '2026-11-02T10:00:00.000Z');
  assert.equal(onDisk('b').title, 'B2');
});

test('an auto-archive postpone stays synchronous', () => {
  seed();
  markChatReadState('a', { archivePostponedAt: '2026-11-03T10:00:00.000Z' });
  assert.equal(hasPendingChatReadMarks(), false);
  assert.equal(onDisk('a').autoArchivePostponedAt, '2026-11-03T10:00:00.000Z');
});

test('a file changed behind the process wins over pending markers', () => {
  seed();
  markChatReadState('a', { seenAt: '2026-11-04T10:00:00.000Z' });
  const external = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  external.chats.find((c) => c.id === 'b').title = 'External';
  fs.writeFileSync(`${dataFile}.ext`, JSON.stringify(external, null, 2));
  fs.renameSync(`${dataFile}.ext`, dataFile);
  const snap = peekChatsSnapshot();
  assert.equal(snap.chats.find((c) => c.id === 'b')?.title, 'External');
  assert.doesNotMatch(snap.revision, /^pending:/);
  assert.deepEqual(flushChatReadMarks(), { written: false });
  assert.equal(onDisk('b').title, 'External');
});

test('a write records the revision of its bytes: the next snapshot does not re-parse', () => {
  seed();
  updateChat('a', { title: 'A2' });
  const parses = getChatsReadStats().parses;
  const snap = peekChatsSnapshot();
  assert.equal(getChatsReadStats().parses, parses, 'snapshot after a write reuses the cached rows');
  assert.equal(snap.revision, createHash('sha1').update(fs.readFileSync(dataFile)).digest('hex'));
});

test('a clean exit writes pending markers', () => {
  seed();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { markChatReadState } = await import(${JSON.stringify(storeUrl)});
    markChatReadState('a', { seenAt: '2026-11-05T10:00:00.000Z' });
  `], { env: process.env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(onDisk('a').lastSeenAt, '2026-11-05T10:00:00.000Z');
});

test('same-size in-place rewrite inside the racy stat window still refreshes snapshot immediately', () => {
  seed();
  const snap1 = peekChatsSnapshot();
  const raw = fs.readFileSync(dataFile, 'utf8');
  const updated = raw.replace('"title": "A"', '"title": "Z"');
  assert.equal(Buffer.byteLength(updated), Buffer.byteLength(raw));
  fs.writeFileSync(dataFile, updated, 'utf8');
  const snap2 = peekChatsSnapshot();
  assert.notEqual(snap2.revision, snap1.revision);
  assert.equal(snap2.chats.find((c) => c.id === 'a')?.title, 'Z');
});

test('unchanged file past the racy stat window hits stat-guarded cache and external rename invalidates it', () => {
  seed();
  // Age mtime by 2 seconds so the stat signature sits cleanly past the 50 ms racy window.
  const past = new Date(Date.now() - 2000);
  fs.utimesSync(dataFile, past, past);
  const snap1 = peekChatsSnapshot();
  const statsBefore = getChatsReadStats();
  const snap2 = peekChatsSnapshot();
  const statsAfter = getChatsReadStats();
  assert.equal(snap2.revision, snap1.revision);
  assert.equal(statsAfter.parses, statsBefore.parses);
  assert.equal(statsAfter.hits, statsBefore.hits + 1);

  const external = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
  external.chats.find((c) => c.id === 'b').title = 'Renamed';
  fs.writeFileSync(`${dataFile}.swap`, JSON.stringify(external, null, 2));
  fs.renameSync(`${dataFile}.swap`, dataFile);
  const snap3 = peekChatsSnapshot();
  assert.notEqual(snap3.revision, snap1.revision);
  assert.equal(snap3.chats.find((c) => c.id === 'b')?.title, 'Renamed');
});

test('addChat keeps cache warm without re-parse and isolates returned object from cached rows', () => {
  seed();
  const parsesBefore = getChatsReadStats().parses;
  const created = addChat('s-c', 'C', undefined, '/w', undefined, { id: 'c' });
  created.title = 'MutatedByCaller';
  const snap = peekChatsSnapshot();
  assert.equal(getChatsReadStats().parses, parsesBefore);
  assert.equal(snap.chats.find((c) => c.id === 'c')?.title, 'C');
});
