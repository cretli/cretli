/**
 * Regression: with a decision log full of important entries, a repeated
 * identical idle tick must not rewrite workspace-watchers.json nor append a
 * pinned-chat notice. The trim used to evict the freshly appended idle entry,
 * so every heartbeat looked like a new decision.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import {
  WORKSPACE_WATCHER_MAX_DECISIONS,
  getWorkspaceWatcher,
  upsertWorkspaceWatcher,
} from '../lib/persist/workspace-watchers-persist.js';
import { flushCoalescedWrites, getWriteStats } from '../lib/persist/atomic-write.js';
import { tickWorkspaceWatcher } from '../lib/workspace-watcher.js';
import { flushWorkspaceWatcherNotices } from '../lib/workspace-watcher-pinned-chat.js';

// Exercise legacy behavior independently of the host's profile registry.
process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '0';

const TTL = 120_000;
const dataDir = ISOLATED_DATA_DIR;
const cwd = ISOLATED_DATA_DIR;
const writes = () => getWriteStats().rows.find((r) => r.key === 'workspace-watchers.json')?.writes ?? 0;

try {
  const t0 = Date.now();
  const decisions = Array.from({ length: WORKSPACE_WATCHER_MAX_DECISIONS }, (_, i) => ({
    at: new Date(t0 - 3_600_000 + i * 1000).toISOString(),
    kind: i % 2 ? 'start_cycle' : 'cycle_completed',
    reason: `r${i}`,
    readyTodoCount: 0,
    activeAgentCount: 0,
    shouldNotify: false,
    nextTodoId: '',
  }));
  upsertWorkspaceWatcher(cwd, { mode: 'observe', decisions }, { dataDir });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).decisions.length, WORKSPACE_WATCHER_MAX_DECISIONS);

  const notices = [];
  const noticeDeps = {
    appendChatNotice: async (chatId, text) => { notices.push(text); return { ok: true, appended: [] }; },
  };
  const tick = async (offsetMs) => await tickWorkspaceWatcher({
    workspaceFolder: cwd, dataDir, now: t0 + offsetMs, token: 'owner', ttlMs: TTL,
    notify: () => false, notifyDeps: {}, noticeDeps,
  });

  const first = await tick(0);
  assert.equal(first.recorded, true, 'the first idle decision is recorded');
  await flushWorkspaceWatcherNotices();
  flushCoalescedWrites();
  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(row.decisions.at(-1).kind, 'idle_no_work', 'the idle entry survives a full log');
  const noticesAfterFirst = notices.length;
  const writesAfterFirst = writes();

  for (let i = 1; i <= 8; i += 1) {
    const r = await tick(i * 5_000);
    assert.equal(r.recorded, false, `tick ${i} is deduped`);
    assert.equal(r.wrote, false, `tick ${i} writes nothing`);
  }
  await flushWorkspaceWatcherNotices();
  flushCoalescedWrites();
  assert.equal(writes(), writesAfterFirst, 'no row rewrite for repeated identical idle ticks');
  assert.equal(notices.length, noticesAfterFirst, 'no pinned-chat notice for repeated identical idle ticks');
  console.log('OK: workspace-watcher-idle-full-log');
} finally {
  removeIsolatedDataDir();
}
