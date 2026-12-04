import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { writeWorktreeRegistry } from '../lib/persist/worktree-registry-persist.js';
import { resolveLeafWorktreeExecutionFolder, shouldRunReviewInLeafWorktree } from '../lib/delegation-service.js';
import { resolveDelegationReviewSubject } from '../lib/delegation-review-subject.js';

// A code review started from a chat in the main checkout must run (and be
// host-verified) in the leaf's own worktree, not in the logical workspace.
test('resolveLeafWorktreeExecutionFolder returns the live worktree of a leaf in the same workspace', () => {
  const workspace = path.join(ISOLATED_DATA_DIR, 'repo');
  const worktree = path.join(ISOLATED_DATA_DIR, 'wt', 't-leaf');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  const base = { version: 1, workspaceFolder: workspace, repoRoot: workspace, mode: 'worktree', branch: 'b', baseCommit: 'abc' };
  writeWorktreeRegistry({
    items: {
      leaf: { ...base, todoId: 'leaf', worktreePath: worktree },
      released: { ...base, todoId: 'released', worktreePath: worktree, releasedAt: '2026-01-01T00:00:00.000Z' },
      gone: { ...base, todoId: 'gone', worktreePath: path.join(ISOLATED_DATA_DIR, 'missing') },
      other: { ...base, todoId: 'other', workspaceFolder: path.join(ISOLATED_DATA_DIR, 'elsewhere'), worktreePath: worktree },
    },
  }, { dataDir: ISOLATED_DATA_DIR });

  assert.equal(resolveLeafWorktreeExecutionFolder('leaf', workspace), worktree);
  assert.equal(resolveLeafWorktreeExecutionFolder('released', workspace), '');
  assert.equal(resolveLeafWorktreeExecutionFolder('gone', workspace), '');
  assert.equal(resolveLeafWorktreeExecutionFolder('other', workspace), '');
  assert.equal(resolveLeafWorktreeExecutionFolder('unknown', workspace), '');
  assert.equal(resolveLeafWorktreeExecutionFolder('', workspace), '');
});

// Regression: the start path compared the resolved `{ subject, source }` record
// with the string 'code', so the redirect above never ran. Feed the real
// resolver output, not a hand-written string, so that shape mistake fails here.
test('shouldRunReviewInLeafWorktree takes the resolved review subject record', () => {
  const cwd = '/repo';
  const code = resolveDelegationReviewSubject({ requested: 'code', assignment: 'review' });
  const plan = resolveDelegationReviewSubject({ requested: 'plan', assignment: 'review' });
  const missing = resolveDelegationReviewSubject({ assignment: 'review' });
  const base = { leafId: 'leaf', assignment: 'review', executionFolder: cwd, cwd };

  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: code }), true);
  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: plan }), false);
  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: missing }), false);
  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: code, leafId: '' }), false);
  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: code, assignment: 'implement' }), false);
  // An explicit execution folder other than the workspace is the caller's choice and stays.
  assert.equal(shouldRunReviewInLeafWorktree({ ...base, reviewSubject: code, executionFolder: '/elsewhere' }), false);
});
