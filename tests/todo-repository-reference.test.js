import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { findForeignRepositoryReferences } from '../lib/todo-repository-binding.js';

function initRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
}

test('a todo that points at another repository is reported, its own repository is not', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'todo-repo-ref-'));
  const mine = path.join(base, 'my-app');
  const other = path.join(base, 'other-app');
  initRepo(mine);
  initRepo(other);
  const todo = { id: 't1', body: `Fix the thing.\nrepository: ${other}\n`, plan: {} };
  const foreign = findForeignRepositoryReferences({ workspaceFolder: mine, todo, items: [todo] });
  assert.equal(foreign.length, 1);
  assert.equal(foreign[0].path, other);
  const own = { id: 't2', body: `repository: ${mine}`, plan: {} };
  assert.deepEqual(findForeignRepositoryReferences({ workspaceFolder: mine, todo: own, items: [own] }), []);
});
