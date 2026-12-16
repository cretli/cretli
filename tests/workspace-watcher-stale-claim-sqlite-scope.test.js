/**
 * Regression suite for F3: `releaseStaleWorkspaceTodoClaims` on SQLite using the
 * default delegation reader (no custom `loadDelegations` injection).
 *
 * Covers:
 *  - an active task whose controller runs a delegation in another workspace;
 *  - an unclaimed `doing` leaf tied only by `leafId` to an active delegation in another workspace;
 *  - a non-`doing` claimed row whose controller runs a delegation in another workspace;
 *  - symlink workspace aliases in both directions (real -> symlink and symlink -> real);
 *  - releasing a genuinely abandoned task while foreign active delegations exist,
 *    and proving unrelated SQLite rows are never scanned (corrupt-blob sentinel).
 */
import { ISOLATED_DATA_DIR, removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addTodo, getTodoById, updateTodo } from '../lib/persist/todos-legacy-adapter.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { createDelegationRecord, updateDelegationRecord } from '../lib/persist/delegations-persist.js';
import { closeDelegationSqlite, openDelegationSqlite } from '../lib/persist/delegation-sqlite.js';
import { setDelegationStoreBackend } from '../lib/persist/delegation-store-backend.js';
import { resetDelegationWorkspaceKeyCache } from '../lib/delegation-workspace-key.js';
import { claimWorkspaceTodo, releaseStaleWorkspaceTodoClaims } from '../lib/workspace-watcher.js';

const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const MIN = 60 * 1000;
const idleProbe = () => ({ known: true, busy: false, reason: 'idle' });
const unknownProbe = () => ({ known: false, busy: false, reason: 'state_missing' });
const archivedChat = () => ({ archived: true });

const tempDirs = [];

function makeDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

test.after(() => {
  setDelegationStoreBackend('json');
  closeDelegationSqlite();
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  removeIsolatedDataDir();
});

