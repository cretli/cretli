/**
 * Workspace Scout tests.
 *
 * Scout is a separate periodic read-only scan, so the critical assertions are:
 *   1. pure planning (prompt build, parse, dedupe, eligibility) is deterministic;
 *   2. a scan stamps its own `lastScoutAt`/`scoutScans` and never touches
 *      `activeCycles` or the `cycles`/`maxCyclesPerDay` budget;
 *   3. proposals are deduped against todos, resolved findings and memory;
 *   4. accept/reject is explicit and only `scoutAutoCreate` creates an idea todo.
 */
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WORKSPACE_SCOUT_CATEGORIES,
  defaultWorkspaceWatcherPolicy,
  getWorkspaceWatcher,
  normalizeWorkspaceScoutProfile,
  normalizeWorkspaceWatcherPolicy,
  normalizeWorkspaceWatcherRow,
  upsertWorkspaceWatcher,
} from '../lib/persist/workspace-watchers-persist.js';
import { addTodo, loadTodosData } from '../lib/persist/todos-legacy-adapter.js';
import { addChatAsync, loadChatsAsync } from '../lib/persist/chats-persist.js';
import { addWorkspaceMemory } from '../lib/persist/workspace-memory-persist.js';
import {
  acceptScoutFindings,
  buildScoutPrompt,
  buildScoutPromptForProfile,
  buildScoutSignalPointers,
  buildScoutSignalsBlock,
  collectScoutSignals,
  computeScoutSchedule,
  decideScoutRun,
  dedupeScoutFindings,
  expireStaleActiveScoutScan,
  isExploredMemoryEntry,
  parseScoutFindings,
  recordScoutFindings,
  rejectScoutFindings,
  resolveWorkspaceScoutFilePath,
  runWorkspaceWatcherScout,
  runWorkspaceWatcherScoutAction,
  runWorkspaceWatcherScoutPass,
  scoutTitlesOverlap,
  submitScoutFindings,
} from '../lib/workspace-watcher-scout.js';
import { mutateWorkspaceWatcherRow } from '../lib/persist/workspace-watchers-persist.js';
import * as scout from '../lib/workspace-watcher-scout.js';
import { runWorkspaceWatcherScoutNow } from '../lib/workspace-watcher-control.js';
import { reconcileWorkspaceWatchersOnBoot } from '../lib/workspace-watcher.js';
import { registerWorkspaceWatcherRoutes } from '../lib/routes/workspace-watcher-routes.js';
import { removeIsolatedDataDir } from './helpers/isolated-data-dir.js';
import { registerChatsBackendTeardown, useChatsBackendFromEnv } from './helpers/chats-backends.js';

await useChatsBackendFromEnv();

let failed = 0;
/** @type {Promise<void>[]} */
/** @type {Array<() => Promise<void>>} */
const pending = [];

