/**
 * Snapshot store (stage 4b): retention of 60 records per host, files 0o600,
 * directories 0o700, no path traversal through the host id.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { layout } from './projects-ssh-helpers.js';
import { SNAPSHOT_RETENTION, createSnapshotStore } from '../lib/servers/snapshot-store.js';

const mode = (p) => fs.statSync(p).mode & 0o777;

test('snapshot store: keeps the newest 60 records per host', async (t) => {
  const dirs = layout();
  t.after(() => dirs.cleanup());
  const store = createSnapshotStore({ dataDir: dirs.dataDir });
  assert.equal(SNAPSHOT_RETENTION, 60);
  const start = Date.parse('2026-11-01T00:00:00Z');
  for (let i = 0; i < 65; i += 1) store.save('web', { at: new Date(start + i * 60_000).toISOString(), hostId: 'web', snapshot: { n: i } });
  store.save('other', { at: new Date(start).toISOString(), snapshot: { n: 0 } });
  const list = store.list('web');
  assert.equal(list.length, 60);
  assert.equal(list[0].at, new Date(start + 64 * 60_000).toISOString(), 'newest first');
  assert.equal(list.at(-1).at, new Date(start + 5 * 60_000).toISOString(), 'the 5 oldest were removed');
  assert.equal(fs.readdirSync(path.join(store.root, 'web')).length, 60, 'no temporary files left');
  assert.equal(store.latest('web').snapshot.n, 64);
  assert.equal(store.list('other').length, 1, 'other hosts untouched');
  assert.equal(store.latest('missing'), null);
  assert.deepEqual(store.list('missing'), []);
});

test('snapshot store: files 0o600 and directories 0o700, even with a permissive umask', async (t) => {
  const dirs = layout();
  t.after(() => dirs.cleanup());
  const previous = process.umask(0o000);
  try {
    const store = createSnapshotStore({ dataDir: dirs.dataDir });
    const first = store.save('web', { at: '2026-11-28T10:00:00.000Z', snapshot: {} });
    const second = store.save('web', { at: '2026-11-28T10:00:00.000Z', snapshot: {} });
    assert.notEqual(first.file, second.file, 'same millisecond does not overwrite');
    assert.equal(path.basename(first.file), '2026-11-28T10-00-00.000Z.json');
    assert.equal(mode(store.root), 0o700);
    assert.equal(mode(path.join(store.root, 'web')), 0o700);
    for (const name of fs.readdirSync(path.join(store.root, 'web'))) assert.equal(mode(path.join(store.root, 'web', name)), 0o600, name);
    // A directory created earlier with looser permissions is tightened.
    fs.chmodSync(path.join(store.root, 'web'), 0o755);
    store.save('web', { at: '2026-11-28T11:00:00.000Z', snapshot: {} });
    assert.equal(mode(path.join(store.root, 'web')), 0o700);
  } finally { process.umask(previous); }
});

test('snapshot store: host ids cannot escape the snapshot directory', async (t) => {
  const dirs = layout();
  t.after(() => dirs.cleanup());
  const store = createSnapshotStore({ dataDir: dirs.dataDir });
  for (const bad of ['../x', 'a/b', '', '.', 'x'.repeat(65)]) {
    assert.throws(() => store.save(bad, { at: '2026-11-28T10:00:00.000Z' }), /sshHostUnknown/, bad);
    assert.throws(() => store.list(bad), /sshHostUnknown/, bad);
  }
  assert.equal(fs.existsSync(path.join(dirs.dataDir, 'x')), false);
});
