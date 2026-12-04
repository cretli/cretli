import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { tempDir } from './helpers/temp-git-repo.js';
import {
  findFirstLeafScopeCollision,
  isGeneratedPath,
  leafScopePathsCollide,
  listParallelSiblingScopeCollisions,
} from '../lib/todo-parallel-scope.js';
import { buildIntegrationPolicyPromptLines } from '../lib/todo-execution-prompt.js';
import { buildWorkspaceWatcherCyclePromptPlan } from '../lib/workspace-watcher-prompt.js';
import { applyWorkspaceWatcherPatch } from '../lib/workspace-watcher-control.js';
import { normalizeIntegrationPolicy } from '../lib/integration/integration-policy.js';
import { listOperatorOnlyIntegrationKeys } from '../lib/mcp/builtin/watcher-tools.js';

const generatedPaths = ['api-manifest.json', 'types', 'cssNew/**', 'CHANGELOG.md'];

test('scope: two leaves that touch only generated paths do not collide', () => {
  const left = ['src/a.js', 'api-manifest.json', 'types/a.d.ts', 'CHANGELOG.md'];
  const right = ['src/b.js', 'api-manifest.json', 'cssNew/x.css', 'CHANGELOG.md'];
  assert.equal(leafScopePathsCollide(left, right), true);
  assert.equal(leafScopePathsCollide(left, right, { generatedPaths }), false);
  assert.equal(findFirstLeafScopeCollision(left, right, { generatedPaths }), null);
  assert.equal(leafScopePathsCollide(['api-manifest.json'], ['types/b.d.ts'], { generatedPaths }), false);
  // Real overlaps outside the generated list still collide.
  assert.equal(leafScopePathsCollide(['src/a.js', 'types'], ['src/a.js'], { generatedPaths }), true);
  // Unknown scope still collides with everything.
  assert.equal(leafScopePathsCollide([], ['src/a.js'], { generatedPaths }), true);
});

test('scope: an empty generated list changes nothing', () => {
  const left = ['src/a.js', 'CHANGELOG.md'];
  const right = ['src/b.js', 'CHANGELOG.md'];
  assert.equal(leafScopePathsCollide(left, right, { generatedPaths: [] }), leafScopePathsCollide(left, right));
  assert.deepEqual(findFirstLeafScopeCollision(left, right, { generatedPaths: [] }), { left: 'changelog.md', right: 'changelog.md' });
});

test('scope: sibling collision listing honours generated paths', () => {
  const items = [
    { id: 'p', runMode: 'parallel' },
    { id: 'a', parentId: 'p', body: '## Leaf scope\n- src/a.js\n- api-manifest.json\n' },
    { id: 'b', parentId: 'p', body: '## Leaf scope\n- src/b.js\n- api-manifest.json\n' },
  ];
  assert.equal(listParallelSiblingScopeCollisions(items, 'p').length, 1);
  assert.equal(listParallelSiblingScopeCollisions(items, 'p', { generatedPaths }).length, 0);
});

test('isGeneratedPath matches files, directories and globs', () => {
  assert.equal(isGeneratedPath('types/deep/a.d.ts', generatedPaths), true);
  assert.equal(isGeneratedPath('cssNew/a/b.css', generatedPaths), true);
  assert.equal(isGeneratedPath('typesX/a.d.ts', generatedPaths), false);
  assert.equal(isGeneratedPath('src/a.js', generatedPaths), false);
  assert.equal(isGeneratedPath('src/a.js', undefined), false);
});