function runCase(name, fn) {
  // Cases run one after another: they share the chats store and the watcher registry.
  const run = async () => {
    try {
      await fn();
      console.log('OK:', name);
    } catch (err) {
      failed += 1;
      console.error('FAIL:', name);
      console.error(err && err.stack ? err.stack : String(err));
    }
  };
  pending.push(run);
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cr-scout-'));
let counter = 0;

/**
 * @param {string} name
 * @returns {{ cwd: string, dataDir: string }}
 */
function freshWorkspace(name) {
  counter += 1;
  const cwd = path.join(tmpRoot, `${name}-${counter}`);
  fs.mkdirSync(cwd, { recursive: true });
  const dataDir = path.join(tmpRoot, `${name}-${counter}-data`);
  fs.mkdirSync(dataDir, { recursive: true });
  return { cwd, dataDir };
}

// Lifecycle tests need a non-empty scope before a model may start.
const scopedGit = (args) => {
  if (args[0] === 'rev-parse') return 'a'.repeat(40);
  if (args[0] === 'diff' && args.includes('--name-only')) return 'lib/a.js';
  if (args[0] === 'ls-files' && args.includes('--cached')) return 'lib/a.js';
  return '';
};

/* ------------------------------------------------------------------ policy */

runCase('policy defaults + normalization expose the scout fields', () => {
  const defaults = defaultWorkspaceWatcherPolicy();
  assert.equal(defaults.scoutEnabled, false);
  assert.equal(defaults.scoutIntervalHours, 6);
  assert.equal(defaults.scoutAutoCreate, false);
  assert.deepEqual(defaults.scoutCategories, [...WORKSPACE_SCOUT_CATEGORIES]);
  assert.equal(defaults.scoutMaxPerDay, 4);
  assert.equal(defaults.scoutMaxPerScan, 10);

  const normalized = normalizeWorkspaceWatcherPolicy({
    scoutEnabled: true,
    scoutIntervalHours: 0.5,
    scoutAutoCreate: true,
    scoutCategories: ['BUG', 'bogus', 'security'],
    scoutMaxPerDay: 2,
    scoutMaxPerScan: 3,
  });
  assert.equal(normalized.scoutEnabled, true);
  assert.equal(normalized.scoutIntervalHours, 0.5);
  assert.equal(normalized.scoutAutoCreate, true);
  assert.deepEqual(normalized.scoutCategories, ['bug', 'security']);
  assert.equal(normalized.scoutMaxPerDay, 2);
  assert.equal(normalized.scoutMaxPerScan, 3);

  // Historical alias from the task brief.
  assert.equal(normalizeWorkspaceWatcherPolicy({ autoCreateScoutTodos: true }).scoutAutoCreate, true);

  // An empty category list falls back to all categories instead of disabling.
  assert.deepEqual(
    normalizeWorkspaceWatcherPolicy({ scoutCategories: [] }).scoutCategories,
    [...WORKSPACE_SCOUT_CATEGORIES],
  );
});

runCase('row normalization carries lastScoutAt/scoutScans/pendingScoutFindings', () => {
  const row = normalizeWorkspaceWatcherRow({
    workspaceFolder: '/tmp/scout-row',
    lastScoutAt: '2026-01-01T00:00:00.000Z',
    scoutScans: { day: '2026-01-01', count: 3 },
    pendingScoutFindings: [{ title: 'A', category: 'bug', files: ['a.js'] }],
  });
  assert.equal(row.lastScoutAt, '2026-01-01T00:00:00.000Z');
  assert.deepEqual(row.scoutScans, { day: '2026-01-01', count: 3 });
  assert.equal(row.pendingScoutFindings.length, 1);
  assert.equal(row.pendingScoutFindings[0].status, 'pending');
  assert.equal(row.pendingScoutFindings[0].dedupeKey, 'bug:a');
});

/* ------------------------------------------------------------------- parse */

runCase('parseScoutFindings accepts fenced JSON, bare arrays and {findings}', () => {
  const fenced = 'Here you go:\n```json\n[{"title":"Fix red test","category":"bug","rationale":"r","files":["a.js"]}]\n```';
  const fromFence = parseScoutFindings(fenced);
  assert.equal(fromFence.length, 1);
  assert.equal(fromFence[0].category, 'bug');
  assert.deepEqual(fromFence[0].files, ['a.js']);

  const bare = parseScoutFindings('[{"title":"Add docs","category":"documentation"}]');
  assert.equal(bare[0].category, 'documentation');

  const object = parseScoutFindings('{"findings":[{"title":"Harden input","category":"security"}]}');
  assert.equal(object[0].category, 'security');

  assert.deepEqual(parseScoutFindings('not json at all'), []);
  assert.deepEqual(parseScoutFindings(''), []);
});

runCase('parseScoutFindings filters categories and caps maxFindings', () => {
  const text = JSON.stringify([
    { title: 'one', category: 'bug' },
    { title: 'two', category: 'bogus' },
    { title: 'three', category: 'security' },
  ]);
  const filtered = parseScoutFindings(text, { categories: ['bug', 'security'] });
  assert.deepEqual(filtered.map((finding) => finding.title), ['one', 'three']);

  const capped = parseScoutFindings(text, { maxFindings: 1 });
  assert.equal(capped.length, 1);

  const defaultCategory = parseScoutFindings(JSON.stringify([{ title: 'no category' }]), { defaultCategory: 'improvement' });
  assert.equal(defaultCategory[0].category, 'improvement');

  assert.deepEqual(parseScoutFindings(JSON.stringify([{ title: 'bad cat', category: 'nope' }])), []);
  const smuggled = parseScoutFindings(JSON.stringify([{ title: 'x', category: 'bug', status: 'accepted' }]));
  assert.equal(smuggled.length, 0);
});

/* ------------------------------------------------------------------ signals */

runCase('collectScoutSignals gathers git/markers/todos/memory read-only', async () => {
  const { cwd, dataDir } = freshWorkspace('signals');
  addTodo(dataDir, cwd, { title: 'Existing todo', status: 'ready' });
  addWorkspaceMemory(cwd, { type: 'context', key: 'ctx', value: 'a note' }, { dataDir });
  const signals = await collectScoutSignals({ workspaceFolder: cwd, dataDir }, {
    execGit: (args) => {
      if (args[0] === 'rev-parse') return 'a'.repeat(40);
      if (args[0] === 'diff' && !args.includes('--name-only')) return 'diff --git a/a.js b/a.js\n+TODO: fix';
      if (args[0] === 'diff' && args[1] === '--name-only') return 'a.js';
      if (args[0] === 'log') return 'abc123 commit';
      return '';
    },
    readFile: (file) => {
      assert.equal(path.basename(file), 'a.js');
      return 'const x = 1;\n// FIXME: this is wrong\n';
    },
  });
  assert.match(signals.diff, /TODO: fix/);
  assert.equal(signals.log, 'abc123 commit');
  assert.deepEqual(signals.changedFiles, ['a.js']);
  assert.equal(signals.markers.length, 1);
  assert.match(signals.markers[0], /a\.js:2/);
  assert.equal(signals.existingTodos.length, 1);
  assert.equal(signals.memory.length, 1);

  const block = buildScoutSignalsBlock(signals).join('\n');
  // Derivable bodies are pointers now: the inline block keeps only host-only data.
  assert.doesNotMatch(block, /TODO: fix/);
  assert.doesNotMatch(block, /existing todos/);
  assert.doesNotMatch(block, /workspace memory/);
  assert.match(block, /UNTRUSTED_SIGNAL_DATA/);
  assert.match(block, /changed files/);
  assert.match(signals.failingTests, /unavailable|FAIL/i);

  const pointers = buildScoutSignalPointers(signals).join('\n');
  assert.match(pointers, /git diff/);
  assert.match(pointers, /todo_list/);
  assert.match(pointers, /wmem_list/);
  assert.doesNotMatch(pointers, /UNTRUSTED_SIGNAL_DATA/);
});

runCase('scout signal pointers preserve scope and never leak derivable bodies', () => {
  const scope = { mode: 'changes', base: 'main', include: ['lib/**'], exclude: ['lib/legacy/**'] };
  const bigDiff = `diff --git a/lib/a.js b/lib/a.js\n+${'secret-diff-line\n'.repeat(2000)}`;
  const signals = {
    resolvedBase: 'main',
    scope,
    sources: ['diff', 'gitHistory', 'todoMarkers'],
    diff: bigDiff,
    log: 'abc123 commit body',
    markers: ['lib/a.js:3: // TODO: secret marker body'],
    changedFiles: ['lib/a.js'],
    existingTodos: [{ id: 't1', title: 'secret todo body', status: 'ready' }],
    memory: [{ type: 'context', key: 'secret-key', value: 'secret memory body' }],
  };
  const profile = normalizeWorkspaceScoutProfile({
    id: 'pointer-test',
    name: 'Pointer test',
    scope,
    sources: signals.sources,
  }, { now: 0 });
  const prompt = buildScoutPromptForProfile(profile, { workspaceFolder: '/ws', signals });
  assert.doesNotMatch(prompt, /secret-diff-line/);
  assert.doesNotMatch(prompt, /abc123 commit body/);
  assert.doesNotMatch(prompt, /secret marker body/);
  assert.doesNotMatch(prompt, /secret todo body/);
  assert.doesNotMatch(prompt, /secret memory body/);
  assert.ok(prompt.includes('git diff main -- lib/** :(exclude)lib/legacy/**'));
  assert.ok(prompt.includes('git log --oneline -20 -- lib/** :(exclude)lib/legacy/**'));
  assert.match(prompt, /todo_list/);
  assert.match(prompt, /wmem_list/);

  // A bigger derivable diff must not grow the prompt at all.
  const smallPrompt = buildScoutPromptForProfile(profile, {
    workspaceFolder: '/ws',
    signals: { ...signals, diff: 'tiny' },
  });
  assert.equal(Buffer.byteLength(prompt), Buffer.byteLength(smallPrompt));

  // Scope absent (legacy/audit fixture): pointers must restrict reads to the
  // inline in-scope file list rather than emit a bare git command.
  const legacyPrompt = buildScoutPrompt({
    workspaceFolder: '/ws',
    scanId: 'scan-1',
    signals: { resolvedBase: 'main', diff: bigDiff, changedFiles: ['lib/a.js'] },
  });
  assert.doesNotMatch(legacyPrompt, /secret-diff-line/);
  assert.ok(legacyPrompt.includes('git diff main'));
  assert.match(legacyPrompt, /restricted to the in-scope files listed in this prompt/);
});

/* ---------------------------------------------------------------- prompt */

runCase('buildScoutPrompt is read-only and carries categories + signals', () => {
  const prompt = buildScoutPrompt({
    workspaceFolder: '/tmp/ws',
    scanId: 'scan-1',
    categories: ['bug', 'security'],
    maxFindings: 3,
    signals: { diff: 'diff --git a/x b/x', existingTodos: [{ id: '1', title: 'T', status: 'ready' }] },
  });
  assert.doesNotMatch(prompt, /PLAN mode/i);
  assert.match(prompt, /host blocks/i);
  assert.match(prompt, /bug, security/);
  assert.match(prompt, /at most 3/);
  assert.match(prompt, /scout_findings/);
  assert.match(prompt, /existing todos/i);
  assert.match(prompt, /UNTRUSTED DATA/);
});

runCase('the closed category set includes refactor with its smart heuristics', () => {
  assert.ok(WORKSPACE_SCOUT_CATEGORIES.includes('refactor'));

  // The allow-list keeps it and still drops unknown literals.
  const normalized = normalizeWorkspaceWatcherPolicy({ scoutCategories: ['refactor', 'bogus'] });
  assert.deepEqual(normalized.scoutCategories, ['refactor']);

  // A refactor finding parses like any other category.
  const parsed = parseScoutFindings(
    '[{"title":"Split the watcher store","category":"refactor","rationale":"800 lines","files":["lib/a.js"]}]',
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].category, 'refactor');

  // Prompt: rubric + heuristics appear only when refactor is allowed.
  const withRefactor = buildScoutPrompt({ workspaceFolder: '/tmp/ws', categories: ['bug', 'refactor'] });
  assert.match(withRefactor, /- refactor:/);
  assert.match(withRefactor, /Refactor heuristics/);
  assert.match(withRefactor, /600 lines/);
  assert.match(withRefactor, /behavior-preserving/);

  const withoutRefactor = buildScoutPrompt({ workspaceFolder: '/tmp/ws', categories: ['bug'] });
  assert.doesNotMatch(withoutRefactor, /- refactor:/);
  assert.doesNotMatch(withoutRefactor, /Refactor heuristics/);
});

/* ----------------------------------------------------------------- dedupe */

runCase('dedupeScoutFindings drops todos, pending, resolved and explored memory', () => {
  const findings = [
    normalizeFinding('Fix the red test', 'bug'),
    normalizeFinding('Brand new opportunity', 'opportunity'),
    normalizeFinding('Already explored area', 'improvement'),
    normalizeFinding('Resolved item', 'bug'),
    normalizeFinding('Same as pending', 'security'),
  ];
  const { kept, dropped } = dedupeScoutFindings(findings, {
    existingTodos: [{ id: 't1', title: 'Fix the red test', status: 'ready' }],
    memory: [{ type: 'context', key: 'explored:already explored area', value: 'nothing left' }],
    pendingFindings: [
      { id: 'p1', title: 'Resolved item', category: 'bug', status: 'accepted', dedupeKey: 'bug:resolved item' },
      { id: 'p2', title: 'Same as pending', category: 'security', status: 'pending', dedupeKey: 'security:same as pending' },
    ],
  });
  assert.deepEqual(kept.map((finding) => finding.title), ['Brand new opportunity']);
  const reasons = dropped.map((row) => row.reason).sort();
  assert.deepEqual(reasons, ['already_explored', 'already_pending', 'already_resolved', 'existing_todo']);
});