test('SQLite default reader keeps active task when controller delegation lives in another project', async () => {
  setDelegationStoreBackend('sqlite');
  const dataDir = ISOLATED_DATA_DIR;
  const wsA = makeDir('cretli-f3-wsa-');
  const wsB = makeDir('cretli-f3-wsb-');

  upsertWorkspaceWatcher(wsA, { mode: 'autopilot', enabled: true }, { dataDir });

  // 1) Claimed `doing` leaf whose controller holds an active delegation in another workspace (wsB),
  //    without `leafId` on the delegation.
  const claimedTodo = addTodo(dataDir, wsA, { title: 'Cross-project controller claimed', status: 'ready' }).item;
  const claimRes = await claimWorkspaceTodo({
    dataDir,
    workspaceFolder: wsA,
    todoId: claimedTodo.id,
    claimedByChatId: 'ctrl-other-project',
    expectedUpdatedAt: claimedTodo.updatedAt,
    now: NOW,
  });
  assert.equal(claimRes.claimed, true);

  const crossControllerDeleg = createDelegationRecord({
    parentChatId: 'ctrl-other-project',
    controllerChatId: 'ctrl-other-project',
    childChatId: 'child-other-project-1',
    workspaceFolder: wsB,
    status: 'running',
  });

  // 2) Unclaimed `doing` leaf aged past orphan threshold, linked ONLY by `leafId` to an active
  //    delegation in another workspace (wsB).
  const leafOnlyTodo = addTodo(dataDir, wsA, { title: 'Cross-project leafId only', status: 'ready' }).item;
  updateTodo(dataDir, wsA, leafOnlyTodo.id, { status: 'doing', strictStatus: true });
  const leafOnlyBefore = getTodoById(dataDir, wsA, leafOnlyTodo.id);
  const crossLeafDeleg = createDelegationRecord({
    parentChatId: 'ctrl-leaf-other-ws',
    controllerChatId: 'ctrl-leaf-other-ws',
    childChatId: 'child-other-project-2',
    workspaceFolder: wsB,
    leafId: leafOnlyTodo.id,
    status: 'running',
  });

  // 3) Unclaimed `doing` leaf with `orchestratorChatId` whose active delegation runs in wsB.
  const orchTodo = addTodo(dataDir, wsA, {
    title: 'Cross-project orchestrator',
    status: 'ready',
    orchestratorChatId: 'orch-other-project',
  }).item;
  updateTodo(dataDir, wsA, orchTodo.id, { status: 'doing', strictStatus: true });
  const crossOrchDeleg = createDelegationRecord({
    parentChatId: 'orch-other-project',
    controllerChatId: 'orch-other-project',
    childChatId: 'child-other-project-3',
    workspaceFolder: wsB,
    status: 'running',
  });

  // 4) Non-`doing` (`ready`) todo carrying a claim whose owner holds a running delegation in wsB.
  const readyClaimedTodo = addTodo(dataDir, wsA, { title: 'Ready with active cross-ws claim', status: 'ready' }).item;
  updateTodo(dataDir, wsA, readyClaimedTodo.id, {
    claimedByChatId: 'ready-ctrl-other-ws',
    claimedAt: new Date(NOW).toISOString(),
  });
  createDelegationRecord({
    parentChatId: 'ready-ctrl-other-ws',
    controllerChatId: 'ready-ctrl-other-ws',
    childChatId: 'child-other-project-4',
    workspaceFolder: wsB,
    status: 'running',
  });

  // 5) Ancestor `orchestratorChatId` whose active delegation lives in wsB.
  const ancestorParent = addTodo(dataDir, wsA, {
    title: 'Ancestor parent',
    status: 'ready',
    orchestratorChatId: 'ancestor-ctrl-other-ws',
  }).item;
  const ancestorChild = addTodo(dataDir, wsA, {
    title: 'Ancestor child doing',
    parentId: ancestorParent.id,
    status: 'ready',
  }).item;
  updateTodo(dataDir, wsA, ancestorChild.id, { status: 'doing', strictStatus: true });
  const crossAncestorDeleg = createDelegationRecord({
    parentChatId: 'ancestor-ctrl-other-ws',
    controllerChatId: 'ancestor-ctrl-other-ws',
    childChatId: 'child-other-project-5',
    workspaceFolder: wsB,
    status: 'running',
  });

  // 6) Two-hop controller discovery: unclaimed `doing` leaf has a completed `leafId` delegation
  //    in wsB whose controller currently runs another delegation (without `leafId`) in wsB.
  const twoHopTodo = addTodo(dataDir, wsA, { title: 'Cross-project 2-hop controller', status: 'ready' }).item;
  updateTodo(dataDir, wsA, twoHopTodo.id, { status: 'doing', strictStatus: true });
  createDelegationRecord({
    parentChatId: 'ctrl-two-hop',
    controllerChatId: 'ctrl-two-hop',
    childChatId: 'child-two-hop-1',
    workspaceFolder: wsB,
    leafId: twoHopTodo.id,
    status: 'completed',
  });
  const twoHopActiveDeleg = createDelegationRecord({
    parentChatId: 'ctrl-two-hop',
    controllerChatId: 'ctrl-two-hop',
    childChatId: 'child-two-hop-2',
    workspaceFolder: wsB,
    status: 'running',
  });

  // Run sweep past the 30-minute orphan threshold with idle/archived probe (would release if delegation missed).
  const sweepNow = Math.max(NOW, Date.parse(leafOnlyBefore.updatedAt)) + 35 * MIN;
  const result = await releaseStaleWorkspaceTodoClaims({
    dataDir,
    workspaceFolder: wsA,
    now: sweepNow,
    probeChatRunLiveness: idleProbe,
    getChat: archivedChat,
  });

  assert.deepEqual(result.errors, []);
  assert.ok(!result.released.includes(claimedTodo.id), 'claimed active task must not be released');
  assert.ok(!result.released.includes(leafOnlyTodo.id), 'leafId-linked active task must not be released');
  assert.ok(!result.released.includes(orchTodo.id), 'orchestrator active task must not be released');
  assert.ok(!result.released.includes(readyClaimedTodo.id), 'non-doing claimed row with active controller must keep claim');
  assert.ok(!result.released.includes(ancestorChild.id), 'ancestor-orchestrator active task must not be released');
  assert.ok(!result.released.includes(twoHopTodo.id), 'two-hop discovered controller active task must not be released');

  const claimedAfter = getTodoById(dataDir, wsA, claimedTodo.id);
  assert.equal(claimedAfter.status, 'doing');
  assert.equal(claimedAfter.claimedByChatId, 'ctrl-other-project');

  const leafOnlyAfter = getTodoById(dataDir, wsA, leafOnlyTodo.id);
  assert.equal(leafOnlyAfter.status, 'doing');

  const orchAfter = getTodoById(dataDir, wsA, orchTodo.id);
  assert.equal(orchAfter.status, 'doing');
  assert.equal(orchAfter.orchestratorChatId, 'orch-other-project');

  const readyClaimedAfter = getTodoById(dataDir, wsA, readyClaimedTodo.id);
  assert.equal(readyClaimedAfter.claimedByChatId, 'ready-ctrl-other-ws');

  const ancestorChildAfter = getTodoById(dataDir, wsA, ancestorChild.id);
  assert.equal(ancestorChildAfter.status, 'doing');

  const twoHopAfter = getTodoById(dataDir, wsA, twoHopTodo.id);
  assert.equal(twoHopAfter.status, 'doing');

  const stateById = new Map(result.states.map((s) => [s.todoId, s]));
  assert.equal(stateById.get(claimedTodo.id)?.state, 'active');
  assert.equal(stateById.get(claimedTodo.id)?.delegationId, crossControllerDeleg.id);
  assert.equal(stateById.get(leafOnlyTodo.id)?.state, 'active');
  assert.equal(stateById.get(leafOnlyTodo.id)?.delegationId, crossLeafDeleg.id);
  assert.equal(stateById.get(orchTodo.id)?.state, 'active');
  assert.equal(stateById.get(orchTodo.id)?.delegationId, crossOrchDeleg.id);
  assert.equal(stateById.get(ancestorChild.id)?.state, 'active');
  assert.equal(stateById.get(ancestorChild.id)?.delegationId, crossAncestorDeleg.id);
  assert.equal(stateById.get(twoHopTodo.id)?.state, 'active');
  assert.equal(stateById.get(twoHopTodo.id)?.delegationId, twoHopActiveDeleg.id);

  // Once the 2-hop active delegation finishes, the leaf becomes recoverable and is released.
  updateDelegationRecord(twoHopActiveDeleg.id, { status: 'completed' });
  const afterFinish = await releaseStaleWorkspaceTodoClaims({
    dataDir,
    workspaceFolder: wsA,
    now: sweepNow + MIN,
    probeChatRunLiveness: idleProbe,
    getChat: archivedChat,
  });
  assert.ok(afterFinish.released.includes(twoHopTodo.id), 'released once two-hop delegation completes');
  assert.equal(getTodoById(dataDir, wsA, twoHopTodo.id).status, 'ready');
  // The still-running cross-project claimed task remains doing with the same owner.
  assert.equal(getTodoById(dataDir, wsA, claimedTodo.id).status, 'doing');
  assert.equal(getTodoById(dataDir, wsA, claimedTodo.id).claimedByChatId, 'ctrl-other-project');
});

