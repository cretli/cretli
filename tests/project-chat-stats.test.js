import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectChatStats } from '../app_front/features/sidebar/projectChatStats.js';

test('project activity follows live changes, separates clones and ignores read times', () => {
  const workspaceFile = '/example/demo.code-workspace';
  const workspaces = [
    { workspaceFile, sidebarKey: 'main' },
    { workspaceFile, sidebarKey: 'copy', isClone: true },
    { workspaceFile: '/example/empty.code-workspace', sidebarKey: 'empty' },
  ];
  const stats = projectChatStats(workspaces, key => '/example/' + key, [
    { workspaceFile, createdAt: '2026-01-01', lastPromptAt: '2026-01-04', lastSeenAt: '2026-02-01' },
    { workspaceFile, updatedAt: '2026-01-02' },
    { workspaceFile, workspaceFolder: '/example/copy', lastFinishedAt: '2026-01-05' },
    { workspaceFile, archived: true, updatedAt: '2026-02-01' },
    { workspaceFile, archivedAt: '2026-02-02', updatedAt: '2026-02-02' },
    { workspaceFolder: '/example/other/', updatedAt: '2026-01-03' },
  ]);
  assert.equal(stats.total, 4);
  assert.deepEqual(stats.byProject.get('main'), { chatCount: 2, lastActivity: Date.parse('2026-01-04') });
  assert.deepEqual(stats.byProject.get('copy'), { chatCount: 1, lastActivity: Date.parse('2026-01-05') });
  assert.deepEqual(stats.byProject.get('empty'), { chatCount: 0, lastActivity: 0 });
  assert.equal(stats.byFolder.get('/example/other'), Date.parse('2026-01-03'));
});