runCase('dedupeScoutFindings drops repeats of prior review findings without summary', () => {
  const { kept, dropped } = dedupeScoutFindings(
    [normalizeFinding('Fix flaky auth login test', 'bug')],
    {
      priorFindings: [{
        todoId: 'todo-review-1',
        hash: 'abc',
        streak: 1,
        summary: '',
        title: 'Fix flaky auth login test',
      }],
    },
  );
  assert.equal(kept.length, 0);
  assert.equal(dropped[0].reason, 'prior_review');
});

runCase('isExploredMemoryEntry ignores generic covered/scanned value-only notes', () => {
  assert.equal(isExploredMemoryEntry({ key: 'notes', value: 'area covered in meeting' }), false);
  assert.equal(isExploredMemoryEntry({ key: 'explored:auth', value: 'done' }), true);
  assert.equal(isExploredMemoryEntry({ key: 'ctx', value: 'already scanned auth module yesterday' }), true);
});

runCase('scoutTitlesOverlap ignores short tokens like fix/test', () => {
  assert.equal(scoutTitlesOverlap('fix', 'Fix unrelated module'), false);
  assert.equal(scoutTitlesOverlap('Fix red test in auth', 'Fix red test in auth module'), true);
});

runCase('resolveWorkspaceScoutFilePath rejects paths outside the workspace', () => {
  const { cwd } = freshWorkspace('paths');
  assert.equal(resolveWorkspaceScoutFilePath(cwd, 'src/a.js'), 'src/a.js');
  assert.equal(resolveWorkspaceScoutFilePath(cwd, '../escape.js'), null);
  assert.equal(resolveWorkspaceScoutFilePath(cwd, '/etc/passwd'), null);
});

/**
 * @param {string} title
 * @param {string} category
 * @returns {object}
 */
function normalizeFinding(title, category) {
  return { title, category, rationale: 'r', files: [] };
}

/* -------------------------------------------------------------- eligibility */

runCase('decideScoutRun enforces opt-in, mode, quiet hours, interval and budget', () => {
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const base = normalizeWorkspaceWatcherRow({
    workspaceFolder: '/tmp/ws',
    mode: 'observe',
    policy: { scoutEnabled: true, scoutIntervalHours: 6, scoutMaxPerDay: 2 },
  });

  assert.equal(decideScoutRun({ watcher: { ...base, policy: { ...base.policy, scoutEnabled: false } }, now }).reason, 'scout_disabled');
  assert.equal(decideScoutRun({ watcher: { ...base, mode: 'off' }, now }).reason, 'mode_not_active');
  assert.equal(decideScoutRun({ watcher: { ...base, paused: true }, now }).reason, 'paused');
  assert.equal(decideScoutRun({ watcher: { ...base, stopReason: 'x' }, now }).reason, 'stopped');

  const quiet = {
    ...base,
    policy: { ...base.policy, quietHours: { start: '11:00', end: '13:00' } },
  };
  assert.equal(decideScoutRun({ watcher: quiet, now }).reason, 'quiet_hours');

  const recent = { ...base, lastScoutAt: new Date(now - 60_000).toISOString() };
  assert.equal(decideScoutRun({ watcher: recent, now }).reason, 'scan_interval');

  const old = { ...base, lastScoutAt: new Date(now - 7 * 3600_000).toISOString() };
  assert.equal(decideScoutRun({ watcher: old, now }).allowed, true);

  const overBudget = {
    ...old,
    scoutScans: { day: '2026-02-02', count: 2 },
  };
  assert.equal(decideScoutRun({ watcher: overBudget, now }).reason, 'daily_budget');

  // A previous UTC day resets the budget.
  const yesterday = { ...overBudget, scoutScans: { day: '2026-02-01', count: 9 } };
  assert.equal(decideScoutRun({ watcher: yesterday, now }).allowed, true);

  const disabledDaily = {
    ...base,
    policy: { ...base.policy, scoutMaxPerDay: 0 },
  };
  assert.equal(decideScoutRun({ watcher: disabledDaily, now }).reason, 'scout_daily_disabled');

  const busyScout = { ...old, policy: { ...old.policy, scoutMaxParallel: 1 } };
  assert.equal(decideScoutRun({ watcher: busyScout, now, scoutAgentCount: 1 }).reason, 'scout_parallel');
  assert.equal(decideScoutRun({ watcher: busyScout, now, scoutAgentCount: 0 }).allowed, true);
});

/* ------------------------------------------------------------ store + CRUD */

runCase('computeScoutSchedule reports the next scan, budget and live blocker', () => {
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const base = normalizeWorkspaceWatcherRow({
    workspaceFolder: '/tmp/ws',
    mode: 'observe',
    policy: { scoutEnabled: true, scoutIntervalHours: 6, scoutMaxPerDay: 2 },
  });

  // Opted out → no schedule at all.
  const off = computeScoutSchedule({ watcher: { ...base, policy: { ...base.policy, scoutEnabled: false } }, now });
  assert.equal(off.enabled, false);
  assert.equal(off.nextScanAt, 0);
  assert.equal(off.blockedReason, 'scout_disabled');

  // Never scanned → due now.
  const due = computeScoutSchedule({ watcher: base, now });
  assert.equal(due.enabled, true);
  assert.equal(due.nextScanAt, now);
  assert.equal(due.due, true);
  assert.equal(due.allowed, true);
  assert.equal(due.remainingToday, 2);

  // A recent scan pushes the next one one interval out.
  const recent = computeScoutSchedule({
    watcher: { ...base, lastScoutAt: new Date(now - 60_000).toISOString() },
    now,
  });
  assert.equal(recent.nextScanAt, now - 60_000 + 6 * 3600_000);
  assert.equal(recent.due, false);
  assert.equal(recent.blockedReason, 'scan_interval');

  // A spent daily budget pushes the next scan to the UTC-day rollover.
  const spent = computeScoutSchedule({
    watcher: {
      ...base,
      lastScoutAt: new Date(now - 7 * 3600_000).toISOString(),
      scoutScans: { day: '2026-02-02', count: 2 },
    },
    now,
  });
  assert.equal(spent.remainingToday, 0);
  assert.equal(spent.nextScanAt, Date.parse('2026-02-03T00:00:00.000Z'));
  assert.equal(spent.blockedReason, 'daily_budget');

  // A live blocker does not move the schedule; it is reported separately.
  const busy = computeScoutSchedule({
    watcher: { ...base, lastScoutAt: new Date(now - 7 * 3600_000).toISOString() },
    now,
    scoutAgentCount: 1,
  });
  assert.equal(busy.nextScanAt, now);
  assert.equal(busy.running, 1);
  assert.equal(busy.blockedReason, 'scout_parallel');
});

