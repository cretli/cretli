/**
 * Execution settings store: saved record wins over legacy watcher policy, an
 * explicitly cleared prepareCommand stays empty, and the watcher-policy alias
 * writes through to the new store.
 */

import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { getExecutionSettings, saveExecutionSettings } from '../lib/persist/execution-settings-persist.js';
import { applyExecutionSettingsToPolicy, clearExecutionProposalCache, explicitLegacyExecution, resolveExecutionSettingsView } from '../lib/execution-settings.js';
import { applyWorkspaceWatcherPatch } from '../lib/workspace-watcher-control.js';
import { upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { createTempRepo, tempDir } from './helpers/temp-git-repo.js';

test('saved record wins over legacy policy; cleared prepareCommand stays empty', () => {
  const dataDir = tempDir('cretli-exec-data-');
  const repo = createTempRepo().dir;
  try {
    const legacy = { executionMode: 'worktree', worktree: { root: '/legacy', namespace: 'old', prepareCommand: ['npm', 'ci'] } };
    // An explicit legacy worktree keeps its layout; only the dirty policy is filled from the proposal.
    assert.deepEqual(applyExecutionSettingsToPolicy(legacy, repo, dataDir), { ...legacy, worktree: { ...legacy.worktree, dirtyPolicy: 'head' } });
    saveExecutionSettings(repo, { executionMode: 'project', worktree: { root: '/new', prepareCommand: [] } }, { dataDir });
    const merged = applyExecutionSettingsToPolicy(legacy, repo, dataDir);
    assert.equal(merged.executionMode, 'project');
    assert.equal(merged.worktree.root, '/new');
    assert.equal(merged.worktree.namespace, 'old');
    assert.deepEqual(merged.worktree.prepareCommand, []);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('view exposes saved, effective and proposal; validation rejects bad mode', () => {
  const dataDir = tempDir('cretli-exec-data-');
  const repo = createTempRepo().dir;
  try {
    const view = resolveExecutionSettingsView({ workspaceFolder: repo, dataDir });
    assert.equal(view.saved, null);
    assert.equal(view.proposal.available, true);
    assert.equal(view.effective.executionMode, 'worktree');
    assert.equal(view.effective.worktree.dirtyPolicy, 'head');
    assert.equal(view.effective.worktree.directoryPrefix, 't-');
    assert.throws(() => saveExecutionSettings(repo, { executionMode: 'bogus' }, { dataDir }), /executionMode/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('watcher policy.worktree alias writes through to the execution store', () => {
  const dataDir = tempDir('cretli-exec-data-');
  const repo = createTempRepo().dir;
  try {
    const row = applyWorkspaceWatcherPatch({
      dataDir,
      workspaceFolder: repo,
      patch: { policy: { executionMode: 'worktree', worktree: { prepareCommand: [] } } },
    });
    const saved = getExecutionSettings(repo, { dataDir });
    assert.equal(saved.executionMode, 'worktree');
    assert.deepEqual(saved.worktree.prepareCommand, []);
    assert.ok(saved.worktree.root, 'layout backfilled from the proposal');
    assert.notEqual(row.policy?.executionMode, 'worktree', 'alias is not stored on the watcher row');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('unsafe layout values are rejected on save and ignored on read', () => {
  const dataDir = tempDir('cretli-exec-data-');
  const repo = createTempRepo().dir;
  try {
    const bad = [
      ['directoryPrefix', '../../escaped-'],
      ['directoryPrefix', 'a/b'],
      ['namespace', '..'],
      ['namespace', 'a\\b'],
      ['branchPrefix', '../x/'],
      ['branchPrefix', '/abs/'],
      ['branchPrefix', 'has space/'],
    ];
    for (const [field, value] of bad) {
      assert.throws(
        () => saveExecutionSettings(repo, { worktree: { [field]: value } }, { dataDir }),
        { code: 'VALIDATION' },
        `${field}=${value}`,
      );
    }
    saveExecutionSettings(repo, { worktree: { namespace: 'acme', directoryPrefix: 'wt-', branchPrefix: 'cretli/todo/' } }, { dataDir });
    const file = `${dataDir}/execution-settings.json`;
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const [key] = Object.keys(doc.items);
    doc.items[key].worktree.directoryPrefix = '../../escaped-';
    fs.writeFileSync(file, JSON.stringify(doc));
    const read = getExecutionSettings(repo, { dataDir });
    assert.equal(read.worktree.directoryPrefix, undefined);
    assert.equal(read.worktree.namespace, 'acme');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('executionMode-only / prepareCommand-only alias patch keeps the legacy layout', () => {
  for (const policyPatch of [{ executionMode: 'worktree' }, { worktree: { prepareCommand: [] } }]) {
    const dataDir = tempDir('cretli-exec-data-');
    const repo = createTempRepo().dir;
    try {
      upsertWorkspaceWatcher(repo, {
        policy: { worktree: { root: '/tmp/legacy-root', namespace: 'legacyns', branchPrefix: 'legacy/', directoryPrefix: 'lg-' } },
      }, { dataDir });
      applyWorkspaceWatcherPatch({ dataDir, workspaceFolder: repo, patch: { policy: policyPatch } });
      const saved = getExecutionSettings(repo, { dataDir });
      for (const key of ['root', 'namespace', 'branchPrefix', 'directoryPrefix']) {
        assert.equal(saved?.worktree?.[key], undefined, `${key} not frozen into the store`);
      }
      const view = resolveExecutionSettingsView({ workspaceFolder: repo, dataDir });
      assert.equal(view.effective.worktree.root, '/tmp/legacy-root');
      assert.equal(view.effective.worktree.namespace, 'legacyns');
      assert.equal(view.effective.worktree.branchPrefix, 'legacy/');
      assert.equal(view.effective.worktree.directoryPrefix, 'lg-');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
});

/**
 * @param {(ctx: { dataDir: string, repo: string, plain: string }) => void} fn
 */
function withWorkspaces(fn) {
  const dataDir = tempDir('cretli-exec-default-data-');
  const repo = createTempRepo().dir;
  const plain = tempDir('cretli-exec-plain-');
  try {
    fn({ dataDir, repo, plain });
  } finally {
    for (const dir of [dataDir, repo, plain]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The view and the Watcher overlay must resolve the same mode and dirty policy.
 *
 * @param {string} repo
 * @param {string} dataDir
 * @returns {{ mode: string, dirty: string }}
 */
function resolveBoth(repo, dataDir) {
  const view = resolveExecutionSettingsView({ workspaceFolder: repo, dataDir });
  const row = upsertWorkspaceWatcher(repo, {}, { dataDir });
  const applied = applyExecutionSettingsToPolicy(row.policy, repo, dataDir);
  assert.equal(applied.executionMode, view.effective.executionMode, 'view and Watcher overlay agree on the mode');
  assert.equal(applied.worktree.dirtyPolicy, view.effective.worktree.dirtyPolicy, 'view and Watcher overlay agree on the dirty policy');
  return { mode: view.effective.executionMode, dirty: view.effective.worktree.dirtyPolicy };
}

test('(a) a new Git workspace defaults to worktree + head; a non-Git one stays project + block', () => {
  withWorkspaces(({ dataDir, repo, plain }) => {
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'worktree', dirty: 'head' });
    const view = resolveExecutionSettingsView({ workspaceFolder: plain, dataDir });
    assert.equal(view.proposal.available, false);
    assert.equal(view.effective.executionMode, 'project');
    assert.equal(view.effective.worktree.dirtyPolicy, 'block');
    const applied = applyExecutionSettingsToPolicy({ executionMode: 'project', worktree: { dirtyPolicy: 'block' } }, plain, dataDir);
    assert.equal(applied.executionMode, 'project');
    assert.equal(applied.worktree.dirtyPolicy, 'block');
  });
});

test('(b) a stored default project/block without a marker does not override the proposal', () => {
  withWorkspaces(({ dataDir, repo }) => {
    // upsert normalizes a bare row to the persisted defaults project + block.
    const row = upsertWorkspaceWatcher(repo, { mode: 'observe' }, { dataDir });
    assert.equal(row.policy.executionMode, 'project');
    assert.equal(row.policy.worktree.dirtyPolicy, 'block');
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'worktree', dirty: 'head' });
  });
});

test('(c) an explicit project choice wins over the proposal', () => {
  withWorkspaces(({ dataDir, repo }) => {
    upsertWorkspaceWatcher(repo, { policy: { executionMode: 'project', executionModeExplicit: true } }, { dataDir });
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'project', dirty: 'head' });
    // The same explicit choice saved in the execution store works too.
    saveExecutionSettings(repo, { executionMode: 'project' }, { dataDir });
    assert.equal(resolveBoth(repo, dataDir).mode, 'project');
  });
});

test('(d) an explicit block choice wins over the proposal', () => {
  withWorkspaces(({ dataDir, repo }) => {
    upsertWorkspaceWatcher(repo, { policy: { worktree: { dirtyPolicy: 'block', dirtyPolicyExplicit: true } } }, { dataDir });
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'worktree', dirty: 'block' });
    // Saved `block` is explicit by nature.
    saveExecutionSettings(repo, { worktree: { dirtyPolicy: 'block' } }, { dataDir });
    assert.equal(resolveBoth(repo, dataDir).dirty, 'block');
  });
});

test('(e) the saved record overrides legacy and proposal', () => {
  withWorkspaces(({ dataDir, repo }) => {
    upsertWorkspaceWatcher(repo, { policy: { executionMode: 'worktree', worktree: { dirtyPolicy: 'snapshot' } } }, { dataDir });
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'worktree', dirty: 'snapshot' });
    saveExecutionSettings(repo, { executionMode: 'project', worktree: { dirtyPolicy: 'block' } }, { dataDir });
    assert.deepEqual(resolveBoth(repo, dataDir), { mode: 'project', dirty: 'block' });
  });
});

test('(f) read-time migration: worktree/head/snapshot are explicit, project/block are defaults, nothing is rewritten', () => {
  withWorkspaces(({ dataDir, repo }) => {
    upsertWorkspaceWatcher(repo, { policy: { executionMode: 'worktree', worktree: { dirtyPolicy: 'head' } } }, { dataDir });
    assert.equal(explicitLegacyExecution({ executionMode: 'worktree', worktree: { dirtyPolicy: 'snapshot' } }).dirtyPolicy, 'snapshot');
    assert.deepEqual(explicitLegacyExecution({ executionMode: 'project', worktree: { dirtyPolicy: 'block' } }), { executionMode: '', dirtyPolicy: '' });
    assert.deepEqual(
      explicitLegacyExecution({ executionMode: 'project', executionModeExplicit: true, worktree: { dirtyPolicy: 'block', dirtyPolicyExplicit: true } }),
      { executionMode: 'project', dirtyPolicy: 'block' },
    );
    assert.equal(getExecutionSettings(repo, { dataDir }), null, 'resolving never writes the execution store');
  });
});

test('the Watcher overlay caches the repository proposal briefly; the settings view stays fresh', () => {
  withWorkspaces(({ dataDir, repo }) => {
    clearExecutionProposalCache();
    const row = upsertWorkspaceWatcher(repo, {}, { dataDir });
    assert.equal(applyExecutionSettingsToPolicy(row.policy, repo, dataDir).executionMode, 'worktree');
    // Hide the repository: a cached overlay keeps the earlier answer without
    // spawning git again, while the uncached view already sees a non-Git folder.
    fs.renameSync(`${repo}/.git`, `${repo}/.git-hidden`);
    try {
      assert.equal(applyExecutionSettingsToPolicy(row.policy, repo, dataDir).executionMode, 'worktree');
      assert.equal(resolveExecutionSettingsView({ workspaceFolder: repo, dataDir }).effective.executionMode, 'project');
      clearExecutionProposalCache();
      assert.equal(applyExecutionSettingsToPolicy(row.policy, repo, dataDir).executionMode, 'project');
    } finally {
      fs.renameSync(`${repo}/.git-hidden`, `${repo}/.git`);
      clearExecutionProposalCache();
    }
  });
});
