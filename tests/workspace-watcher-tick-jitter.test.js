/**
 * Start jitter: after a (re)start the heartbeat lets each Watcher take its
 * first tick only at its own stable offset, so N Watchers never snapshot on the
 * same pass. Deterministic clock throughout (explicit `now` / `startedAt`).
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import {
  isWorkspaceWatcherTickDue,
  workspaceWatcherTickOffsetMs,
} from '../lib/workspace-watcher-scheduler.js';
import { runWorkspaceWatcherHeartbeat } from '../lib/workspace-watcher.js';

const dataDir = ISOLATED_DATA_DIR;
const SPREAD_MS = 20_000;
const PASS_MS = 1_000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
// Fixed paths for the pure checks (the offsets depend only on the string);
// the heartbeat test needs real folders under the isolated data dir.
const fixedFolders = Array.from({ length: 12 }, (_, i) => `/srv/workspaces/project-${i}`);
const folders = Array.from({ length: 12 }, (_, i) => path.join(dataDir, `jitter-ws-${i}`));

const observeDeps = () => ({
  loadTodosData: async () => ({ items: [] }),
  listWorkspaceChats: async () => [],
  listDelegationsForWorkspace: () => [],
  listHarnessUsageLimits: () => [],
  planReviewResolver: () => null,
});

test('offsets are stable, inside the window and not shared by all watchers', () => {
  const offsets = fixedFolders.map((folder) => workspaceWatcherTickOffsetMs(folder, SPREAD_MS));
  assert.deepEqual(offsets, fixedFolders.map((folder) => workspaceWatcherTickOffsetMs(folder, SPREAD_MS)), 'deterministic');
  for (const offset of offsets) assert.ok(offset >= 0 && offset < SPREAD_MS, `offset ${offset} in window`);
  assert.ok(new Set(offsets).size >= fixedFolders.length - 1, `offsets spread: ${offsets.join(',')}`);
  assert.equal(workspaceWatcherTickOffsetMs(fixedFolders[0], 0), 0, 'no window, no offset');
});

test('first ticks of N watchers land on different passes; afterwards every pass ticks', () => {
  /** @type {Map<string, number>} */
  const firstTickAt = new Map();
  for (let now = T0; now <= T0 + SPREAD_MS; now += PASS_MS) {
    for (const folder of fixedFolders) {
      const due = isWorkspaceWatcherTickDue({ workspaceFolder: folder, now, startedAt: T0, spreadMs: SPREAD_MS });
      if (due && !firstTickAt.has(folder)) firstTickAt.set(folder, now);
      // Once due, a watcher stays due: the steady cadence is unchanged.
      if (firstTickAt.has(folder)) assert.equal(due, true);
    }
  }
  assert.equal(firstTickAt.size, fixedFolders.length, 'every watcher ticks within one window');
  const moments = [...firstTickAt.values()];
  const busiest = Math.max(...[...new Set(moments)].map((m) => moments.filter((x) => x === m).length));
  assert.ok(new Set(moments).size >= fixedFolders.length / 2, `first ticks spread over passes: ${moments.map((m) => m - T0).join(',')}`);
  assert.ok(busiest <= 3, `no common start (at most 3 per pass, got ${busiest})`);
  assert.ok(moments.filter((m) => m === T0).length < fixedFolders.length, 'not all on the boot pass');
});

test('heartbeat with tickSpread defers rows until their offset, then ticks them', async () => {
  for (const folder of folders) {
    fs.mkdirSync(folder, { recursive: true });
    upsertWorkspaceWatcher(folder, { mode: 'observe' }, { dataDir });
  }
  const tickSpread = { startedAt: T0, spreadMs: SPREAD_MS };
  const ticked = [];
  for (let now = T0; now <= T0 + SPREAD_MS; now += 5 * PASS_MS) {
    const result = await runWorkspaceWatcherHeartbeat({
      dataDir, now, token: 'jitter', deps: observeDeps(), notify: () => false, tickSpread,
    });
    assert.equal(result.observed + result.deferred, folders.length);
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    ticked.push(result.observed);
  }
  assert.ok(ticked[0] < folders.length, `boot pass does not tick every watcher: ${ticked.join(',')}`);
  assert.equal(ticked.at(-1), folders.length, 'after the window every watcher ticks on every pass');
  for (let i = 1; i < ticked.length; i += 1) assert.ok(ticked[i] >= ticked[i - 1], 'monotonic');

  // Without the option the heartbeat keeps its legacy behaviour: all rows tick.
  const legacy = await runWorkspaceWatcherHeartbeat({
    dataDir, now: T0, token: 'jitter', deps: observeDeps(), notify: () => false,
  });
  assert.equal(legacy.observed, folders.length);
  assert.equal(legacy.deferred, 0);
});