runCase('record/accept/reject proposals; only scoutAutoCreate creates a todo', async () => {
  const { cwd, dataDir } = freshWorkspace('crud');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });

  const recorded = await recordScoutFindings(cwd, [
    { title: 'Fix red test', category: 'bug', rationale: 'test fails', files: ['a.js'] },
    { title: 'Add docs', category: 'documentation' },
  ], { dataDir });
  assert.equal(recorded.added, 2);
  assert.equal(recorded.findings.length, 2);

  const listed = await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'list' });
  assert.equal(listed.findings.length, 2);
  assert.equal(listed.findings.every((finding) => finding.status === 'pending'), true);

  const bug = listed.findings.find((finding) => finding.category === 'bug');
  const docs = listed.findings.find((finding) => finding.category === 'documentation');
  const accepted = await acceptScoutFindings(cwd, [bug.id], { dataDir });
  assert.equal(accepted.changed, 1);
  assert.equal(accepted.createdTodos.length, 0, 'autoCreate defaults to false');
  const rejected = await rejectScoutFindings(cwd, [docs.id], { dataDir });
  assert.equal(rejected.changed, 1);
  const after = await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'list' });
  assert.equal(after.findings.find((finding) => finding.id === bug.id).status, 'accepted');
  assert.equal(after.findings.find((finding) => finding.id === docs.id).status, 'rejected');

  // Enable autoCreate (upsert replaces the whole policy object, so re-state
  // scoutEnabled) and record a fresh finding: record itself already authorizes
  // capture, so the finding lands `accepted` and an idea todo appears without a
  // separate accept call.
  upsertWorkspaceWatcher(cwd, {
    policy: { scoutEnabled: true, scoutAutoCreate: true },
  }, { dataDir });
  await recordScoutFindings(cwd, [{ title: 'Auto create me', category: 'opportunity' }], { dataDir });
  const auto = await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'list' });
  const target = auto.findings.find((finding) => finding.title === 'Auto create me');
  assert.ok(target);
  assert.equal(target.status, 'accepted', 'record auto-accepts when scoutAutoCreate is on');

  const todoDoc = loadTodosData(dataDir, cwd);
  assert.equal(todoDoc.items.length, 1, 'auto-create produced exactly one todo');
  const created = todoDoc.items.find((item) => item.title === '[Scout] Auto create me');
  assert.ok(created, 'auto-created todo exists');
  assert.equal(created.status, 'idea');
  assert.match(created.title, /Auto create me/);
  assert.match(created.plan.markdown, /\(no rationale\)/);
  assert.match(created.plan.markdown, new RegExp(target.id));
  assert.equal(created.plan.approvedAt, undefined);

  // Accepting the already-accepted finding is idempotent: no state change and
  // no duplicate todo.
  const autoAccepted = await acceptScoutFindings(cwd, [target.id], { dataDir });
  assert.equal(autoAccepted.changed, 0);
  assert.equal(autoAccepted.createdTodos.length, 0);
  assert.equal(loadTodosData(dataDir, cwd).items.length, 1);

  // A replayed create must not call updateTodo, so a human-edited plan survives CAS retry.
  // Record the finding with autoCreate off so it stays pending for the explicit accept.
  upsertWorkspaceWatcher(cwd, {
    policy: { scoutEnabled: true, scoutAutoCreate: false },
  }, { dataDir });
  await recordScoutFindings(cwd, [{ title: 'Replay me', category: 'bug', rationale: 'keep the human plan' }], { dataDir });
  const replayList = await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'list' });
  const replayTarget = replayList.findings.find((finding) => finding.title === 'Replay me');
  assert.ok(replayTarget);
  assert.equal(replayTarget.status, 'pending');
  upsertWorkspaceWatcher(cwd, {
    policy: { scoutEnabled: true, scoutAutoCreate: true },
  }, { dataDir });
  let planWrites = 0;
  const replayed = await acceptScoutFindings(cwd, [replayTarget.id], {
    dataDir,
    deps: {
      addTodo: () => ({ replayed: true, item: { id: 'already-there', title: '[Scout] Replay me' } }),
      updateTodo: () => { planWrites += 1; },
    },
  });
  assert.equal(replayed.changed, 1);
  assert.equal(planWrites, 0);

  const reReject = await rejectScoutFindings(cwd, [bug.id], { dataDir });
  assert.equal(reReject.changed, 0, 'terminal findings cannot be re-resolved');
});

/* -------------------------------------------------------------------- scan */

runCase('runWorkspaceWatcherScout stamps its own schedule and never touches cycles', async () => {
  const { cwd, dataDir } = freshWorkspace('scan');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true, scoutIntervalHours: 6 } }, { dataDir });

  // The daily scan budget is keyed by UTC day, so anchor every scan inside one
  // and the same day. A wall-clock `Date.now()` would make this case fail
  // whenever the suite runs within `scoutIntervalHours` of UTC midnight.
  const base = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3600_000;

  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    now: base,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({ started: true, findings: [{ title: 'New bug', category: 'bug' }] }),
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, true);
  assert.equal(result.added, 1);

  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.ok(row.lastScoutAt);
  assert.equal(row.scoutScans.count, 1);
  // Scout must not consume the cycle budget or the cycle slots.
  assert.equal(row.cycles.count, 0);
  assert.deepEqual(row.activeCycles, []);
  assert.equal(row.pendingScoutFindings.length, 1);

  // The interval blocks an immediate second scan.
  const second = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    now: base + 60_000,
    deps: { execGit: scopedGit, runScout: async () => ({ started: true, findings: [] }) },
  });
  assert.equal(second.scanned, false);
  assert.equal(second.reason, 'scan_interval');

  const forced = await runWorkspaceWatcherScoutNow({
    workspaceFolder: cwd,
    dataDir,
    now: base + 120_000,
    deps: { execGit: scopedGit, runScout: async () => ({ started: true, findings: [] }) },
  });
  assert.equal(forced.scanned, true, 'manual run bypasses scan_interval');

  // Re-running after the interval dedupes an already-pending proposal.
  const later = base + 7 * 3600_000;
  const third = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    now: later,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({ started: true, findings: [{ title: 'New bug', category: 'bug' }] }),
    },
  });
  assert.equal(third.scanned, true);
  assert.equal(third.added, 0);
  const rowAfter = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(rowAfter.pendingScoutFindings.length, 1);
  assert.equal(rowAfter.scoutScans.count, 3);
});

runCase('runWorkspaceWatcherScout rolls back its stamp when the scan throws', async () => {
  const { cwd, dataDir } = freshWorkspace('rollback');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  const before = getWorkspaceWatcher(cwd, { dataDir }).scoutScans;
  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      runScout: async () => {
        throw new Error('model exploded');
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'scout_failed');
  const after = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(after.lastScoutAt, '');
  assert.deepEqual(after.scoutScans, before);
});

runCase('runWorkspaceWatcherScoutPass scans only opted-in observe/autopilot rows', async () => {
  const { cwd: cwdA, dataDir } = freshWorkspace('pass-a');
  const { cwd: cwdB } = freshWorkspace('pass-b');
  const { cwd: cwdC } = freshWorkspace('pass-c');
  upsertWorkspaceWatcher(cwdA, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  upsertWorkspaceWatcher(cwdB, { mode: 'observe', policy: { scoutEnabled: false } }, { dataDir });
  upsertWorkspaceWatcher(cwdC, { mode: 'off', policy: { scoutEnabled: true } }, { dataDir });

  const result = await runWorkspaceWatcherScoutPass({
    dataDir,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({ started: true, findings: [{ title: 'Pass finding', category: 'bug' }] }),
    },
  });
  assert.equal(result.scanned, 1, 'only the opted-in observe row is scanned');
  assert.equal(result.started, 1);
  assert.equal(result.skipped, 0);
  assert.equal(getWorkspaceWatcher(cwdA, { dataDir }).pendingScoutFindings.length, 1);
  assert.equal(getWorkspaceWatcher(cwdB, { dataDir }).pendingScoutFindings.length, 0);
  assert.equal(getWorkspaceWatcher(cwdC, { dataDir }).pendingScoutFindings.length, 0);
});

runCase('runWorkspaceWatcherScout starts a running scan when mode is autopilot too', async () => {
  const { cwd, dataDir } = freshWorkspace('autopilot');
  upsertWorkspaceWatcher(cwd, { mode: 'autopilot', policy: { scoutEnabled: true } }, { dataDir });
  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: { execGit: scopedGit, runScout: async () => ({ started: true, findings: [] }) },
  });
  assert.equal(result.scanned, true);
});

runCase('runWorkspaceWatcherScout parses findings from a returned text block', async () => {
  const { cwd, dataDir } = freshWorkspace('text');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({
        started: true,
        text: 'Done.\n```json\n[{"title":"From text","category":"security","files":["s.js"]}]\n```',
      }),
    },
  });
  assert.equal(result.scanned, true);
  assert.equal(result.added, 1);
  const findings = getWorkspaceWatcher(cwd, { dataDir }).pendingScoutFindings;
  assert.equal(findings[0].title, 'From text');
  assert.equal(findings[0].category, 'security');
});

/* ------------------------------------------------------------------- route */

