/**
 * Scope gate for the todo-hygiene Scout (`sources: ['todoTrees']`, area scope,
 * empty include). Such a profile reads todo trees, not repository files, so the
 * `scope_requires_include` config blocker must not stop it; every other area
 * profile without include (plain file sources, or `todoTrees` mixed with file
 * sources) is still refused, in the preview AND on the run path.
 *
 * Exercised through the public control surface (`previewWorkspaceWatcherScoutProfile`,
 * `runWorkspaceWatcherScoutNow`); only the model start (`runScout`) is stubbed.
 * Isolation: temp data dir and temp workspaces; never the real `data/`.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import { makeTempDir } from './helpers/temp-dir.js';
import { addTodo, listTodos } from '../lib/persist/todos-store.js';
import { getWorkspaceWatcher, upsertWorkspaceWatcher } from '../lib/persist/workspace-watchers-persist.js';
import { refreshTriageQueue } from '../lib/workspace-watcher-triage-signals.js';
import {
  createWorkspaceWatcherScoutProfile,
  createWorkspaceWatcherScoutProfileFromTemplate,
  previewWorkspaceWatcherScoutProfile,
  runWorkspaceWatcherScoutNow,
} from '../lib/workspace-watcher-control.js';
import { scoutScopeRequiresInclude } from '../lib/workspace-watcher-scout.js';

const DAY_MS = 24 * 3_600_000;

/** Temp git workspace with an observe-mode Watcher that allows Scout scans. */
function freshWorkspace(prefix) {
  const ws = makeTempDir(`cretli-scout-triage-scope-${prefix}-`);
  execFileSync('git', ['init', '-q'], { cwd: ws });
  upsertWorkspaceWatcher(ws, { mode: 'observe', policy: { scoutEnabled: true, scoutMaxPerDay: 4 } }, { dataDir });
  return ws;
}

/** `count` stale `doing` trees (one done leaf + one open leaf each), queued by the real triage refresh. */
async function seedStaleTrees(ws, count, now) {
  for (let i = 0; i < count; i += 1) {
    const root = (await addTodo(dataDir, ws, { title: `Scope tree ${i}`, status: 'doing', body: 'Generic tree.' })).item;
    await addTodo(dataDir, ws, { title: `Scope tree ${i} stage 1`, status: 'done', parentId: root.id, body: 'Stage 1.' });
    await addTodo(dataDir, ws, { title: `Scope tree ${i} stage 2`, status: 'ready', parentId: root.id, body: 'Stage 2.' });
  }
  const items = (await listTodos(dataDir, ws)).items;
  return refreshTriageQueue(ws, { dataDir, now, items, worktreeRecords: [] });
}

/** The trial profile shape: todo-hygiene template, disabled, manual, 1 scan/day, 3 findings. */
function createHygieneProfile(ws) {
  return createWorkspaceWatcherScoutProfileFromTemplate({
    dataDir,
    workspaceFolder: ws,
    templateId: 'todo-hygiene',
    overrides: { limits: { maxPerDay: 1, maxFindingsPerScan: 3 } },
  }).profile;
}

const codes = (blockers) => (blockers || []).map((blocker) => blocker.code);

test('scoutScopeRequiresInclude: only a todoTrees-only area profile is exempt', () => {
  const area = { mode: 'area', base: 'main', include: [], exclude: [] };
  assert.equal(scoutScopeRequiresInclude({ scope: area, sources: ['todoTrees'] }), false);
  assert.equal(scoutScopeRequiresInclude({ scope: area, sources: ['diff'] }), true);
  assert.equal(scoutScopeRequiresInclude({ scope: area, sources: ['todoTrees', 'diff'] }), true);
  assert.equal(scoutScopeRequiresInclude({ scope: area, sources: [] }), true);
  assert.equal(scoutScopeRequiresInclude({ scope: { ...area, include: ['lib/**'] }, sources: ['diff'] }), false);
  assert.equal(scoutScopeRequiresInclude({ scope: { ...area, mode: 'changes' }, sources: ['diff'] }), false);
});