test('SQLite default reader handles symlink workspace alias in both directions', async () => {
  setDelegationStoreBackend('sqlite');
  resetDelegationWorkspaceKeyCache();
  const dataDir = ISOLATED_DATA_DIR;
  const parentDir = makeDir('cretli-f3-symlink-');
  const realWs = path.join(parentDir, 'real-project');
  const linkWs = path.join(parentDir, 'alias-project');
  fs.mkdirSync(realWs, { recursive: true });
  fs.symlinkSync(realWs, linkWs);

  upsertWorkspaceWatcher(realWs, { mode: 'autopilot', enabled: true }, { dataDir });

  // Direction 1: watcher runs with realWs, delegation stored with linkWs (controller-only, no leafId).
  const todoRealToLink = addTodo(dataDir, realWs, { title: 'Real ws -> symlink delegation', status: 'ready' }).item;
  const c1 = await claimWorkspaceTodo({
    dataDir,
    workspaceFolder: realWs,
    todoId: todoRealToLink.id,
    claimedByChatId: 'owner-real-to-link',
    expectedUpdatedAt: todoRealToLink.updatedAt,
    now: NOW,
  });
  assert.equal(c1.claimed, true);
  const d1 = createDelegationRecord({
    parentChatId: 'owner-real-to-link',
    controllerChatId: 'owner-real-to-link',
    childChatId: 'child-real-to-link',
    workspaceFolder: linkWs,
    status: 'running',
  });

  // Direction 1 (leafId-only, unclaimed): delegation stored with linkWs.
  const todoRealToLinkLeaf = addTodo(dataDir, realWs, { title: 'Real ws -> symlink leafId', status: 'ready' }).item;
  updateTodo(dataDir, realWs, todoRealToLinkLeaf.id, { status: 'doing', strictStatus: true });
  const d1Leaf = createDelegationRecord({
    parentChatId: 'leaf-owner-real-to-link',
    controllerChatId: 'leaf-owner-real-to-link',
    childChatId: 'leaf-child-real-to-link',
    workspaceFolder: linkWs,
    leafId: todoRealToLinkLeaf.id,
    status: 'running',
  });

  const res1 = await releaseStaleWorkspaceTodoClaims({
    dataDir,
    workspaceFolder: realWs,
    now: NOW + 35 * MIN,
    probeChatRunLiveness: idleProbe,
    getChat: archivedChat,
  });
  assert.deepEqual(res1.errors, []);
  assert.ok(!res1.released.includes(todoRealToLink.id));
  assert.ok(!res1.released.includes(todoRealToLinkLeaf.id));
  const after1 = getTodoById(dataDir, realWs, todoRealToLink.id);
  assert.equal(after1.status, 'doing');
  assert.equal(after1.claimedByChatId, 'owner-real-to-link');
  assert.equal(res1.states.find((s) => s.todoId === todoRealToLink.id)?.state, 'active');
  assert.equal(res1.states.find((s) => s.todoId === todoRealToLink.id)?.delegationId, d1.id);
  assert.equal(getTodoById(dataDir, realWs, todoRealToLinkLeaf.id).status, 'doing');
  assert.equal(res1.states.find((s) => s.todoId === todoRealToLinkLeaf.id)?.state, 'active');
  assert.equal(res1.states.find((s) => s.todoId === todoRealToLinkLeaf.id)?.delegationId, d1Leaf.id);

  // Direction 2: watcher runs with linkWs, delegation stored with realWs (controller-only, no leafId).
  const todoLinkToReal = addTodo(dataDir, linkWs, { title: 'Symlink ws -> real delegation', status: 'ready' }).item;
  const c2 = await claimWorkspaceTodo({
    dataDir,
    workspaceFolder: linkWs,
    todoId: todoLinkToReal.id,
    claimedByChatId: 'owner-link-to-real',
    expectedUpdatedAt: todoLinkToReal.updatedAt,
    now: NOW,
  });
  assert.equal(c2.claimed, true);
  const d2 = createDelegationRecord({
    parentChatId: 'owner-link-to-real',
    controllerChatId: 'owner-link-to-real',
    childChatId: 'child-link-to-real',
    workspaceFolder: realWs,
    status: 'running',
  });

  // Direction 2 (leafId-only, unclaimed): delegation stored with realWs.
  const todoLinkToRealLeaf = addTodo(dataDir, linkWs, { title: 'Symlink ws -> real leafId', status: 'ready' }).item;
  updateTodo(dataDir, linkWs, todoLinkToRealLeaf.id, { status: 'doing', strictStatus: true });
  const d2Leaf = createDelegationRecord({
    parentChatId: 'leaf-owner-link-to-real',
    controllerChatId: 'leaf-owner-link-to-real',
    childChatId: 'leaf-child-link-to-real',
    workspaceFolder: realWs,
    leafId: todoLinkToRealLeaf.id,
    status: 'running',
  });

  const res2 = await releaseStaleWorkspaceTodoClaims({
    dataDir,
    workspaceFolder: linkWs,
    now: NOW + 35 * MIN,
    probeChatRunLiveness: idleProbe,
    getChat: archivedChat,
  });
  assert.deepEqual(res2.errors, []);
  assert.ok(!res2.released.includes(todoLinkToReal.id));
  assert.ok(!res2.released.includes(todoLinkToRealLeaf.id));
  const after2 = getTodoById(dataDir, linkWs, todoLinkToReal.id);
  assert.equal(after2.status, 'doing');
  assert.equal(after2.claimedByChatId, 'owner-link-to-real');
  assert.equal(res2.states.find((s) => s.todoId === todoLinkToReal.id)?.state, 'active');
  assert.equal(res2.states.find((s) => s.todoId === todoLinkToReal.id)?.delegationId, d2.id);
  assert.equal(getTodoById(dataDir, linkWs, todoLinkToRealLeaf.id).status, 'doing');
  assert.equal(res2.states.find((s) => s.todoId === todoLinkToRealLeaf.id)?.state, 'active');
  assert.equal(res2.states.find((s) => s.todoId === todoLinkToRealLeaf.id)?.delegationId, d2Leaf.id);

  // Clean up running delegations so later tests stay isolated.
  updateDelegationRecord(d1.id, { status: 'completed' });
  updateDelegationRecord(d1Leaf.id, { status: 'completed' });
  updateDelegationRecord(d2.id, { status: 'completed' });
  updateDelegationRecord(d2Leaf.id, { status: 'completed' });
});