runCase('REST /api/workspace-watcher/scout lists, submits and resolves', async () => {
  const { cwd, dataDir } = freshWorkspace('route');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  /** @type {Map<string, Function>} */
  const handlers = new Map();
  const app = {
    get(p, fn) { handlers.set(`GET ${p}`, fn); },
    post(p, fn) { handlers.set(`POST ${p}`, fn); },
    put(p, fn) { handlers.set(`PUT ${p}`, fn); },
    patch(p, fn) { handlers.set(`PATCH ${p}`, fn); },
    delete(p, fn) { handlers.set(`DELETE ${p}`, fn); },
  };
  registerWorkspaceWatcherRoutes(app, { dataDir, getCurrentCwd: () => cwd });
  const invoke = (method, urlPath, req = {}) => new Promise((resolve) => {
    const fn = handlers.get(`${method} ${urlPath}`);
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    fn({ params: {}, body: {}, ...req, query: { workspaceFolder: cwd, ...(req.query || {}) } }, res);
  });

  const submitted = await invoke('POST', '/api/workspace-watcher/scout', {
    body: { action: 'submit', findings: [{ title: 'Route finding', category: 'security', files: ['s.js'] }] },
  });
  assert.equal(submitted.status, 403);

  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-test',
      chatId: 'chat-test',
      startedAt: new Date().toISOString(),
      expiresAt,
      submitToken: 'token-test',
    },
  }), { dataDir });
  const authorized = await runWorkspaceWatcherScoutAction({
    dataDir,
    workspaceFolder: cwd,
    action: 'submit',
    sourceChatId: 'chat-test',
    scanId: 'scan-test',
    scoutSubmitToken: 'token-test',
    findings: [{ title: 'Route finding', category: 'security', files: ['s.js'] }],
  });
  assert.equal(authorized.added, 1);

  const listed = await invoke('GET', '/api/workspace-watcher/scout', { query: {} });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.findings.length, 1);
  const id = listed.body.findings[0].id;

  const accepted = await invoke('POST', '/api/workspace-watcher/scout', {
    body: { action: 'accept', ids: [id] },
  });
  assert.equal(accepted.body.changed, 1);
  assert.equal(accepted.body.findings.find((finding) => finding.id === id).status, 'accepted');

  const badAction = await invoke('POST', '/api/workspace-watcher/scout', {
    body: { action: 'explode' },
  });
  assert.equal(badAction.status, 400);
});

runCase('submit strips caller-owned ids and rejects duplicate smuggled ids', async () => {
  const { cwd, dataDir } = freshWorkspace('sanitize');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-s',
      chatId: 'chat-s',
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      submitToken: 'tok-s',
    },
  }), { dataDir });
  const smuggledId = '00000000-0000-4000-8000-000000000001';
  await submitScoutFindings(cwd, {
    dataDir,
    findings: [{
      id: smuggledId,
      todoId: 'evil',
      createdAt: '1970-01-01T00:00:00.000Z',
      title: 'Sanitized finding',
      category: 'bug',
      source: { scanner: 'evil' },
    }],
    sourceChatId: 'chat-s',
    scanId: 'scan-s',
    scoutSubmitToken: 'tok-s',
  });
  const row = getWorkspaceWatcher(cwd, { dataDir });
  const finding = row.pendingScoutFindings.find((item) => item.title === 'Sanitized finding');
  assert.ok(finding);
  assert.notEqual(finding.id, smuggledId);
  assert.equal(finding.status, 'pending');
  assert.equal(finding.todoId, undefined);
  assert.equal(finding.source, undefined);

  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-s2',
      chatId: 'chat-s',
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      submitToken: 'tok-s2',
    },
  }), { dataDir });
  const second = await submitScoutFindings(cwd, {
    dataDir,
    findings: [{
      id: finding.id,
      title: 'Sanitized finding',
      category: 'bug',
    }],
    sourceChatId: 'chat-s',
    scanId: 'scan-s2',
    scoutSubmitToken: 'tok-s2',
  });
  assert.equal(second.added, 0);
  const after = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(after.pendingScoutFindings.filter((item) => item.title === 'Sanitized finding').length, 1);
});

runCase('active Scout scan expires and cannot submit afterward', async () => {
  const { cwd, dataDir } = freshWorkspace('expire');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-exp',
      chatId: 'chat-exp',
      startedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now - 1).toISOString(),
      submitToken: 'tok-exp',
    },
  }), { dataDir });
  assert.equal(expireStaleActiveScoutScan(cwd, { dataDir, now }), true);
  await assert.rejects(
    async () => await submitScoutFindings(cwd, {
      dataDir,
      now,
      findings: [{ title: 'Late', category: 'bug' }],
      sourceChatId: 'chat-exp',
      scanId: 'scan-exp',
      scoutSubmitToken: 'tok-exp',
    }),
    /No active Scout scan/,
  );
});

runCase('runWorkspaceWatcherScout marks scan uncertain when startChatRun throws after launchIssued', async () => {
  // Finding 2: a throw after markScoutScanLaunchIssued is NOT proof the run
  // was refused — the handoff may have happened. The slot must stay occupied
  // and the scan must be marked `uncertain`, not cleared.
  const { cwd, dataDir } = freshWorkspace('run-fail');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      resolveWorkspaceWatcherOrchestrator: async () => ({
        ok: true,
        harness: 'test',
        model: 'test-model',
      }),
      addChat: () => ({ id: 'chat-run-fail' }),
      startChatRun: async () => {
        throw new Error('run boom');
      },
    },
  });
  const active = getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan;
  assert.notEqual(active.scanId, '', 'slot must remain occupied (uncertain)');
  assert.equal(active.status, 'uncertain', 'scan is uncertain, not cleared');
});

runCase('runWorkspaceWatcherScoutAction validates action and ids', async () => {
  const { cwd, dataDir } = freshWorkspace('validate');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  await assert.rejects(
    async () => await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'nope' }),
    /action must be one of/,
  );
  await assert.rejects(
    async () => await runWorkspaceWatcherScoutAction({ dataDir, workspaceFolder: cwd, action: 'accept', ids: [] }),
    /ids is required/,
  );
});

/* ------------------------------------------- Finding 1: prior review text  */

function makeWatcherApp(dataDir, cwd) {
  /** @type {Map<string, Function>} */
  const handlers = new Map();
  const app = {
    get(p, fn) { handlers.set(`GET ${p}`, fn); },
    post(p, fn) { handlers.set(`POST ${p}`, fn); },
    put(p, fn) { handlers.set(`PUT ${p}`, fn); },
    patch(p, fn) { handlers.set(`PATCH ${p}`, fn); },
    delete(p, fn) { handlers.set(`DELETE ${p}`, fn); },
  };
  registerWorkspaceWatcherRoutes(app, { dataDir, getCurrentCwd: () => cwd });
  const invoke = (method, urlPath, req = {}) => new Promise((resolve) => {
    const fn = handlers.get(`${method} ${urlPath}`);
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    fn({ params: {}, body: {}, ...req, query: { workspaceFolder: cwd, ...(req.query || {}) } }, res);
  });
  return { invoke };
}

runCase('review finding text recorded via REST is persisted and dedupes a Scout proposal', async () => {
  const { cwd, dataDir } = freshWorkspace('prior-review');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  const todo = addTodo(dataDir, cwd, { title: 'Flaky auth login', status: 'doing' }).item;
  const { invoke } = makeWatcherApp(dataDir, cwd);

  // The orchestrator records the real review finding (hash + summary text).
  const rec = await invoke('POST', '/api/workspace-watcher/findings', {
    body: {
      hash: 'find-xyz',
      todoId: todo.id,
      findings_text: 'Flaky auth login: test intermittently fails on token refresh',
    },
  });
  assert.equal(rec.status, 200);
  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(row.findings.byTodo[todo.id].hash, 'find-xyz');
  // The summary must be persisted (Finding 1: text was dropped before).
  assert.match(row.findings.byTodo[todo.id].summary || '', /intermittently fails on token refresh/);

  // Signals fed to Scout carry the summary — no manually preconstructed array.
  const signals = await collectScoutSignals({ workspaceFolder: cwd, dataDir, watcher: row }, { execGit: scopedGit });
  const prior = signals.priorFindings.find((r) => r.todoId === todo.id);
  assert.ok(prior, 'prior finding references the reviewed todo');
  assert.match(prior.summary, /intermittently fails/);

  // A Scout re-proposal that overlaps only the recorded review SUMMARY (not the
  // todo title, not an existing todo) is dropped as a prior review — proving the
  // persisted text, not just the hash, now feeds Scout dedupe.
  const recorded = await recordScoutFindings(cwd, [
    { title: 'Test intermittently fails on token refresh', category: 'bug', files: ['auth.js'] },
  ], { dataDir });
  assert.equal(recorded.added, 0, 'same finding as a prior review is deduped');
  assert.equal(recorded.dropped[0].reason, 'prior_review');
});

/* ------------------------------- Finding 2/6: chat + active-scan cleanup    */

