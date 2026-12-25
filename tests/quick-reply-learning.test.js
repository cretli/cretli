import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { exchangeLearning } from '../lib/persist/quick-reply-learning.js';
import { learningSnapshot, combineLearning } from '../lib/quick-reply-learning.js';

test('device snapshots replace retries, isolate projects and preserve only learning fields', t => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'learning.json');
  const model = '["openai","demo"]';
  const stats = {
    text: 'private', profile: { short: 2, message: 'private' }, commandUses: { execute: 15 },
    ratings: { [model]: 3, private: 5 }, models: { [model]: { turns: 2, history: {
      20000: { topics: { coding: { picked: 1, prompt: 'private' } } },
    } } },
    confidence: { execute: { hits: Array(15).fill(1), times: Array(15).fill(1) } },
  };
  const send = (id, projects) => exchangeLearning({ device: id.repeat(32), projects }, path);
  const projects = [{ scope: 'a'.repeat(16), stats }, { scope: 'b'.repeat(16), stats: { commandUses: { execute: 100 } } }];
  assert.deepEqual(send('a', projects).peers, []);
  send('a', projects);
  const peers = send('b', [{ scope: 'a'.repeat(16), stats }]).peers;
  assert.equal(peers.length, 2);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /private/);
  const merged = combineLearning([learningSnapshot(stats), peers[0].stats]);
  assert.equal(merged.commandUses.execute, 30);
  assert.equal(merged.confidence.execute.active, true);
  assert.equal(merged.models[model].history[20000].topics.coding.picked, 2);
  assert.equal(merged.ratings[model], 5);
  assert.equal(send('a', projects).peers[0].stats.commandUses.execute, 15);
  assert.equal(send('b', [{ scope: '/private', stats }]), null);
  send('a', []);
  assert.deepEqual(send('b', []).peers, []);
});

test('the most recent thirty results win regardless of device order', () => {
  const sample = (hit, start) => learningSnapshot({ confidence: { test: {
    hits: Array(30).fill(hit), times: Array.from({ length: 30 }, (_, i) => start + i),
  } } });
  const a = sample(1, 0);
  const b = sample(0, 40);
  assert.deepEqual(combineLearning([a, b]), combineLearning([b, a]));
  assert.equal(combineLearning([b, a]).confidence.test.active, false);
});
