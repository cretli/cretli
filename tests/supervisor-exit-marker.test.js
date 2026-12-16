import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSupervisor, writeExitMarker, readExitMarker } from '../lib/cretli-supervisor.js';

function harness() {
  let now = 1_000_000;
  const children = [];
  const states = [];
  const supervisor = createSupervisor({
    spawn: () => {
      const child = Object.assign(new EventEmitter(), { pid: 100 + children.length, signals: [], kill(signal) { this.signals.push(signal); } });
      children.push(child);
      return child;
    },
    fetch: async () => ({ ok: true }),
    clock: { now: () => now, setTimeout: () => 1, clearTimeout: () => {} },
    writeState: (state) => states.push(state),
    finish: () => {},
  });
  supervisor.start();
  return { supervisor, children, states, advance: (ms) => { now += ms; }, now: () => now };
}

test('a child lingering after its exit marker is killed and keeps its exit code', () => {
  const h = harness();
  const marker = { pid: 100, at: h.now(), code: 1 };
  assert.equal(h.supervisor.reapExited(marker), false, 'grace period');
  h.advance(5000);
  assert.equal(h.supervisor.reapExited(marker), true);
  assert.equal(h.supervisor.reapExited(marker), false, 'killed once');
  assert.deepEqual(h.children[0].signals, ['SIGKILL']);
  h.children[0].emit('close', null, 'SIGKILL');
  assert.equal(h.supervisor.snapshot().lastCrash.reason, 'child_exit:1');
});

test('markers of another or earlier process are ignored', () => {
  const h = harness();
  h.advance(60_000);
  assert.equal(h.supervisor.reapExited({ pid: 999, at: h.now() - 10_000, code: 0 }), false);
  assert.equal(h.supervisor.reapExited({ pid: 100, at: 5, code: 0 }), false);
  assert.equal(h.supervisor.reapExited(null), false);
  assert.deepEqual(h.children[0].signals, []);
});

test('exit marker round trip', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-marker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'server-exit.json');
  assert.equal(readExitMarker(file), null);
  writeExitMarker(file, { pid: 1, at: 2, code: 0 });
  assert.deepEqual(readExitMarker(file), { pid: 1, at: 2, code: 0 });
});