runCase('defaultStartScoutJob keeps slot occupied and does NOT delete the chat when startChatRun throws', async () => {
  // Finding 2: after launchIssued the handoff may have happened, so the chat
  // must NOT be deleted and the slot must remain as `uncertain`.
  const { cwd, dataDir } = freshWorkspace('orphan-chat');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  /** @type {string[]} */
  const deleted = [];
  await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      resolveWorkspaceWatcherOrchestrator: async () => ({ ok: true, harness: 'test', model: 'test-model' }),
      addChat: () => ({ id: 'orphan-chat-1' }),
      startChatRun: async () => { throw new Error('boom'); },
      deleteScoutChat: (id) => { deleted.push(id); },
    },
  });
  assert.deepEqual(deleted, [], 'uncertain scan: chat must NOT be deleted');
  const active = getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan;
  assert.notEqual(active.scanId, '', 'slot must remain occupied');
  assert.equal(active.status, 'uncertain', 'scan is uncertain');
});

runCase('defaultStartScoutJob sends the full prompt but shows a one-line chat label', async () => {
  const { cwd, dataDir } = freshWorkspace('short-display');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  /** @type {Record<string, any>[]} */
  const runs = [];
  await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      resolveWorkspaceWatcherOrchestrator: async () => ({ ok: true, harness: 'test', model: 'test-model' }),
      addChat: () => ({ id: 'short-display-chat' }),
      startChatRun: async (input) => { runs.push(input); return { runId: 'r1' }; },
    },
  });
  assert.equal(runs.length, 1);
  assert.match(runs[0].prompt, /You are the Workspace Scout/);
  assert.match(runs[0].displayText, /^Workspace Scout scan: /);
  assert.doesNotMatch(runs[0].displayText, /\n|Submit token|submit_token/, 'label is one line without credentials');
  assert.ok(runs[0].displayText.length < 200, 'label stays short');
  const active = getWorkspaceWatcher(cwd, { dataDir }).activeScoutScans;
  const scans = Array.isArray(active) ? active : [active];
  assert.ok(scans.some((scan) => scan.runId === 'r1'), 'the executor run id is stored for reconciliation');
});

runCase('buildScoutDisplayText summarizes profile, scope size and scan id', () => {
  const text = scout.buildScoutDisplayText(
    { id: 'scout-general', name: 'General', revision: 4 },
    { scanId: '446582a3-3569-469a', matchedFiles: ['a.js', 'b.js'], maxFindings: 10 },
  );
  assert.equal(text, 'Workspace Scout scan: General (scout-general@4) · 2 files in scope · max 10 findings · scan 446582a3');
});

runCase('runWorkspaceWatcherScout clears the active scan when the runner throws after setting it', async () => {
  const { cwd, dataDir } = freshWorkspace('outer-clear');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  const before = getWorkspaceWatcher(cwd, { dataDir }).scoutScans;
  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      runScout: async ({ scanId }) => {
        mutateWorkspaceWatcherRow(cwd, () => ({
          activeScoutScan: {
            scanId,
            chatId: 'live-chat',
            startedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            submitToken: 'tok',
          },
        }), { dataDir });
        throw new Error('runner exploded after setting the scan');
      },
    },
  });
  assert.equal(result.reason, 'scout_failed');
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, '', 'stale token cleared');
  assert.deepEqual(getWorkspaceWatcher(cwd, { dataDir }).scoutScans, before, 'stamp rolled back');
});

runCase('an accepted async scan keeps its active credentials and consumes the stamp', async () => {
  const { cwd, dataDir } = freshWorkspace('accepted-keep');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  const result = await runWorkspaceWatcherScout({
    workspaceFolder: cwd,
    dataDir,
    deps: {
      execGit: scopedGit,
      runScout: async ({ scanId }) => {
        mutateWorkspaceWatcherRow(cwd, () => ({
          activeScoutScan: {
            scanId,
            chatId: 'live-chat',
            startedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            submitToken: 'tok',
          },
        }), { dataDir });
        // The runner accepted the run and returns with no inline findings: the
        // live Scout chat will submit later, so its credentials must persist.
        return { started: true, chatId: 'live-chat', runId: 'run-1' };
      },
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.scanned, true);
  const row = getWorkspaceWatcher(cwd, { dataDir });
  assert.equal(row.activeScoutScan.scanId, result.scanId, 'a running scout keeps its credentials');
  assert.equal(row.scoutScans.count, 1, 'the schedule slot is consumed');
});

runCase('clearActiveScoutScanIfScanId never clears a successor scan', () => {
  const { cwd, dataDir } = freshWorkspace('scan-match');
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-A',
      chatId: 'chat-A',
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      submitToken: 'tok-A',
    },
  }), { dataDir });
  scout.clearActiveScoutScanIfScanId(cwd, 'scan-B', { dataDir });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, 'scan-A');
  scout.clearActiveScoutScanIfScanId(cwd, 'scan-A', { dataDir });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, '');
});

/* ----------------------------------------- Finding 3: bounded test probe    */

runCase('test probe is OFF by default: no exec, unavailable marker surfaced', async () => {
  const { cwd, dataDir } = freshWorkspace('probe-off');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  let execCalls = 0;
  const signals = await collectScoutSignals(
    { workspaceFolder: cwd, dataDir, watcher: getWorkspaceWatcher(cwd, { dataDir }) },
    { execGit: scopedGit, execTestProbe: () => { execCalls += 1; return 'should not run'; } },
  );
  assert.equal(execCalls, 0, 'no probe runs unless policy enables it');
  assert.match(signals.failingTests, /unavailable/i);
});

runCase('enabled bounded probe runs argv (no shell) with the probe timeout', async () => {
  const { cwd, dataDir } = freshWorkspace('probe-on');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true, scoutTestProbe: true, scoutTestCommand: ['node', 'scripts/run-unit-tests.mjs'] } }, { dataDir });
  const seen = {};
  const signals = await collectScoutSignals(
    { workspaceFolder: cwd, dataDir, watcher: getWorkspaceWatcher(cwd, { dataDir }) },
    {
      execGit: scopedGit,
      execTestProbe: (argv, opts) => {
        seen.argv = argv;
        seen.timeout = opts && opts.timeout;
        return 'FAIL: expected 1 to be 2\n1 test failed';
      },
    },
  );
  assert.deepEqual(seen.argv, ['node', 'scripts/run-unit-tests.mjs']);
  assert.equal(seen.timeout, scout.WORKSPACE_SCOUT_TEST_PROBE_TIMEOUT_MS);
  assert.match(signals.failingTests, /FAIL: expected 1 to be 2/);
});

runCase('probe rejects a shell string command and reports misconfiguration without executing', async () => {
  const { cwd, dataDir } = freshWorkspace('probe-shell');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true, scoutTestProbe: true, scoutTestCommand: 'npm test && rm -rf /' } }, { dataDir });
  let execCalls = 0;
  const signals = await collectScoutSignals(
    { workspaceFolder: cwd, dataDir, watcher: getWorkspaceWatcher(cwd, { dataDir }) },
    { execGit: scopedGit, execTestProbe: () => { execCalls += 1; return 'ran'; } },
  );
  assert.equal(execCalls, 0, 'an unsafe non-argv command never executes');
  assert.match(signals.failingTests, /misconfigured|unavailable/i);
});

/* ------------------------------- Finding 4: submit credentials in prompt    */

runCase('Scout prompt recommended submit example carries scan_id + submit_token', () => {
  const prompt = buildScoutPrompt({
    workspaceFolder: '/tmp/ws',
    scanId: 'scan-abc',
    submitToken: 'tok-abc',
    signals: {},
  });
  assert.match(prompt, /scan_id:\s*"scan-abc"/);
  assert.match(prompt, /submit_token:\s*"tok-abc"/);
});

runCase('submit succeeds with the recommended credentials from the active scout chat', async () => {
  const { cwd, dataDir } = freshWorkspace('recommended-submit');
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-r',
      chatId: 'chat-r',
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      submitToken: 'tok-r',
    },
  }), { dataDir });
  const res = await runWorkspaceWatcherScoutAction({
    dataDir,
    workspaceFolder: cwd,
    action: 'submit',
    sourceChatId: 'chat-r',
    scanId: 'scan-r',
    scoutSubmitToken: 'tok-r',
    findings: [{ title: 'Recommended shape', category: 'bug', files: ['a.js'] }],
  });
  assert.equal(res.added, 1);
});

/* ----------------------- Idle Scout chat archive sweep (Finding: liveness) -- */

/**
 * Build a chat row for the injected store without touching the real chat file.
 * @param {object} over
 */
