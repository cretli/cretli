import test from 'node:test';
import assert from 'node:assert/strict';
import { sliceAllTodosPage } from '../lib/todo-all-page.js';

function sampleItems() {
  return [
    { id: 'r1', title: 'Oldest root', status: 'ready', createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T10:00:00Z', workspaceFolder: '/ws/a', integrationSummary: { state: 'unconfirmed' } },
    { id: 'r1c1', parentId: 'r1', title: 'Child of r1', status: 'done', createdAt: '2026-01-01T11:00:00Z', updatedAt: '2026-01-05T10:00:00Z', workspaceFolder: '/ws/a', integrationSummary: { state: 'integrated' } },
    { id: 'r2', title: 'Newest root', status: 'doing', createdAt: '2026-01-03T10:00:00Z', updatedAt: '2026-01-03T10:00:00Z', workspaceFolder: '/ws/b', integrationSummary: { state: 'unconfirmed' } },
    { id: 'r3', title: 'Middle root', status: 'idea', createdAt: '2026-01-02T10:00:00Z', updatedAt: '2026-01-02T10:00:00Z', workspaceFolder: '/ws/a', integrationSummary: { state: 'integrated' } },
    { id: 'd1', title: 'Deferred root', status: 'deferred', createdAt: '2026-01-04T10:00:00Z', updatedAt: '2026-01-04T10:00:00Z', workspaceFolder: '/ws/a', integrationSummary: { state: 'unconfirmed' } },
  ];
}

test('sliceAllTodosPage sorts roots by created desc and keeps subtrees intact across pages', () => {
  const items = sampleItems();
  const page0 = sliceAllTodosPage(items, { sort: 'created', limit: '2', offset: '0' });
  assert.equal(page0.totalRoots, 3);
  assert.equal(page0.returnedRoots, 2);
  assert.equal(page0.hasMore, true);
  assert.deepEqual(page0.items.map((i) => i.id), ['r2', 'r3']);
  assert.equal(page0.counts.deferred, 1);

  const page1 = sliceAllTodosPage(items, { sort: 'created', limit: '2', offset: '2' });
  assert.equal(page1.returnedRoots, 1);
  assert.equal(page1.hasMore, false);
  // r1 includes its child r1c1 even though limit=2 counted roots.
  assert.deepEqual(page1.items.map((i) => i.id), ['r1', 'r1c1']);
});

test('sliceAllTodosPage sorts by subtree activity when sort=activity', () => {
  const items = sampleItems();
  const page0 = sliceAllTodosPage(items, { sort: 'activity', limit: '1', offset: '0' });
  // r1 has child r1c1 updatedAt 2026-01-05, making r1 the most recently active root.
  assert.deepEqual(page0.items.map((i) => i.id), ['r1', 'r1c1']);
});

test('sliceAllTodosPage filters by status, integration, hiddenWorkspaces and tab', () => {
  const items = sampleItems();
  const byWs = sliceAllTodosPage(items, { sort: 'created', limit: '10', hiddenWorkspaces: '/ws/b' });
  assert.deepEqual(byWs.items.map((i) => i.id), ['r1', 'r1c1', 'r3']);

  const byIntegration = sliceAllTodosPage(items, { sort: 'created', limit: '10', integration: 'unconfirmed' });
  assert.deepEqual(byIntegration.items.map((i) => i.id), ['r1', 'r2']);

  const deferredTab = sliceAllTodosPage(items, { tab: 'deferred', limit: '10' });
  assert.deepEqual(deferredTab.items.map((i) => i.id), ['d1']);
});

test('sliceAllTodosPage search matches children and keeps ancestors while ignoring hiddenWorkspaces', () => {
  const items = sampleItems();
  const res = sliceAllTodosPage(items, { q: 'Child of r1', hiddenWorkspaces: '/ws/a', limit: '10' });
  assert.deepEqual(res.items.map((i) => i.id), ['r1', 'r1c1']);
});
