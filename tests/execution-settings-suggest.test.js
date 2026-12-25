/**
 * Server-computed worktree suggestion for the Settings form.
 *
 * The suggestion must always point outside the repository, derive a safe
 * single-segment namespace and pick a prepare command from the lockfile that is
 * actually present. It is read-only: a non-Git folder yields no suggestion.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { suggestExecutionSettings, backfillWorktreeLayout, isWorktreeLayoutComplete } from '../lib/execution-settings-suggest.js';
import { createTempRepo, git, tempDir } from './helpers/temp-git-repo.js';

test('a non-Git folder yields no suggestion instead of throwing', (t) => {
  const dir = tempDir('cretli-suggest-nogit-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const suggestion = suggestExecutionSettings(dir);
  assert.equal(suggestion.available, false);
  assert.equal(suggestion.worktree.root, '');
  assert.equal(suggestion.worktree.namespace, '');
  assert.deepEqual(suggestion.worktree.prepareCommand, []);
});

test('a remembered repository root follows a removed and a nested repository', (t) => {
  const { dir } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'nested');
  fs.mkdirSync(nested);
  const root = fs.realpathSync(dir);
  assert.equal(suggestExecutionSettings(nested).repoRoot, root);
  assert.equal(suggestExecutionSettings(nested).repoRoot, root);
  git(nested, ['init', '-q']);
  assert.equal(suggestExecutionSettings(nested).repoRoot, path.join(root, 'nested'));
  fs.rmSync(path.join(nested, '.git'), { recursive: true });
  fs.rmSync(path.join(dir, '.git'), { recursive: true });
  assert.equal(suggestExecutionSettings(nested).available, false);
});

test('the suggestion derives an outside root, namespace and branch scheme', (t) => {
  const { dir } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');

  const suggestion = suggestExecutionSettings(dir);
  assert.equal(suggestion.available, true);
  assert.equal(suggestion.repoRoot, fs.realpathSync(dir));
  assert.equal(suggestion.executionMode, 'worktree');
  assert.equal(suggestion.worktree.dirtyPolicy, 'head');
  assert.equal(suggestion.worktree.root, path.join(path.dirname(suggestion.repoRoot), '.cretli-worktrees'));
  assert.equal(suggestion.worktree.namespace, path.basename(suggestion.repoRoot));
  assert.equal(suggestion.worktree.branchPrefix, `${path.basename(suggestion.repoRoot)}/todo/`);
  assert.equal(suggestion.worktree.directoryPrefix, 't-');
  assert.deepEqual(suggestion.worktree.prepareCommand, ['npm', 'ci']);
  // Settled S8: the suggested root must never sit inside the repository.
  assert.equal(suggestion.worktree.root.startsWith(`${suggestion.repoRoot}${path.sep}`), false);
});

test('the prepare command follows the lockfile that is present', (t) => {
  const pnpm = createTempRepo();
  const yarn = createTempRepo();
  const plain = createTempRepo();
  t.after(() => {
    for (const repo of [pnpm, yarn, plain]) fs.rmSync(repo.dir, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(pnpm.dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  assert.deepEqual(
    suggestExecutionSettings(pnpm.dir).worktree.prepareCommand,
    ['pnpm', 'install', '--frozen-lockfile'],
  );

  fs.writeFileSync(path.join(yarn.dir, 'yarn.lock'), '# yarn\n');
  assert.deepEqual(
    suggestExecutionSettings(yarn.dir).worktree.prepareCommand,
    ['yarn', 'install', '--frozen-lockfile'],
  );

  // No lockfile and no package.json: nothing to prepare.
  fs.writeFileSync(path.join(plain.dir, 'composer.json'), '{}\n');
  assert.deepEqual(suggestExecutionSettings(plain.dir).worktree.prepareCommand, []);
});

test('a Node project without a lockfile falls back to npm install', (t) => {
  const { dir } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "x" }\n');
  assert.deepEqual(suggestExecutionSettings(dir).worktree.prepareCommand, ['npm', 'install']);
});

test('a subfolder of a repository suggests the repository root layout', (t) => {
  const { dir } = createTempRepo();
  const sub = path.join(dir, 'packages', 'app');
  fs.mkdirSync(sub, { recursive: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const suggestion = suggestExecutionSettings(sub);
  assert.equal(suggestion.repoRoot, fs.realpathSync(dir));
  assert.equal(suggestion.worktree.root, path.join(path.dirname(fs.realpathSync(dir)), '.cretli-worktrees'));
});

test('a namespace that is not a safe path segment is sanitized', (t) => {
  const parent = tempDir('cretli-suggest-space-');
  const repoDir = path.join(parent, 'my project');
  fs.mkdirSync(repoDir, { recursive: true });
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  git(repoDir, ['init', '-q', '-b', 'main']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# x\n');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-qm', 'init']);

  const suggestion = suggestExecutionSettings(repoDir);
  assert.equal(suggestion.worktree.namespace, 'my-project');
  assert.equal(suggestion.worktree.branchPrefix, 'my-project/todo/');
});

test('isWorktreeLayoutComplete requires all four naming inputs', () => {
  assert.equal(isWorktreeLayoutComplete({ root: '/x', namespace: 'ws', branchPrefix: 'ws/todo/', directoryPrefix: 't-' }), true);
  assert.equal(isWorktreeLayoutComplete({ root: '/x', namespace: 'ws', branchPrefix: '', directoryPrefix: 't-' }), false);
  assert.equal(isWorktreeLayoutComplete({}), false);
  assert.equal(isWorktreeLayoutComplete(null), false);
});

test('backfillWorktreeLayout fills only the gaps and never invents prepareCommand', (t) => {
  const { dir } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package-lock.json'), '{}\n');

  const { policy, changed } = backfillWorktreeLayout(
    { executionMode: 'worktree', worktree: { root: '/custom/worktrees', namespace: 'mine', prepareCommand: ['npm', 'ci'] } },
    dir,
  );
  assert.equal(changed, true);
  assert.equal(policy.worktree.root, '/custom/worktrees', 'a stored value wins');
  assert.equal(policy.worktree.namespace, 'mine');
  assert.equal(policy.worktree.branchPrefix, 'mine/todo/', 'the prefix follows the effective namespace');
  assert.equal(policy.worktree.directoryPrefix, 't-');
  assert.deepEqual(policy.worktree.prepareCommand, ['npm', 'ci'], 'prepareCommand is never invented');
});

test('backfillWorktreeLayout leaves a complete layout and a non-Git workspace untouched', (t) => {
  const repo = createTempRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));
  const complete = {
    executionMode: 'worktree',
    worktree: { root: '/x', namespace: 'ws', branchPrefix: 'ws/todo/', directoryPrefix: 't-' },
  };
  const kept = backfillWorktreeLayout(complete, repo.dir);
  assert.equal(kept.changed, false);
  assert.equal(kept.policy, complete, 'a complete layout is returned unchanged');

  const plain = tempDir('cretli-suggest-backfill-nogit-');
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  const noRepo = backfillWorktreeLayout({ executionMode: 'worktree', worktree: {} }, plain);
  assert.equal(noRepo.changed, false);
  assert.equal(noRepo.policy.worktree.root, undefined, 'nothing is invented without a Git repo');
});