test('todo-hygiene: preview has candidates and no scope blocker; run starts exactly one scan with ≤3 candidates', async () => {
  const ws = freshWorkspace('hygiene');
  const later = Date.now() + 8 * DAY_MS;
  const queue = await seedStaleTrees(ws, 4, later);
  assert.ok(queue.entries.filter((entry) => entry.signal === 'stale_doing_tree').length >= 4, JSON.stringify(queue.entries));
  const profile = createHygieneProfile(ws);
  assert.deepEqual(profile.sources, ['todoTrees']);
  assert.equal(profile.scope.mode, 'area');
  assert.deepEqual(profile.scope.include, [], 'the fix must not widen the include');
  assert.equal(profile.enabled, false);
  assert.equal(profile.schedule.mode, 'manual');

  const preview = await previewWorkspaceWatcherScoutProfile({ dataDir, workspaceFolder: ws, scoutId: profile.id, now: later });
  assert.equal(preview.modelStarted, false);
  assert.ok(!codes(preview.blockers).includes('scope_requires_include'), JSON.stringify(preview.blockers));
  assert.ok(!codes(preview.config.blockers).includes('scope_requires_include'));
  assert.ok(!codes(preview.blockers).includes('no_triage_candidates'));
  assert.ok(!codes(preview.blockers).includes('no_files_in_scope'));
  assert.equal(preview.signals.triage.candidates.length, 3, 'candidates are capped by the per-run budget');
  assert.deepEqual(preview.matchedFiles, [], 'no repository files are put in scope');
  assert.match(preview.prompt, /read-only scan/);

  const runs = [];
  const runScout = async (input) => {
    runs.push(input);
    return { started: true, chatId: input.chatId, runId: 'run-stub', harness: 'claude', model: 'stub' };
  };
  const first = await runWorkspaceWatcherScoutNow({ dataDir, workspaceFolder: ws, scoutId: profile.id, now: later, deps: { runScout } });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.scanned, true);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].scoutId, profile.id);
  assert.ok(runs[0].signals.triage.candidates.length > 0);
  assert.ok(runs[0].signals.triage.candidates.length <= 3);
  assert.deepEqual(runs[0].profile.sources, ['todoTrees']);
  assert.match(runs[0].prompt, /exactly ONE read-only scan/);

  // The profile budget (1 scan/day) stops a second start; the stub is never called again.
  const second = await runWorkspaceWatcherScoutNow({ dataDir, workspaceFolder: ws, scoutId: profile.id, now: later, deps: { runScout } });
  assert.equal(second.scanned, false);
  assert.equal(runs.length, 1, 'exactly one scan started');
});

test('todo-hygiene with an empty triage queue: no_triage_candidates in preview and run, no model start', async () => {
  const ws = freshWorkspace('empty');
  const profile = createHygieneProfile(ws);
  const preview = await previewWorkspaceWatcherScoutProfile({ dataDir, workspaceFolder: ws, scoutId: profile.id });
  assert.deepEqual(codes(preview.blockers).filter((code) => code === 'scope_requires_include' || code === 'no_triage_candidates'),
    ['no_triage_candidates']);

  let started = 0;
  const result = await runWorkspaceWatcherScoutNow({
    dataDir, workspaceFolder: ws, scoutId: profile.id, deps: { runScout: async () => { started += 1; return { started: true }; } },
  });
  assert.equal(result.scanned, false);
  assert.equal(result.reason, 'no_triage_candidates');
  assert.equal(started, 0);
  const watcher = getWorkspaceWatcher(ws, { dataDir });
  assert.equal((watcher.activeScoutScans || []).length, 0, 'the reservation was rolled back');
});

for (const [label, sources] of [['plain area', ['diff', 'todoMarkers']], ['mixed todoTrees + files', ['todoTrees', 'diff']]]) {
  test(`${label} profile without include is still blocked in preview and run`, async () => {
    const ws = freshWorkspace(label.replace(/\W+/g, '-'));
    const later = Date.now() + 8 * DAY_MS;
    await seedStaleTrees(ws, 1, later);
    const profile = createWorkspaceWatcherScoutProfile({
      dataDir,
      workspaceFolder: ws,
      profile: {
        name: `Area ${label}`,
        objective: 'Find stale work in the configured area.',
        categories: ['improvement'],
        scope: { mode: 'area', base: 'main', include: [], exclude: [] },
        sources,
        limits: { maxPerDay: 1, maxFindingsPerScan: 3 },
      },
    }).profile;
    assert.deepEqual(profile.sources, sources);

    const preview = await previewWorkspaceWatcherScoutProfile({ dataDir, workspaceFolder: ws, scoutId: profile.id, now: later });
    assert.ok(codes(preview.blockers).includes('scope_requires_include'), JSON.stringify(preview.blockers));

    let started = 0;
    const result = await runWorkspaceWatcherScoutNow({
      dataDir, workspaceFolder: ws, scoutId: profile.id, now: later,
      deps: { runScout: async () => { started += 1; return { started: true }; } },
    });
    assert.equal(result.ok, false);
    assert.equal(result.scanned, false);
    assert.equal(result.reason, 'scope_requires_include');
    assert.equal(started, 0, 'no model is started');
    const watcher = getWorkspaceWatcher(ws, { dataDir });
    assert.equal((watcher.activeScoutScans || []).length, 0, 'the reservation was rolled back');
  });
}
