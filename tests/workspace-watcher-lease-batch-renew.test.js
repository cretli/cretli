/**
 * Batched lease renewal: one document write renews every live lease the token
 * owns once it is at or below TTL/2, and touches nothing else (fresh leases,
 * foreign leases, expired leases, rows outside the requested modes or folders).
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import {
  getWorkspaceWatcher,
  renewDueWorkspaceWatcherLeases,
  upsertWorkspaceWatcher,
} from '../lib/persist/workspace-watchers-persist.js';
import { flushCoalescedWrites, getWriteStats } from '../lib/persist/atomic-write.js';

const TTL = 90_000;
const dataDir = ISOLATED_DATA_DIR;
const writes = () => {
  flushCoalescedWrites();
  return getWriteStats().rows.find((r) => r.key === 'workspace-watchers.json')?.writes ?? 0;
};

try {
  const t0 = Date.parse('2026-12-17T12:00:00.000Z');
  const lease = (token, msLeft) => ({ ownerPid: 1, token, expiresAt: new Date(t0 + msLeft).toISOString() });
  const rows = {
    dueA: { mode: 'autopilot', lease: lease('owner', 30_000) },
    dueB: { mode: 'autopilot', lease: lease('owner', 45_000) },
    fresh: { mode: 'autopilot', lease: lease('owner', 80_000) },
    foreign: { mode: 'autopilot', lease: lease('other', 10_000) },
    expired: { mode: 'autopilot', lease: lease('owner', -1_000) },
    observe: { mode: 'observe', lease: lease('owner', 10_000) },
    off: { mode: 'off', lease: lease('owner', 10_000) },
  };
  const folder = (name) => `${dataDir}/ws-${name}`;
  for (const [name, patch] of Object.entries(rows)) upsertWorkspaceWatcher(folder(name), patch, { dataDir });
  const before = Object.fromEntries(Object.keys(rows).map((name) => [name, getWorkspaceWatcher(folder(name), { dataDir })]));

  const w0 = writes();
  const result = renewDueWorkspaceWatcherLeases({ dataDir, token: 'owner', ttlMs: TTL, now: t0, modes: ['autopilot'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.renewed.sort(), [folder('dueA'), folder('dueB')].sort());
  assert.equal(writes(), w0 + 1, 'all due leases are renewed in a single write');

  for (const name of ['dueA', 'dueB']) {
    const row = getWorkspaceWatcher(folder(name), { dataDir });
    assert.equal(row.lease.token, 'owner');
    assert.equal(row.lease.expiresAt, new Date(t0 + TTL).toISOString());
    assert.equal(row.lastTickAt, new Date(t0).toISOString());
  }
  for (const name of ['fresh', 'foreign', 'expired', 'observe', 'off']) {
    assert.deepEqual(getWorkspaceWatcher(folder(name), { dataDir }).lease, before[name].lease, `${name} lease untouched`);
  }

  // Nothing due any more: no write at all.
  const again = renewDueWorkspaceWatcherLeases({ dataDir, token: 'owner', ttlMs: TTL, now: t0 + 1_000, modes: ['autopilot'] });
  assert.deepEqual(again, { ok: true, renewed: [] });
  assert.equal(writes(), w0 + 1, 'a pass with nothing due does not rewrite the file');

  // Folder filter limits the renewal.
  const later = t0 + 60_000;
  const filtered = renewDueWorkspaceWatcherLeases({
    dataDir, token: 'owner', ttlMs: TTL, now: later, modes: ['autopilot'], workspaceFolders: [folder('fresh')],
  });
  assert.deepEqual(filtered.renewed, [folder('fresh')]);
  assert.equal(getWorkspaceWatcher(folder('dueA'), { dataDir }).lease.expiresAt, new Date(t0 + TTL).toISOString());

  // No token: refused without writing.
  assert.equal(renewDueWorkspaceWatcherLeases({ dataDir, token: '', now: later }).ok, false);
  console.log('OK: workspace-watcher-lease-batch-renew');
} finally {
  removeIsolatedDataDir();
}
