import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { getChatByCursorSessionId, getChatById, getChatsReadStats, loadChats, loadChatsSnapshot, saveChats, updateChat } from '../lib/persist/chats-legacy-store.js';

const originalRead = fs.readFileSync;
let chatFileReads = 0;
fs.readFileSync = function readFileSyncCounting(file, ...args) {
  if (String(file).endsWith('chats.json')) chatFileReads += 1;
  return originalRead.call(this, file, ...args);
};

const row = {
  id: '1',
  title: 'One',
  cursorSessionId: 's',
  createdAt: '2026-01-01T00:00:00.000Z',
};

try {
  saveChats([row]);
  chatFileReads = 0;
  const first = loadChats();
  const second = loadChats();
  assert.equal(chatFileReads, 1);
  assert.equal(first[0].title, 'One');
  assert.equal(second[0].title, 'One');
  first[0].title = 'mutated';
  assert.equal(loadChats()[0].title, 'One');
  first[0].extra = 'private';
  delete first[0].cursorSessionId;
  assert.equal(loadChats()[0].extra, undefined);
  assert.equal(loadChats()[0].cursorSessionId, 's');
  assert.equal(chatFileReads, 1);
  saveChats([{ ...row, title: 'Two' }]);
  chatFileReads = 0;
  assert.equal(loadChats()[0].title, 'Two');
  assert.equal(chatFileReads, 1);
  // Row lookup: shared cache, copy isolation, no re-read.
  chatFileReads = 0;
  const found = getChatByCursorSessionId('s');
  found.title = 'mutated';
  assert.equal(getChatByCursorSessionId('s').title, 'Two');
  assert.equal(getChatByCursorSessionId('missing'), null);
  assert.equal(chatFileReads, 0);
  // Id lookup: no list copy, no parse, private row copy.
  const before = getChatsReadStats();
  for (let i = 0; i < 100; i += 1) getChatById('1');
  const after = getChatsReadStats();
  assert.equal(after.parses, before.parses);
  assert.equal(after.listCopies, before.listCopies);
  assert.equal(after.hits - before.hits, 100);
  const byId = getChatById('1');
  byId.title = 'mutated';
  assert.equal(getChatById('1').title, 'Two');
  assert.equal(getChatById('nope'), null);
  // External change (size differs) invalidates the cache.
  const file = path.join(ISOLATED_DATA_DIR, 'chats.json');
  fs.writeFileSync(file, JSON.stringify({ chats: [{ ...row, title: 'External edit' }] }));
  chatFileReads = 0;
  assert.equal(loadChats()[0].title, 'External edit');
  assert.equal(chatFileReads, 1);
  // Check both sides of full blocks, the tail and revisions after consecutive edits.
  saveChats(Array.from({ length: 513 }, (_, i) => ({ ...row, id: String(i) })));
  const expected = loadChats().map((entry) => ({ ...entry }));
  for (const index of [0, 255, 256, 511, 512, 255]) {
    const changed = updateChat(String(index), { title: `Edit ${index} – ✓` });
    expected[index] = changed;
    const raw = originalRead(file, 'utf8');
    assert.equal(raw, JSON.stringify({ chats: expected }, null, 2));
  }
  const digest = createHash('sha1').update(originalRead(file)).digest('hex');
  assert.equal(loadChatsSnapshot().revision, digest);
  assert.equal(loadChatsSnapshot().revision, digest);
  console.log('chats-persist-cache.test.js ok');
} finally {
  fs.readFileSync = originalRead;
}
