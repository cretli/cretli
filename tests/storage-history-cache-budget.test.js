import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { queries } from '../lib/storage/chat-history-store.js';

test('history cache evicts by combined page and sequence bytes before reaching the entry limit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ctx = { db, prepare: sql => db.prepare(sql) };
  db.exec(`
    CREATE TABLE chat_history_state(chat_id, dataset_generation, next_seq, updated_at);
    CREATE TABLE chat_history_meta(chat_id, cursor_session_id, updated_at_raw, deleted_at);
    CREATE TABLE chat_history_events(chat_id, dataset_generation, seq, payload_json, producer_id, client_seq, revision, created_at);
    INSERT INTO chat_history_state VALUES ('sample', 'g', 65, 0);
  `);
  const insert = db.prepare("INSERT INTO chat_history_events VALUES ('sample', 'g', ?, ?, 'p', 1, 1, 0)");
  for (let i = 1; i <= 64; i++) insert.run(i, JSON.stringify({ text: 'a'.repeat(192 * 1024) }));
  const page = i => queries['history.readPage'](ctx, { chatId: 'sample', anyEpoch: true, afterSeq: i, limit: 16 });
  const first = page(0);
  assert.equal(first.events.length, 16);
  assert.equal(page(0), first);
  for (let i = 1; i <= 4; i++) page(i);
  assert.equal(page(0), first);
  const seqs = Array.from({ length: 16 }, (_, i) => i + 1);
  const selected = queries['history.readSeqs'](ctx, { chatId: 'sample', anyEpoch: true, seqs });
  assert.equal(selected.events.length, 16);
  const refreshed = page(0);
  assert.notEqual(refreshed, first);
  assert.deepEqual(refreshed, first);
  assert.equal(page(0), refreshed);
});
