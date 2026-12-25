import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startDecisionTiming, recentDecisionTimings, takeSlowestDecisionTimings } from '../lib/server-health/decision-timings.js';

test('decision phases add across workspaces, keep only fixed labels and count finish once', () => {
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  let t = 0;
  const phase = startDecisionTiming({ query: { scope: 'all', view: 'private-value' } }, res, () => t);
  t = 2;
  phase('access');
  t = 7;
  phase('sync', { queue: 1, run: 4, extra: 111 });
  t = 11;
  phase('private-value');
  phase('sync', { queue: 2, run: 2, gates: 1 });
  t = 13;
  res.emit('finish');
  res.emit('close');
  const [row] = recentDecisionTimings();
  assert.equal(row.projects, 2);
  assert.deepEqual(row.syncMs, { queue: 3, run: 6, gates: 1 });
  assert.equal(row.view, 'list');
  assert.equal(row.totalMs, 13);
  assert.deepEqual(row.ms, { middleware: 0, access: 2, sync: 9, response: 2 });
  assert.equal(row.closed, false);
  assert.deepEqual(takeSlowestDecisionTimings(), [row]);
  assert.deepEqual(takeSlowestDecisionTimings(), []);
});

test('disconnect during sync does not count the unfinished interval as response time', () => {
  const res = new EventEmitter();
  let t = 0;
  const phase = startDecisionTiming({ query: {} }, res, () => t);
  t = 1;
  phase('access');
  t = 101;
  res.emit('close');
  t = 120;
  phase('sync');
  res.emit('finish');
  const [row] = takeSlowestDecisionTimings();
  assert.deepEqual(row.ms, { middleware: 0, access: 1, unfinished: 100 });
  assert.equal(row.totalMs, 101);
  assert.equal(row.projects, 0);
});

test('recent reads are bounded and slower reads survive until the diagnostic sample', () => {
  for (let i = 70; i > 0; i--) {
    const res = new EventEmitter();
    let t = 0;
    startDecisionTiming({ query: { view: 'pending' } }, res, () => t);
    t = i;
    res.emit('close');
  }
  assert.equal(recentDecisionTimings().length, 64);
  const [row] = takeSlowestDecisionTimings();
  assert.equal(row.totalMs, 70);
  assert.equal(row.closed, true);
});
