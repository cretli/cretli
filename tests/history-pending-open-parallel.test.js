import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHistoryPendingBuffer } from '../lib/persist/history-pending-buffer.js';

const hashName = (value) => createHash('sha256').update(value, 'utf8').digest('hex');

test('open reads many producer counters in parallel with the same result as one by one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-open-'));
  try {
    const producersDir = path.join(dir, 'producers');
    fs.mkdirSync(producersDir, { recursive: true });
    const count = 300;
    for (let i = 0; i < count; i += 1) {
      const producerId = `server:run:r${i}:attempt:a${i}`;
      fs.writeFileSync(path.join(producersDir, `${hashName(producerId)}.json`), `${JSON.stringify({ v: 1, producerId, nextClientSeq: 1024 * (i + 1) })}\n`);
    }
    const damagedId = 'server:run:bad:attempt:x';
    fs.writeFileSync(path.join(producersDir, `${hashName(damagedId)}.json`), '{not json');
    fs.writeFileSync(path.join(producersDir, 'torn.json.tmp'), 'partial');

    const buffer = createHistoryPendingBuffer({ dir, durable: false });
    const stats = await buffer.open();
    assert.equal(stats.producers, count, 'every valid counter is loaded');
    assert.equal(stats.deniedProducers, 1, 'the damaged counter denies its producer');
    assert.equal(fs.existsSync(path.join(producersDir, 'torn.json.tmp')), false, 'a torn temp file is removed');
    assert.ok(fs.readdirSync(path.join(dir, 'quarantine')).some((name) => name.endsWith('.counter-corrupt')));
    // A loaded counter continues above its durable block; a denied producer is refused.
    assert.equal(await buffer.reserveClientSeq('server:run:r7:attempt:a7'), 1024 * 8);
    await assert.rejects(buffer.reserveClientSeq(damagedId), (error) => /counter/.test(String(error?.code || error?.message)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dead server-producer counters of earlier processes are pruned; live, queue and pending ones stay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-prune-'));
  try {
    const producersDir = path.join(dir, 'producers');
    fs.mkdirSync(producersDir, { recursive: true });
    const write = (producerId, ageMs) => {
      const file = path.join(producersDir, `${hashName(producerId)}.json`);
      fs.writeFileSync(file, `${JSON.stringify({ v: 1, producerId, nextClientSeq: 1024 })}\n`);
      const at = new Date(Date.now() - ageMs);
      fs.utimesSync(file, at, at);
      return file;
    };
    const dead = write('server:run:old:attempt:a1', 3_600_000);
    const recent = write('server:run:live:attempt:a2', 0);
    const queue = write('queue-producer-1', 3_600_000);
    const deadWithEntry = write('server:run:pending:attempt:a3', 3_600_000);
    // A pending entry of a dead producer keeps its counter (it replays under that producer).
    fs.mkdirSync(path.join(dir, 'entries'), { recursive: true });
    const seed = createHistoryPendingBuffer({ dir, durable: false, pruneDelayMs: null, deadCounterBeforeMs: 0 });
    await seed.open();
    await seed.record({
      commandId: 'hist.append.11111111-1111-4111-8111-111111111111', producerId: 'server:run:pending:attempt:a3',
      operation: 'append', chatId: 'c1', payload: { events: [{ clientSeq: 5 }] },
    });
    assert.equal(seed.list().length, 1);

    const buffer = createHistoryPendingBuffer({ dir, durable: false, pruneDelayMs: null, deadCounterBeforeMs: Date.now() - 60_000 });
    await buffer.open();
    const removed = await buffer.pruneDeadServerCounters();
    assert.equal(fs.existsSync(dead), false, 'a dead server counter is removed');
    assert.equal(fs.existsSync(recent), true, 'a counter written by this process stays');
    assert.equal(fs.existsSync(queue), true, 'a queue producer counter stays');
    assert.equal(fs.existsSync(deadWithEntry), true, 'a producer with a pending entry keeps its counter');
    assert.equal(removed, 1);
    assert.equal(buffer.stats().prunedCounters, removed);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
