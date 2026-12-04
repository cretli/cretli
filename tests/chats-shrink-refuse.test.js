import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { commitChatUpdateForTests, loadChats, saveChats, updateChat } from '../lib/persist/chats-legacy-store.js';
import { legacyChatsBackend, saveChatsAsync } from '../lib/persist/chats-persist.js';

// Regression for the 2026-11-26 wipe: a fresh process saved [] over a full chats.json and the live server adopted it.
const file = path.join(ISOLATED_DATA_DIR, 'chats.json');
const STORE_URL = pathToFileURL(path.resolve('lib/persist/chats-legacy-store.js')).href;
const rows = (n, prefix = 'c') => Array.from({ length: n }, (_, i) => ({
  id: `${prefix}${i}`, title: `Chat ${i}`, cursorSessionId: `s-${prefix}${i}`, createdAt: '2026-01-01T00:00:00.000Z',
}));
const onDisk = () => JSON.parse(fs.readFileSync(file, 'utf8')).chats.length;
const preShrinkCopies = () => fs.readdirSync(ISOLATED_DATA_DIR).filter((n) => /^chats\.json\.pre-shrink-\d+\.json$/.test(n));
const clearCopies = () => {
  for (const name of fs.readdirSync(ISOLATED_DATA_DIR)) {
    if (name.startsWith('chats.json.pre-shrink-')) fs.rmSync(path.join(ISOLATED_DATA_DIR, name));
  }
};

/** Runs `body` in a fresh process (empty cache) on the same data dir; returns its JSON result. */
function inFreshProcess(body) {
  const code = `const store = await import(${JSON.stringify(STORE_URL)});
let out;
try { ${body}; out = { ok: true }; } catch (err) { out = { ok: false, code: err.code, details: err.details }; }
process.stdout.write(JSON.stringify(out));`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, CRETLI_DATA_DIR: ISOLATED_DATA_DIR }, encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout);
}

test('a fresh process saving [] over 300 chats is refused and leaves one pre-shrink copy', () => {
  saveChats(rows(300));
  clearCopies();
  const out = inFreshProcess('store.saveChats([])');
  assert.deepEqual(out, { ok: false, code: 'chats_shrink_refused', details: { previous: 300, next: 0 } });
  assert.equal(onDisk(), 300);
  assert.equal(preShrinkCopies().length, 1);
});

test('a warm cache refuses the same shrink, also through the async facade', async () => {
  saveChats(rows(300));
  loadChats();
  assert.throws(() => saveChats([]), (err) => err.code === 'chats_shrink_refused' && err.details.previous === 300);
  await assert.rejects(saveChatsAsync([]), (err) => err.code === 'chats_shrink_refused');
  assert.equal(onDisk(), 300);
});

test('allowShrink lets a deliberate wipe through', async () => {
  saveChats(rows(300));
  await saveChatsAsync([], { allowShrink: true });
  assert.equal(onDisk(), 0);
  saveChats(rows(300));
  loadChats();
  saveChats([], { allowShrink: true });
  assert.equal(onDisk(), 0);
});

test('dropping 1 of 300 chats (and 1 of 3) works without a pre-shrink copy', () => {
  saveChats(rows(300));
  clearCopies();
  saveChats(loadChats().slice(1));
  assert.equal(onDisk(), 299);
  assert.deepEqual(inFreshProcess('store.saveChats(store.loadChats().slice(1))'), { ok: true });
  assert.equal(onDisk(), 298);
  assert.equal(preShrinkCopies().length, 0);
  saveChats(rows(3), { allowShrink: true });
  saveChats(loadChats().slice(1));
  assert.equal(onDisk(), 2);
});

test('a commitChatUpdate shrink is refused', () => {
  saveChats(rows(300), { allowShrink: true });
  const list = loadChats();
  assert.throws(() => commitChatUpdateForTests(list.slice(0, 10)), (err) => err.code === 'chats_shrink_refused');
  assert.equal(onDisk(), 300);
});

test('the live store does not adopt a file that shrank behind its back', () => {
  saveChats(rows(300), { allowShrink: true });
  assert.equal(loadChats().length, 300);
  assert.deepEqual(inFreshProcess('store.saveChats([], { allowShrink: true })'), { ok: true });
  assert.equal(onDisk(), 0);
  const errors = [];
  const origError = console.error;
  console.error = (...args) => { errors.push(args.join(' ')); };
  try {
    assert.equal(loadChats().length, 300);
    assert.equal(loadChats().length, 300);
  } finally {
    console.error = origError;
  }
  assert.equal(errors.filter((line) => line.includes('shrank from 300 to 0')).length, 1);
  // The next write persists the kept list, restoring the file.
  assert.ok(updateChat('c5', { title: 'Kept' }));
  assert.equal(onDisk(), 300);
});

test('rollbackImportedChats still removes a large imported batch', async () => {
  saveChats(rows(10, 'base'), { allowShrink: true });
  await legacyChatsBackend.importChatsBatch(rows(200, 'imp'));
  assert.equal(onDisk(), 210);
  await legacyChatsBackend.rollbackImportedChats(rows(200, 'imp').map((row) => row.id));
  assert.equal(onDisk(), 10);
});
