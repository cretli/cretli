import assert from 'node:assert/strict';
import test from 'node:test';
import { createSupervisorProcessTree } from '../lib/supervisor-process-tree.js';

test('only descendants with their original start identity are signalled', () => {
  let rows = new Map([
    [100, { pid: 100, ppid: 1, startedAt: 'root-1' }],
    [101, { pid: 101, ppid: 100, startedAt: 'child-1' }],
    [102, { pid: 102, ppid: 101, startedAt: 'grandchild-1' }],
    [200, { pid: 200, ppid: 1, startedAt: 'other-1' }],
  ]);
  const signals = [];
  const tree = createSupervisorProcessTree({ platform: 'linux', list: () => rows, signal: (pid) => signals.push(pid) });
  tree.track({ pid: 100 });
  rows = new Map([
    [102, { pid: 102, ppid: 1, startedAt: 'grandchild-1' }],
    [101, { pid: 101, ppid: 1, startedAt: 'child-1' }],
    [200, { pid: 200, ppid: 1, startedAt: 'other-1' }],
  ]);
  tree.kill({ pid: 100 });
  assert.deepEqual(signals.sort(), [101, 102]);
  signals.length = 0;
  rows.set(102, { pid: 102, ppid: 1, startedAt: 'recycled' });
  tree.kill({ pid: 100 });
  assert.deepEqual(signals, [101]);
});