test('prompt: no integration policy keeps the cycle prompt unchanged', () => {
  const base = {
    workspaceFolder: '/tmp/ws', decision: { kind: 'start_cycle' },
    todo: { id: 't1', title: 'leaf' }, orchestrator: { harness: 'mock', model: 'cheap', source: 'policy' }, cycleId: 'c',
  };
  const plain = buildWorkspaceWatcherCyclePromptPlan({ ...base, watcher: { policy: { requirePlanApproval: false }, reviewWaits: {} } });
  const defaults = buildWorkspaceWatcherCyclePromptPlan({ ...base, watcher: { policy: { requirePlanApproval: false, integration: normalizeIntegrationPolicy({}) }, reviewWaits: {} } });
  assert.equal(defaults.prompt, plain.prompt);
  assert.deepEqual(buildIntegrationPolicyPromptLines(undefined), []);
  const configured = buildWorkspaceWatcherCyclePromptPlan({ ...base, watcher: { policy: { requirePlanApproval: false, integration: normalizeIntegrationPolicy({ generatedPaths: ['types'], changelog: {} }) }, reviewWaits: {} } });
  assert.equal(configured.tooLong, false);
  assert.match(configured.prompt, /Generated paths .*`types`, `CHANGELOG\.md`/);
  assert.match(configured.prompt, /`changes\/t1\.md`/);
});

test('configure: integration merges per key and rejects a shell-string command', (t) => {
  const dataDir = tempDir('cretli-post-step-policy-data-');
  const workspaceFolder = tempDir('cretli-post-step-policy-ws-');
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(workspaceFolder, { recursive: true, force: true }); });
  applyWorkspaceWatcherPatch({ dataDir, workspaceFolder, patch: { policy: { integration: { generatedPaths: ['types'], commitMessage: { template: '{type}: {title}' } } } } });
  const row = applyWorkspaceWatcherPatch({ dataDir, workspaceFolder, patch: { policy: { integration: { commitMessage: { defaultType: 'feat' } } } } });
  assert.deepEqual(row.policy.integration.generatedPaths, ['types']);
  assert.deepEqual(row.policy.integration.commitMessage, { template: '{type}: {title}', defaultType: 'feat' });
  assert.throws(() => applyWorkspaceWatcherPatch({ dataDir, workspaceFolder, patch: { policy: { integration: { postIntegrateCommand: 'npm run build' } } } }), { code: 'VALIDATION' });
  const disabled = applyWorkspaceWatcherPatch({ dataDir, workspaceFolder, patch: { policy: { integration: { changelog: null } } } });
  assert.equal(disabled.policy.integration.changelog.enabled, false);
});

test('configure: a changelog object without enabled turns it on; enabled:false or null turns it off', (t) => {
  const dataDir = tempDir('cretli-post-step-changelog-data-');
  const workspaceFolder = tempDir('cretli-post-step-changelog-ws-');
  t.after(() => { fs.rmSync(dataDir, { recursive: true, force: true }); fs.rmSync(workspaceFolder, { recursive: true, force: true }); });
  const patch = (integration) => applyWorkspaceWatcherPatch({ dataDir, workspaceFolder, patch: { policy: { integration } } }).policy.integration.changelog;
  assert.equal(patch({ generatedPaths: ['types'] }).enabled, false);
  assert.equal(patch({ changelog: {} }).enabled, true);
  assert.equal(patch({ changelog: null }).enabled, false);
  const full = patch({ changelog: { fragmentsDir: 'changes', target: 'CHANGELOG.md', section: '## Unreleased' } });
  assert.equal(full.enabled, true);
  assert.equal(full.target, 'CHANGELOG.md');
  // A later partial patch keeps the stored values and the explicit switch wins.
  assert.equal(patch({ changelog: { enabled: false } }).enabled, false);
  const reenabled = patch({ changelog: { section: '## Next' } });
  assert.equal(reenabled.enabled, true);
  assert.equal(reenabled.section, '## Next');
});

test('agent guard: only the operator sets the command, generated paths and changelog locations', () => {
  assert.deepEqual(listOperatorOnlyIntegrationKeys(undefined), []);
  assert.deepEqual(listOperatorOnlyIntegrationKeys({ maxParallel: 1 }), []);
  assert.deepEqual(listOperatorOnlyIntegrationKeys({ integration: { commitMessage: { template: '{title}' }, changelog: { enabled: true, section: '## X' } } }), []);
  assert.deepEqual(listOperatorOnlyIntegrationKeys({ integration: {
    postIntegrateCommand: ['x'], generatedPaths: [], changelog: { target: 'a.md', fragmentsDir: 'f' },
  } }), ['policy.integration.postIntegrateCommand', 'policy.integration.generatedPaths', 'policy.integration.changelog.target', 'policy.integration.changelog.fragmentsDir']);
});