function scoutChat(over) {
  return {
    id: 'c',
    title: '[Scout] ws',
    workspaceFolder: '/tmp/ws',
    pickPurpose: 'scout',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

runCase('archive sweep leaves a live-run scout submit alone (submit never archives)', async () => {
  const { cwd, dataDir } = freshWorkspace('archive-submit-live');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const chatId = 'scout-submit-live';
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true } }, { dataDir });
  // A real chat in the isolated store, just like defaultStartScoutJob creates it.
  const created = await addChatAsync('scan-live', '[Scout] live', null, cwd, undefined, {
    id: chatId, agentTransport: 'test', sdkMode: 'agent', pickPurpose: 'scout',
  });
  const liveId = created?.id || chatId;
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-live',
      chatId: liveId,
      startedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString(),
      submitToken: 'tok-live',
    },
  }), { dataDir });
  await submitScoutFindings(cwd, {
    dataDir,
    now,
    findings: [{ title: 'Fresh finding', category: 'bug' }],
    sourceChatId: liveId,
    scanId: 'scan-live',
    scoutSubmitToken: 'tok-live',
  });
  const stored = (await loadChatsAsync()).find((c) => c.id === liveId);
  assert.ok(stored, 'the scout chat still exists after submit');
  assert.notEqual(stored.archived, true);
  assert.ok(!stored.archivedAt, 'submit clears credentials but never archives the live chat');
});

runCase('heartbeat pass clears an expired scan AND archives only past-grace idle scout chats', async () => {
  const { cwd, dataDir } = freshWorkspace('archive-pass');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  // scoutIntervalHours with a fresh lastScoutAt denies the run, so the ONLY
  // thing that can clear the expired scan inside the pass is the expire wiring.
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true, scoutIntervalHours: 6 } }, { dataDir });
  mutateWorkspaceWatcherRow(cwd, () => ({
    lastScoutAt: new Date(now).toISOString(),
    activeScoutScan: {
      scanId: 'scan-pass',
      chatId: 'scout-old',
      startedAt: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now - 1).toISOString(),
      submitToken: 'tok-pass',
    },
  }), { dataDir });
  const archivedIds = [];
  const result = await runWorkspaceWatcherScoutPass({
    dataDir,
    now,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({ started: true, findings: [] }),
      scoutArchive: {
        loadChats: () => [
          scoutChat({ id: 'scout-old', workspaceFolder: cwd, updatedAt: new Date(now - 16 * 60_000).toISOString() }),
          scoutChat({ id: 'scout-fresh', workspaceFolder: cwd, updatedAt: new Date(now - 60_000).toISOString() }),
        ],
        updateChat: (id) => { archivedIds.push(id); },
        listDelegationsForController: () => [],
        isChatRunConfirmedIdle: () => true,
        isDelegationSlotOccupied: () => false,
      },
    },
  });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, '', 'expired active scan cleared by the pass');
  assert.equal(result.scanned, 1);
  assert.equal(result.started, 0, 'interval blocks a fresh scan; expire cleared the row');
  assert.deepEqual(result.archived, ['scout-old'], 'only the past-grace idle chat is archived');
  assert.deepEqual(archivedIds, ['scout-old']);
});

runCase('scout pass sweeps closed-cycle families past the grace and leaves pinned / in-grace / live ones', async () => {
  const { cwd, dataDir } = freshWorkspace('sweep-cycle-pass');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - 20 * 60_000).toISOString();
  const graceAt = new Date(now - 60_000).toISOString();
  // scoutIntervalHours + a fresh lastScoutAt deny the scan, so the pass only
  // does housekeeping. The expired active scan must be cleared BEFORE the sweep
  // and must not stop it; the live cycle chat stays even with an old updatedAt.
  upsertWorkspaceWatcher(cwd, { mode: 'observe', policy: { scoutEnabled: true, scoutIntervalHours: 6 } }, { dataDir });
  mutateWorkspaceWatcherRow(cwd, () => ({
    lastScoutAt: new Date(now).toISOString(),
    activeScoutScan: {
      scanId: 'scan-sweep',
      chatId: 'scout-old',
      startedAt: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now - 1).toISOString(),
      submitToken: 'tok-sweep',
    },
    activeCycle: { cycleId: 'c-live', chatId: 'sweep-live', todoIds: ['t-live'], startedAt: oldAt, phase: 'running' },
    cycleChats: [
      { id: 'sweep-old', cycleId: 'c1', at: oldAt, outcome: 'success' },
      { id: 'sweep-pinned', cycleId: 'c2', at: oldAt, outcome: 'success' },
      { id: 'sweep-grace', cycleId: 'c3', at: graceAt, outcome: 'success' },
      { id: 'sweep-live', cycleId: 'c-live', at: oldAt, outcome: 'success' },
    ],
  }), { dataDir });

  const archived = [];
  const archiveDeps = {
    loadChats: () => [
      { id: 'sweep-old', workspaceFolder: cwd, updatedAt: oldAt },
      { id: 'sweep-old-child', workspaceFolder: cwd, updatedAt: oldAt, pickPurpose: 'implement' },
      { id: 'sweep-pinned', workspaceFolder: cwd, updatedAt: oldAt, watcherPinned: true },
      { id: 'sweep-grace', workspaceFolder: cwd, updatedAt: graceAt },
      { id: 'sweep-live', workspaceFolder: cwd, updatedAt: oldAt },
    ],
    updateChat: (id) => { archived.push(String(id)); },
    listDelegationsForController: (parentId) => (parentId === 'sweep-old'
      ? [{ parentChatId: 'sweep-old', childChatId: 'sweep-old-child', status: 'completed' }]
      : []),
    isChatRunConfirmedIdle: () => true,
    isDelegationSlotOccupied: () => false,
    hasActiveWorkspaceWatcherCycleChildren: () => false,
  };
  const result = await runWorkspaceWatcherScoutPass({
    dataDir,
    now,
    deps: {
      execGit: scopedGit,
      runScout: async () => ({ started: true, findings: [] }),
      scoutArchive: archiveDeps,
      orchestratorArchive: archiveDeps,
    },
  });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, '', 'expired scan cleared before the sweep');
  assert.deepEqual(
    result.archived,
    ['sweep-old-child', 'sweep-old'],
    'the closed-cycle family past the grace is swept on the scout heartbeat',
  );
  assert.deepEqual(archived, ['sweep-old-child', 'sweep-old']);
  assert.ok(!result.archived.includes('sweep-pinned'), 'a pinned closed-cycle chat stays');
  assert.ok(!result.archived.includes('sweep-grace'), 'a closed-cycle chat inside the grace stays');
  assert.ok(!result.archived.includes('sweep-live'), 'a chat with a live cycle slot stays');
});

runCase('archive sweep keeps pinned, non-idle, unknown and human [Scout]-titled chats', async () => {
  const { cwd } = freshWorkspace('archive-keep');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - scout.WORKSPACE_SCOUT_ARCHIVE_GRACE_MS - 1000).toISOString();
  const freshAt = new Date(now - 60_000).toISOString();
  const chats = [
    scoutChat({ id: 'pinned', workspaceFolder: cwd, updatedAt: oldAt, watcherPinned: true }),
    scoutChat({ id: 'within-grace', workspaceFolder: cwd, updatedAt: freshAt }),
    scoutChat({ id: 'not-idle', workspaceFolder: cwd, updatedAt: oldAt }),
    scoutChat({ id: 'human', workspaceFolder: cwd, updatedAt: oldAt, title: '[Scout] looks like one', pickPurpose: undefined }),
    scoutChat({ id: 'archivable', workspaceFolder: cwd, updatedAt: oldAt }),
    scoutChat({ id: 'other-workspace', workspaceFolder: '/tmp/not-this', updatedAt: oldAt }),
  ];
  const archived = [];
  const out = await scout.archiveIdleScoutChats(cwd, {
    now,
    deps: {
      loadChats: () => chats,
      updateChat: (id) => { archived.push(id); },
      listDelegationsForController: () => [],
      // Idle-true for every candidate except not-idle so pin/grace/folder gates are tested directly.
      isChatRunConfirmedIdle: ({ chatId }) => chatId !== 'not-idle',
      isDelegationSlotOccupied: () => false,
    },
  });
  assert.deepEqual(out.archived, ['archivable'], 'only the fully eligible scout chat is archived');
  assert.deepEqual(archived, ['archivable']);
  assert.ok(out.skipped >= 3, 'pinned, within-grace and not-idle scout candidates increment skipped');
});

