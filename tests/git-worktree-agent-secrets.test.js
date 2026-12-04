import './helpers/isolated-data-dir.js';
/**
 * Agent configuration and secrets (`.mcp.json` with the Cretli MCP token,
 * `.claude/settings.local.json`, `.env`, `.env.*`) never enter dirty snapshots,
 * leaf checkpoints or execution diffs, even without a project .gitignore.
 * `.env.example` is a template and stays captured.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  collectWorktreeExecutionDiff,
  collectWorktreeExecutionDiffAsync,
  createDirtyTreeSnapshot,
  createDirtyTreeSnapshotAsync,
  createWorktreeLeafCheckpoint,
  createWorktreeLeafCheckpointAsync,
  isAgentSecretPath,
} from '../lib/worktree/git-worktree.ts';
import { createTempRepo, git } from './helpers/temp-git-repo.js';

const SECRET_FILES = ['.mcp.json', '.claude/settings.local.json', '.env', '.env.local', 'app/.env.production'];

function writeFiles(dir, files, content) {
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  }
}

function repoWithSecrets(t) {
  const { dir, baseCommit } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, SECRET_FILES, 'TOKEN=secret\n');
  writeFiles(dir, ['.env.example', 'lib/leaf.js'], 'ok\n');
  return { dir, baseCommit };
}

const treeFiles = (dir, commit) => git(dir, ['ls-tree', '-r', '--name-only', commit]).split('\n').filter(Boolean).sort();
const EXPECTED_TREE = ['.env.example', 'README.md', 'lib/leaf.js'];

test('isAgentSecretPath matches the exclude list at any depth and keeps .env.example', () => {
  for (const file of SECRET_FILES) assert.equal(isAgentSecretPath(file), true, file);
  for (const file of ['.env.example', 'app/.env.example', 'lib/env.js', 'docs/mcp.json', '.claude/settings.json', 'environment.md']) {
    assert.equal(isAgentSecretPath(file), false, file);
  }
});

test('dirty snapshots (sync and async) skip agent secrets', async (t) => {
  const { dir } = repoWithSecrets(t);
  assert.deepEqual(treeFiles(dir, createDirtyTreeSnapshot(dir, 'leaf-sync').commit), EXPECTED_TREE);
  assert.deepEqual(treeFiles(dir, (await createDirtyTreeSnapshotAsync(dir, 'leaf-async')).commit), EXPECTED_TREE);
});

test('leaf checkpoints (sync and async) skip agent secrets and leave the files on disk', async (t) => {
  const { dir } = repoWithSecrets(t);
  const sync = createWorktreeLeafCheckpoint(dir, 'leaf-sync', 'cretli/todo/leaf-sync');
  assert.deepEqual(treeFiles(dir, sync.commit), EXPECTED_TREE);
  for (const file of SECRET_FILES) assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), 'TOKEN=secret\n', file);
  fs.writeFileSync(path.join(dir, 'lib/leaf.js'), 'changed\n');
  const async = await createWorktreeLeafCheckpointAsync(dir, 'leaf-async', 'cretli/todo/leaf-async');
  assert.deepEqual(treeFiles(dir, async.commit), EXPECTED_TREE);
  assert.equal(git(dir, ['show', `${async.commit}:lib/leaf.js`]), 'changed\n');
  for (const file of SECRET_FILES) assert.equal(fs.existsSync(path.join(dir, file)), true, file);
});

test('a tracked secret keeps its committed version in the checkpoint and its local edit on disk', async (t) => {
  const { dir } = createTempRepo();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  writeFiles(dir, ['.mcp.json'], '{}\n');
  git(dir, ['add', '.mcp.json']); git(dir, ['commit', '-qm', 'tracked mcp config']);
  writeFiles(dir, ['.mcp.json'], '{"token":"secret"}\n');
  const sync = createWorktreeLeafCheckpoint(dir, 'leaf', 'cretli/todo/leaf');
  assert.equal(git(dir, ['show', `${sync.commit}:.mcp.json`]), '{}\n');
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), '{"token":"secret"}\n');
  const async = await createWorktreeLeafCheckpointAsync(dir, 'leaf', 'cretli/todo/leaf');
  assert.equal(git(dir, ['show', `${async.commit}:.mcp.json`]), '{}\n');
  assert.equal(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8'), '{"token":"secret"}\n');
});

test('execution diffs (sync and async) leave agent secrets out of files and patch', async (t) => {
  const { dir } = repoWithSecrets(t);
  // A tracked .env changed in the worktree is excluded from the tracked diff too.
  git(dir, ['add', '-f', '.env']); git(dir, ['commit', '-qm', 'tracked env']);
  const base = git(dir, ['rev-parse', 'HEAD']).trim();
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=rotated\n');
  for (const diff of [collectWorktreeExecutionDiff({ worktreePath: dir, baseCommit: base }), await collectWorktreeExecutionDiffAsync({ worktreePath: dir, baseCommit: base })]) {
    assert.deepEqual(diff.changedFiles.map((entry) => entry.path).sort(), ['.env.example', 'lib/leaf.js']);
    assert.equal(diff.patch.includes('secret'), false);
    assert.equal(diff.patch.includes('rotated'), false);
    assert.match(diff.patch, /lib\/leaf\.js/);
  }
});