test('SQLite default reader releases genuinely abandoned task and isolates foreign delegations without global scan', async () => {
  setDelegationStoreBackend('sqlite');
  const dataDir = ISOLATED_DATA_DIR;
  const wsTarget = makeDir('cretli-f3-iso-target-');
  const wsForeign = makeDir('cretli-f3-iso-foreign-');
  const wsCorrupt = makeDir('cretli-f3-iso-corrupt-');

  upsertWorkspaceWatcher(wsTarget, { mode: 'autopilot', enabled: true }, { dataDir });

  // Abandoned claimed task: its prior delegation already completed and its chat is idle & archived.
  const abandonedClaimed = addTodo(dataDir, wsTarget, { title: 'Abandoned claimed', status: 'ready' }).item;
  const claimAb = await claimWorkspaceTodo({
    dataDir,
    workspaceFolder: wsTarget,
    todoId: abandonedClaimed.id,
    claimedByChatId: 'dead-owner-1',
    expectedUpdatedAt: abandonedClaimed.updatedAt,
    now: NOW,
  });
  assert.equal(claimAb.claimed, true);
  createDelegationRecord({
    parentChatId: 'dead-owner-1',
    controllerChatId: 'dead-owner-1',
    childChatId: 'dead-child-1',
    workspaceFolder: wsForeign,
    leafId: abandonedClaimed.id,
    status: 'completed',
  });

  // Abandoned ownerless `doing` leaf aged past orphanDoingMinMs.
  const abandonedOrphan = addTodo(dataDir, wsTarget, { title: 'Abandoned orphan', status: 'ready' }).item;
  updateTodo(dataDir, wsTarget, abandonedOrphan.id, { status: 'doing', strictStatus: true });
  const orphanBefore = getTodoById(dataDir, wsTarget, abandonedOrphan.id);

  // Active task in the same workspace whose controller runs in wsForeign — must stay doing.
  const activeCross = addTodo(dataDir, wsTarget, { title: 'Active cross-ws sibling', status: 'ready' }).item;
  const claimAct = await claimWorkspaceTodo({
    dataDir,
    workspaceFolder: wsTarget,
    todoId: activeCross.id,
    claimedByChatId: 'live-cross-owner',
    expectedUpdatedAt: activeCross.updatedAt,
    now: NOW,
  });
  assert.equal(claimAct.claimed, true);
  createDelegationRecord({
    parentChatId: 'live-cross-owner',
    controllerChatId: 'live-cross-owner',
    childChatId: 'live-cross-child',
    workspaceFolder: wsForeign,
    status: 'running',
  });

  // Foreign active delegations (both in another project AND in the same workspace) for unrelated
  // owners/leaves — must NOT protect the abandoned tasks.
  createDelegationRecord({
    parentChatId: 'foreign-controller-other-ws',
    controllerChatId: 'foreign-controller-other-ws',
    childChatId: 'foreign-child-other-ws',
    workspaceFolder: wsForeign,
    leafId: 'foreign-leaf-other-ws',
    status: 'running',
  });
  createDelegationRecord({
    parentChatId: 'foreign-controller-same-ws',
    controllerChatId: 'foreign-controller-same-ws',
    childChatId: 'foreign-child-same-ws',
    workspaceFolder: wsTarget,
    leafId: 'foreign-leaf-same-ws',
    status: 'running',
  });

  // Corrupt JSON blob on an unrelated delegation in wsCorrupt: proves no global table scan occurs.
  const corruptRow = createDelegationRecord({
    parentChatId: 'corrupt-unrelated-parent',
    controllerChatId: 'corrupt-unrelated-parent',
    childChatId: 'corrupt-unrelated-child',
    workspaceFolder: wsCorrupt,
    leafId: 'corrupt-unrelated-leaf',
    status: 'running',
  });
  const db = openDelegationSqlite({ dataDir });
  db.prepare('UPDATE delegations SET json = ? WHERE id = ?').run('not-valid-json', corruptRow.id);

  const sweepNow = Math.max(NOW, Date.parse(orphanBefore.updatedAt)) + 35 * MIN;
  const result = await releaseStaleWorkspaceTodoClaims({
    dataDir,
    workspaceFolder: wsTarget,
    now: sweepNow,
    probeChatRunLiveness: (input) => (input?.chatId ? idleProbe() : unknownProbe()),
    getChat: archivedChat,
  });

  assert.deepEqual(result.errors, []);
  assert.ok(result.released.includes(abandonedClaimed.id), 'abandoned claimed task must be released');
  assert.ok(result.released.includes(abandonedOrphan.id), 'abandoned orphan task must be released');
  assert.ok(!result.released.includes(activeCross.id), 'active cross-workspace task must stay doing');

  const abandonedAfter = getTodoById(dataDir, wsTarget, abandonedClaimed.id);
  assert.equal(abandonedAfter.status, 'ready');
  assert.equal(abandonedAfter.claimedByChatId, undefined);

  const orphanAfter = getTodoById(dataDir, wsTarget, abandonedOrphan.id);
  assert.equal(orphanAfter.status, 'ready');

  const activeAfter = getTodoById(dataDir, wsTarget, activeCross.id);
  assert.equal(activeAfter.status, 'doing');
  assert.equal(activeAfter.claimedByChatId, 'live-cross-owner');

  // Verify SQLite uses both indexes (no full table scan on delegations).
  const plan = db.prepare(`
    EXPLAIN QUERY PLAN
    SELECT id, revision FROM delegations
    WHERE leaf_id IN (SELECT value FROM json_each(?))
       OR controller_chat_id IN (SELECT value FROM json_each(?))
    ORDER BY created_at ASC, rowid ASC
  `).all(JSON.stringify([activeCross.id]), JSON.stringify(['live-cross-owner']));
  const details = plan.map((row) => String(row.detail || ''));
  assert.ok(details.some((d) => d.includes('idx_delegations_leaf')), `expected idx_delegations_leaf in plan: ${details.join(' | ')}`);
  assert.ok(details.some((d) => d.includes('idx_delegations_controller_status')), `expected idx_delegations_controller_status in plan: ${details.join(' | ')}`);
  assert.ok(!details.some((d) => /\bSCAN delegations\b/.test(d)), `unexpected full table scan: ${details.join(' | ')}`);
});