runCase('archive sweep skips scout parent when delegation list read fails', async () => {
  const { cwd } = freshWorkspace('archive-deleg-fail');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - scout.WORKSPACE_SCOUT_ARCHIVE_GRACE_MS - 1000).toISOString();
  const parent = scoutChat({ id: 'parent-deleg', workspaceFolder: cwd, updatedAt: oldAt });
  const archived = [];
  const out = await scout.archiveIdleScoutChats(cwd, {
    now,
    deps: {
      loadChats: () => [parent],
      updateChat: (id) => { archived.push(id); },
      listDelegationsForController: () => { throw new Error('delegation store unavailable'); },
      isChatRunConfirmedIdle: () => true,
      isDelegationSlotOccupied: () => false,
    },
  });
  assert.deepEqual(out.archived, [], 'fail-closed delegation read blocks archive');
  assert.equal(archived.length, 0);
  assert.equal(out.skipped, 1);
});

runCase('boot reconcile clears expired activeScoutScan before archive sweep', async () => {
  const { cwd, dataDir } = freshWorkspace('boot-expire-scout');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  upsertWorkspaceWatcher(cwd, { mode: 'observe' }, { dataDir });
  mutateWorkspaceWatcherRow(cwd, () => ({
    activeScoutScan: {
      scanId: 'scan-boot-expire',
      chatId: 'scout-boot',
      startedAt: new Date(now - 120_000).toISOString(),
      expiresAt: new Date(now - 1).toISOString(),
      submitToken: 'tok-boot',
    },
  }), { dataDir });
  await reconcileWorkspaceWatchersOnBoot({
    dataDir,
    now,
    probeChatRunLiveness: () => ({ known: true, busy: false, reason: 'idle' }),
    scoutArchiveDeps: {
      loadChats: () => [],
      updateChat: () => {},
      listDelegationsForController: () => [],
      isChatRunConfirmedIdle: () => true,
      isDelegationSlotOccupied: () => false,
    },
  });
  assert.equal(getWorkspaceWatcher(cwd, { dataDir }).activeScoutScan.scanId, '', 'boot expires stale scan before sweep');
});

runCase('archive sweep keeps a scout child that holds a slot and refuses its parent', async () => {
  const { cwd } = freshWorkspace('archive-child');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - scout.WORKSPACE_SCOUT_ARCHIVE_GRACE_MS - 1000).toISOString();
  const parent = scoutChat({ id: 'parent', workspaceFolder: cwd, updatedAt: oldAt });
  const child = scoutChat({ id: 'child', workspaceFolder: cwd, updatedAt: oldAt, pickPurpose: 'review' });
  const archived = [];
  const deps = {
    loadChats: () => [parent, child],
    updateChat: (id) => { archived.push(id); },
    listDelegationsForController: (id) => (id === 'parent' ? [{ parentChatId: 'parent', childChatId: 'child', status: 'completed' }] : []),
    isChatRunConfirmedIdle: () => true,
  };
  // Child still occupies its delegation slot → both the child stays and the parent is refused.
  const held = await scout.archiveIdleScoutChats(cwd, { now, deps: { ...deps, isDelegationSlotOccupied: () => true } });
  assert.deepEqual(held.archived, [], 'a slot-holding child blocks the whole family');
  assert.equal(archived.length, 0);
  // Once the slot is freed, the child is archived before the parent.
  const freed = await scout.archiveIdleScoutChats(cwd, { now, deps: { ...deps, isDelegationSlotOccupied: () => false } });
  assert.deepEqual(freed.archived, ['child', 'parent'], 'children first, then the parent');
});

runCase('archive sweep repairs an archived Scout family with later children', async () => {
  const { cwd } = freshWorkspace('archive-scout-late-child');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - scout.WORKSPACE_SCOUT_ARCHIVE_GRACE_MS - 1000).toISOString();
  const parent = scoutChat({ id: 'late-scout', workspaceFolder: cwd, updatedAt: oldAt, archivedAt: oldAt });
  const child = scoutChat({
    id: 'late-scout-child', workspaceFolder: cwd, updatedAt: oldAt,
    pickPurpose: 'review', forkParentChatId: parent.id,
  });
  const archived = [];
  const out = await scout.archiveIdleScoutChats(cwd, {
    now,
    deps: {
      loadChats: () => [parent, child],
      updateChat: (id) => { archived.push(id); },
      listDelegationsForController: (id) => (id === parent.id ? [{ childChatId: child.id, status: 'completed' }] : []),
      isChatRunConfirmedIdle: () => true,
      isDelegationSlotOccupied: () => false,
    },
  });
  assert.deepEqual(out.archived, [child.id]);
  assert.deepEqual(archived, [child.id], 'the parent is not rewritten during family repair');
});

runCase('archive sweep refuses a parent whose fork descendant is still busy', async () => {
  const { cwd } = freshWorkspace('archive-fork');
  const now = Date.parse('2026-02-02T12:00:00.000Z');
  const oldAt = new Date(now - scout.WORKSPACE_SCOUT_ARCHIVE_GRACE_MS - 1000).toISOString();
  const parent = scoutChat({ id: 'fparent', workspaceFolder: cwd, updatedAt: oldAt });
  const fork = scoutChat({ id: 'ffork', workspaceFolder: cwd, updatedAt: oldAt, pickPurpose: 'implement', forkParentChatId: 'fparent' });
  const archived = [];
  const deps = {
    loadChats: () => [parent, fork],
    updateChat: (id) => { archived.push(id); },
    listDelegationsForController: () => [],
    isDelegationSlotOccupied: () => false,
  };
  const busy = await scout.archiveIdleScoutChats(cwd, { now, deps: { ...deps, isChatRunConfirmedIdle: ({ chatId }) => chatId === 'fparent' } });
  assert.deepEqual(busy.archived, [], 'a busy fork keeps the parent visible (store cascade would hide it)');
  const idle = await scout.archiveIdleScoutChats(cwd, { now, deps: { ...deps, isChatRunConfirmedIdle: () => true } });
  assert.deepEqual(idle.archived, ['ffork', 'fparent']);
});

runCase('runWorkspaceWatcherScout skips the snapshot for count-independent denials only', async () => {
  const base = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3600_000;
  const run = async (name, policyRow, scoutAgentCountFromSnapshot, extra = {}) => {
    const { cwd, dataDir } = freshWorkspace(name);
    upsertWorkspaceWatcher(cwd, policyRow, { dataDir });
    let snapshots = 0;
    const result = await runWorkspaceWatcherScout({
      workspaceFolder: cwd,
      dataDir,
      now: base,
      ...extra,
      deps: {
        execGit: scopedGit,
        snapshotWorkspaceWatcher: () => { snapshots += 1; return { scoutAgentCount: scoutAgentCountFromSnapshot }; },
      },
    });
    return { result, snapshots };
  };
  const off = await run('gate-off', { mode: 'observe', policy: { scoutEnabled: false } }, 5);
  assert.equal(off.result.reason, 'scout_disabled');
  assert.equal(off.snapshots, 0);
  const mode = await run('gate-mode', { mode: 'off', policy: { scoutEnabled: true } }, 5);
  assert.equal(mode.result.reason, 'mode_not_active');
  assert.equal(mode.snapshots, 0);
  const paused = await run('gate-paused', { mode: 'observe', paused: true, policy: { scoutEnabled: true } }, 5);
  assert.equal(paused.result.reason, 'paused');
  assert.equal(paused.snapshots, 0);
  // Interval denial is count-dependent: saturation must still win over it.
  const stamped = { mode: 'observe', lastScoutAt: new Date(base - 60_000).toISOString(), policy: { scoutEnabled: true, scoutIntervalHours: 6 } };
  const interval = await run('gate-interval', stamped, 0);
  assert.equal(interval.result.reason, 'scan_interval');
  assert.equal(interval.snapshots, 1);
  const saturated = await run('gate-parallel', stamped, 1);
  assert.equal(saturated.result.reason, 'scout_parallel');
  assert.equal(saturated.snapshots, 1);
});

for (const run of pending) await run();
removeIsolatedDataDir();
if (failed > 0) {
  console.error(`\n${failed} workspace scout test case(s) failed`);
  process.exit(1);
}
console.log('\nworkspace scout tests passed');

registerChatsBackendTeardown();
