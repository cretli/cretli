/**
 * Unified project model, stage 2: data migration legacy -> v2 (rules 1-7,
 * conflicts and `--map`, backup / journal / resume / rollback, startup hook, CLI).
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './helpers/temp-dir.js';
import { closeAllWorkspacesStores, readWorkspaceSettingsView, replaceWorkspaceSettings } from '../lib/persist/workspaces-store.js';
import { setWorkspacePolicy } from '../lib/browser/policy-store.js';
import { getProcessStartTime } from '../lib/delegation-owner-lock.js';
import { checkWorkspaceModelInvariants, isWorkspaceModelV2, listProjectsForFolder, WORKSPACE_MODEL_V2 } from '../lib/projects/workspace-model.js';
import {
  acquireMigrationLock,
  applyWorkspaceModelMigration,
  migrationLockPath,
  collectRegistryFolders,
  computeMigrationPlan,
  isCretliServerRunning,
  isForeignOwnerLive,
  MIGRATION_STEPS,
  planWorkspaceModelMigration,
  readJournal,
  readWorkspaceModelMigrationReport,
  rollbackWorkspaceModelMigration,
  runWorkspaceModelStartup,
} from '../lib/projects/migrate-workspace-model.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'scripts', 'migrate-projects-workspaces.mjs');

const WS_SHOP = 'cretli:ws:11111111-1111-4111-8111-111111111111';
const WS_BLOG = 'cretli:ws:22222222-2222-4222-8222-222222222222';
const WS_LIB = 'cretli:ws:33333333-3333-4333-8333-333333333333';
const NOW = '2026-12-04T12:00:00.000Z';

function env(id, hostId) {
  return { id, kind: 'production', label: 'Prod', hosts: [{ id: hostId, alias: hostId, hostname: `${hostId}.example` }] };
}

function project(id, workspaceFolders, hosts = [], extra = {}) {
  return {
    id, name: id, slug: id, notes: '', workspaceFolders, triggers: { urls: [], screens: [] },
    environments: hosts.map((hostId) => env(`env-${hostId}`, hostId)), createdAt: NOW, updatedAt: NOW, ...extra,
  };
}

/**
 * Fixture covering every rule without a conflict:
 * - WS_SHOP: p-shop (default /srv/shop), /srv/shop-docs (rule 6 -> context),
 *   /srv/shared (rule 1), a clone row with /srv/shop-feature (rule 5);
 *   p-shop also lists /srv/outside, a folder outside the registry (rule 7).
 * - WS_BLOG: p-blog lists /srv/blog, its default folder.
 * - WS_LIB: no project (rule 4: new empty project); also holds /srv/shared and
 *   /srv/blog, default in WS_BLOG and regular here (rule 3: WS_BLOG owns it).
 * - p-new lists only /srv/new, shared with no row (rule 2: new workspace).
 */
function baseSettings() {
  return {
    workspaces: [
      { id: WS_SHOP, kind: 'folders', label: 'Shop' },
      { id: WS_BLOG, kind: 'folders', label: 'Blog' },
      { id: WS_LIB, kind: 'folders', label: 'Lib' },
    ],
    workspaceSidebarConfig: {
      [WS_SHOP]: { folder: '/srv/shop', color: 'blue', icon: '🛒', folders: { '/srv/shop': {}, '/srv/shop-docs': {}, '/srv/shared': {} } },
      [`${WS_SHOP}#clone-feature`]: { folder: '/srv/shop-feature', folders: { '/srv/shop-feature': { enabled: true } } },
      [WS_BLOG]: { folder: '/srv/blog', folders: { '/srv/blog': {}, '/srv/shared': {} } },
      [WS_LIB]: { folder: '/srv/lib', label: 'Library', folders: { '/srv/lib': {}, '/srv/shared': {}, '/srv/blog': {} } },
    },
  };
}

function baseProjects() {
  return [
    project('p-shop', ['/srv/shop', '/srv/outside'], ['h-shop']),
    project('p-blog', ['/srv/blog'], ['h-blog']),
    project('p-new', ['/srv/new'], ['h-new']),
  ];
}

function counterIds() {
  let n = 0;
  return () => {
    n += 1;
    return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  };
}

/**
 * @param {{ settings?: any, projects?: any[] | null, policies?: Record<string, any> }} [opts]
 */
function makeDataDir(opts = {}) {
  const dir = makeTempDir('cretli-migrate-');
  const settings = opts.settings === undefined ? baseSettings() : opts.settings;
  if (settings) replaceWorkspaceSettings(dir, settings);
  const projects = opts.projects === undefined ? baseProjects() : opts.projects;
  if (projects) {
    fs.writeFileSync(path.join(dir, 'projects.json'),
      `${JSON.stringify({ version: 1, meta: { instanceId: '0123456789abcdef' }, projects }, null, 2)}\n`);
  }
  for (const [key, patch] of Object.entries(opts.policies || {})) setWorkspacePolicy(dir, key, patch);
  return dir;
}

function readProjects(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8'));
}

function hostsOf(projects, folder, ctx) {
  return new Set(listProjectsForFolder(projects, folder, ctx).flatMap((p) => p.environments.flatMap((e) => e.hosts.map((h) => h.id))));
}

/** Visibility contract: hosts after ⊆ hosts before ∪ grants, for every registry folder. */
function assertVisibilityContract(beforeProjects, beforeSettings, afterProjects, afterSettings, granted = {}) {
  const folders = collectRegistryFolders([beforeSettings, afterSettings], [beforeProjects]);
  assert.ok(folders.length > 0);
  for (const folder of folders) {
    const before = hostsOf(beforeProjects, folder, { v2: false });
    const after = hostsOf(afterProjects, folder, { v2: true, settings: afterSettings });
    for (const host of after) {
      assert.ok(before.has(host) || (granted[folder] || []).includes(host), `${folder} gained ${host}`);
    }
  }
}

const opts = () => ({ idFactory: counterIds(), now: NOW });

// ---------------------------------------------------------------- plan

test('dry run applies rules 1-7 on the fixture without conflicts', () => {
  const dir = makeDataDir({ policies: { [WS_BLOG]: { allowClaudeChrome: true } } });
  const plan = planWorkspaceModelMigration(dir, opts());
  assert.equal(plan.ok, true, JSON.stringify(plan.conflicts));
  const role = (ws, folder) => plan.report.roles.find((r) => r.workspaceId === ws && r.folder === folder)?.role;
  const pair = (id) => plan.report.pairs.find((p) => p.projectId === id);
  // Rule 2
  assert.equal(pair('p-shop').workspaceId, WS_SHOP);
  assert.equal(pair('p-blog').workspaceId, WS_BLOG);
  assert.equal(pair('p-new').how, 'new');
  assert.deepEqual(plan.report.newWorkspaces[0].folders, ['/srv/new']);
  // Rule 6: only former workspaceFolders are repo
  assert.equal(role(WS_SHOP, '/srv/shop'), 'repo');
  assert.equal(role(WS_SHOP, '/srv/shop-docs'), 'context');
  // Rule 1: shared folder, default of none, in no project -> context, even in the rule-4 row
  assert.deepEqual(plan.report.contextFolders, ['/srv/shared']);
  for (const ws of [WS_SHOP, WS_BLOG, WS_LIB]) assert.equal(role(ws, '/srv/shared'), 'context');
  // Rule 3: default in WS_BLOG, regular repo candidate in the rule-4 row WS_LIB -> WS_BLOG owns it
  assert.equal(role(WS_BLOG, '/srv/blog'), 'repo');
  assert.equal(role(WS_LIB, '/srv/blog'), 'context');
  assert.equal(role(WS_LIB, '/srv/lib'), 'repo');
  assert.deepEqual(plan.report.ownerships, [{ folder: '/srv/blog', owner: WS_BLOG, losers: [WS_LIB] }]);
  assert.deepEqual(plan.report.narrowed, []);
  // Rule 4: new empty project for WS_LIB, named from the overlay label, no environments
  assert.equal(plan.report.newProjects.length, 1);
  assert.equal(plan.report.newProjects[0].name, 'Library');
  assert.equal(plan.report.newProjects[0].workspaceId, WS_LIB);
  const libProject = plan.target.projects.find((p) => p.workspaceId === WS_LIB);
  assert.deepEqual(libProject.environments, []);
  assert.deepEqual(libProject.relatedProjectIds, ['p-blog']);
  // Rule 5: clone folders join the base row, the clone overlay is dropped, alias recorded
  assert.equal(role(WS_SHOP, '/srv/shop-feature'), 'context');
  assert.equal(plan.target.settings.workspaceSidebarConfig[`${WS_SHOP}#clone-feature`], undefined);
  assert.deepEqual(plan.report.clones[`${WS_SHOP}#clone-feature`], { workspaceId: WS_SHOP, folder: '/srv/shop-feature', routeKey: '' });
  // Rule 7: folder outside the registry -> disabled repo folder of the project's row
  const outside = plan.report.roles.find((r) => r.folder === '/srv/outside');
  assert.deepEqual(outside, { workspaceId: WS_SHOP, folder: '/srv/outside', role: 'repo', enabled: false });
  // Icon and colour stay on the overlay
  assert.equal(plan.target.settings.workspaceSidebarConfig[WS_SHOP].icon, '🛒');
  // Browser policy: /srv/blog was ambiguous (WS_BLOG, WS_LIB) and now inherits WS_BLOG's Chrome consent
  const change = plan.report.browserPolicyChanges.find((c) => c.folder === '/srv/blog');
  assert.ok(change, JSON.stringify(plan.report.browserPolicyChanges));
  assert.equal(change.before.workspaceId, '');
  assert.equal(change.after.workspaceId, WS_BLOG);
  assert.equal(change.after.allowClaudeChrome, true);
});

test('apply: I1-I3 hold, marker set, visibility after ⊆ before for every folder, backup written', () => {
  const dir = makeDataDir();
  const beforeProjects = readProjects(dir).projects;
  const beforeSettings = readWorkspaceSettingsView(dir);
  const result = applyWorkspaceModelMigration(dir, opts());
  assert.equal(result.status, 'applied');
  const doc = readProjects(dir);
  assert.equal(doc.meta.workspaceModel, WORKSPACE_MODEL_V2);
  assert.equal(doc.meta.instanceId, '0123456789abcdef');
  assert.ok(doc.meta.workspaceCloneAliases[`${WS_SHOP}#clone-feature`]);
  assert.equal(isWorkspaceModelV2(dir), true);
  const settings = readWorkspaceSettingsView(dir);
  assert.deepEqual(checkWorkspaceModelInvariants({ projects: doc.projects, settings }), []);
  assertVisibilityContract(beforeProjects, beforeSettings, doc.projects, settings);
  for (const file of ['projects.json', 'workspaces.sqlite', 'migration.json']) {
    assert.ok(fs.existsSync(path.join(result.backupDir, file)), file);
  }
  assert.equal(readJournal(result.backupDir).status, 'completed');
});

test('second --apply changes nothing', () => {
  const dir = makeDataDir();
  applyWorkspaceModelMigration(dir, opts());
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  const view = readWorkspaceSettingsView(dir);
  const backups = fs.readdirSync(path.join(dir, 'backups'));
  const again = applyWorkspaceModelMigration(dir, opts());
  assert.equal(again.status, 'already');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.deepEqual(readWorkspaceSettingsView(dir), view);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')), backups);
});

test('interruption at every step (after the action and after recording it) resumes to the same result', () => {
  const reference = makeDataDir();
  applyWorkspaceModelMigration(reference, opts());
  const expectedProjects = fs.readFileSync(path.join(reference, 'projects.json'), 'utf8');
  const expectedView = readWorkspaceSettingsView(reference);
  for (const step of MIGRATION_STEPS) {
    for (const phase of ['action', 'recorded']) {
      const dir = makeDataDir();
      const crash = new Error('simulated crash');
      assert.throws(() => applyWorkspaceModelMigration(dir, {
        ...opts(),
        onStep: (name, at) => { if (name === step && at === phase) throw crash; },
      }), (err) => err === crash);
      const resumed = applyWorkspaceModelMigration(dir, opts());
      assert.equal(resumed.status, 'resumed', `${step}/${phase}`);
      assert.equal(fs.readFileSync(path.join(dir, 'projects.json'), 'utf8'), expectedProjects, `${step}/${phase}`);
      assert.deepEqual(readWorkspaceSettingsView(dir), expectedView, `${step}/${phase}`);
      assert.equal(applyWorkspaceModelMigration(dir, opts()).status, 'already');
    }
  }
});

test('rollback restores projects.json byte for byte and the workspace store', () => {
  const dir = makeDataDir();
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  const view = readWorkspaceSettingsView(dir);
  const { backupDir } = applyWorkspaceModelMigration(dir, opts());
  assert.notDeepEqual(readWorkspaceSettingsView(dir), view);
  const result = rollbackWorkspaceModelMigration(dir);
  assert.equal(result.backupDir, backupDir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.deepEqual(readWorkspaceSettingsView(dir), view);
  assert.equal(isWorkspaceModelV2(dir), false);
  assert.equal(readJournal(backupDir).status, 'rolled-back');
});

test('rollback removes stores that did not exist before (workspaces without projects.json)', () => {
  const dir = makeDataDir({ projects: null });
  applyWorkspaceModelMigration(dir, opts());
  assert.equal(readProjects(dir).projects.length, 3); // rule 4 for every row
  rollbackWorkspaceModelMigration(dir);
  assert.equal(fs.existsSync(path.join(dir, 'projects.json')), false);
});

test('both registries empty -> marker at once; workspaces without projects -> full migration', () => {
  const empty = makeDataDir({ settings: null, projects: null });
  assert.equal(applyWorkspaceModelMigration(empty, opts()).status, 'marker-only');
  assert.equal(isWorkspaceModelV2(empty), true);
  const noProjects = makeDataDir({ projects: null });
  const result = applyWorkspaceModelMigration(noProjects, opts());
  assert.equal(result.status, 'applied');
  const doc = readProjects(noProjects);
  assert.deepEqual(checkWorkspaceModelInvariants({ projects: doc.projects, settings: readWorkspaceSettingsView(noProjects) }), []);
});

// ---------------------------------------------------------------- conflicts

function planFor(projects, settings = baseSettings(), extra = {}) {
  return computeMigrationPlan({ projects, settings, ...opts(), ...extra });
}

test('two projects on one workspace are refused; nothing is written', () => {
  const projects = [project('p-a', ['/srv/shop'], ['h-a']), project('p-b', ['/srv/shop-docs'], ['h-b']), ...baseProjects().slice(1)];
  const plan = planFor(projects);
  assert.ok(plan.conflicts.some((c) => c.code === 'workspace_multiple_projects' && c.workspaceId === WS_SHOP
    && c.projectIds.join() === 'p-a,p-b'), JSON.stringify(plan.conflicts));
  const dir = makeDataDir({ projects });
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  const view = readWorkspaceSettingsView(dir);
  const result = applyWorkspaceModelMigration(dir, opts());
  assert.equal(result.status, 'refused');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.deepEqual(readWorkspaceSettingsView(dir), view);
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
  // resolve: pin p-b to another row -> the two-projects conflict on WS_SHOP is gone
  const resolved = planFor(projects, baseSettings(), { map: { resolve: { projectWorkspace: { 'p-b': WS_BLOG } } } });
  assert.equal(resolved.conflicts.some((c) => c.code === 'workspace_multiple_projects' && c.workspaceId === WS_SHOP), false);
});

test('a project with two candidate workspaces conflicts until resolve picks one', () => {
  const projects = [project('p-both', ['/srv/shop', '/srv/blog'], ['h-x'])];
  const plan = planFor(projects);
  assert.ok(plan.conflicts.some((c) => c.code === 'project_multiple_candidates'), JSON.stringify(plan.conflicts));
  const resolved = planFor(projects, baseSettings(), { map: { resolve: { projectWorkspace: { 'p-both': WS_SHOP } } } });
  assert.equal(resolved.ok, true, JSON.stringify(resolved.conflicts));
  assert.equal(resolved.report.pairs[0].workspaceId, WS_SHOP);
  // p-both loses /srv/blog (owned by WS_BLOG's new project): narrowed, not widened
  assert.ok(resolved.report.narrowed.some((n) => n.folder === '/srv/blog'));
});

test('an empty project conflicts; grants need --allow-grants and are reported separately', () => {
  const projects = [...baseProjects(), project('p-empty', [], ['h-empty'])];
  assert.ok(planFor(projects).conflicts.some((c) => c.code === 'project_empty' && c.projectId === 'p-empty'));
  const map = { grants: [{ project: 'p-empty', folder: '/srv/empty-repo' }] };
  assert.ok(planFor(projects, baseSettings(), { map }).conflicts.some((c) => c.code === 'grants_not_allowed'));
  const granted = planFor(projects, baseSettings(), { map, allowGrants: true });
  assert.equal(granted.ok, true, JSON.stringify(granted.conflicts));
  assert.deepEqual(granted.report.grants, [{ folder: '/srv/empty-repo', hostIds: ['h-empty'] }]);
  assertVisibilityContract(projects, baseSettings(), granted.target.projects, granted.target.settings,
    { '/srv/empty-repo': ['h-empty'] });
});

test('pairing that would widen visibility without a grant is a conflict', () => {
  // p-empty has hosts; pairing it with WS_LIB and forcing /srv/lib to repo would show h-empty there.
  const projects = [...baseProjects(), project('p-empty', [], ['h-empty'])];
  const map = { resolve: { projectWorkspace: { 'p-empty': WS_LIB }, folderRole: { [WS_LIB]: { '/srv/lib': 'repo' } } } };
  const plan = planFor(projects, baseSettings(), { map });
  assert.ok(plan.conflicts.some((c) => c.code === 'visibility_widened' && c.folder === '/srv/lib'
    && c.hostIds.includes('h-empty')), JSON.stringify(plan.conflicts));
});

test('default folder in two workspaces conflicts until folderOwner resolves it', () => {
  const settings = baseSettings();
  settings.workspaces.push({ id: 'cretli:ws:44444444-4444-4444-8444-444444444444', kind: 'folders' });
  settings.workspaceSidebarConfig['cretli:ws:44444444-4444-4444-8444-444444444444'] = { folder: '/srv/lib', folders: { '/srv/lib': {} } };
  const plan = planFor(baseProjects(), settings);
  assert.ok(plan.conflicts.some((c) => c.code === 'folder_default_in_several_workspaces' && c.folder === '/srv/lib'),
    JSON.stringify(plan.conflicts));
  const resolved = planFor(baseProjects(), settings, { map: { resolve: {
    folderOwner: { '/srv/lib': WS_LIB },
    folderRole: { 'cretli:ws:44444444-4444-4444-8444-444444444444': { '/srv/lib': 'context' } },
  } } });
  // The second row now has its default folder as context: I3 conflict remains visible, never silently broken.
  assert.ok(resolved.conflicts.every((c) => c.code !== 'folder_default_in_several_workspaces'));
  assert.ok(resolved.conflicts.some((c) => c.code === 'default_folder_context'));
});

test('rule 3: a folder listed by two projects goes to the row that has it as default; the other project is narrowed and related', () => {
  // p-lib lists /srv/blog too; /srv/blog is the default of WS_BLOG and a regular folder of WS_LIB.
  const projects = [...baseProjects(), project('p-lib', ['/srv/lib', '/srv/blog'], ['h-lib'])];
  // Both rows hold one of p-lib's default folders, so pairing needs the map first (rule 2).
  assert.ok(planFor(projects).conflicts.some((c) => c.code === 'project_multiple_candidates' && c.projectId === 'p-lib'));
  const plan = planFor(projects, baseSettings(), { map: { resolve: { projectWorkspace: { 'p-lib': WS_LIB } } } });
  assert.equal(plan.ok, true, JSON.stringify(plan.conflicts));
  const role = (ws, folder) => plan.report.roles.find((r) => r.workspaceId === ws && r.folder === folder)?.role;
  assert.equal(role(WS_BLOG, '/srv/blog'), 'repo');
  assert.equal(role(WS_LIB, '/srv/blog'), 'context');
  assert.deepEqual(plan.report.ownerships, [{ folder: '/srv/blog', owner: WS_BLOG, losers: [WS_LIB] }]);
  const narrowed = plan.report.narrowed.find((n) => n.folder === '/srv/blog');
  assert.deepEqual(narrowed, { folder: '/srv/blog', lostHostIds: ['h-lib'], lostProjectIds: ['p-lib'] });
  assert.deepEqual(plan.target.projects.find((p) => p.id === 'p-lib').relatedProjectIds, ['p-blog']);
  assert.equal(plan.report.newProjects.length, 0); // WS_LIB is paired, so rule 4 creates nothing
  assert.deepEqual(checkWorkspaceModelInvariants({ projects: plan.target.projects, settings: plan.target.settings }), []);
  assertVisibilityContract(projects, baseSettings(), plan.target.projects, plan.target.settings);
});

test('default folder that the paired project does not list is a conflict (rule 6 / I3)', () => {
  const projects = [project('p-docs', ['/srv/shop-docs'], ['h-docs'])];
  const plan = planFor(projects);
  assert.ok(plan.conflicts.some((c) => c.code === 'default_folder_context' && c.workspaceId === WS_SHOP),
    JSON.stringify(plan.conflicts));
});

// ---------------------------------------------------------------- startup + CLI

test('startup hook: dry run only without the flag, applies with it, stays legacy on conflict', () => {
  const quiet = { log() {}, warn() {}, error() {} };
  const dir = makeDataDir();
  const pending = runWorkspaceModelStartup({ dataDir: dir, env: {}, log: quiet });
  assert.equal(pending.status, 'pending');
  assert.equal(isWorkspaceModelV2(dir), false);
  assert.equal(readWorkspaceModelMigrationReport(dir).status, 'pending');
  const migrated = runWorkspaceModelStartup({ dataDir: dir, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log: quiet });
  assert.equal(migrated.status, 'migrated');
  assert.equal(isWorkspaceModelV2(dir), true);
  assert.equal(runWorkspaceModelStartup({ dataDir: dir, env: {}, log: quiet }).status, 'v2');

  const conflicted = makeDataDir({ projects: [project('p-a', ['/srv/shop']), project('p-b', ['/srv/shop-docs'])] });
  const report = runWorkspaceModelStartup({ dataDir: conflicted, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log: quiet });
  assert.equal(report.status, 'legacy-conflicts');
  assert.ok(report.conflicts.some((c) => c.code === 'workspace_multiple_projects'));
  assert.equal(isWorkspaceModelV2(conflicted), false);
  assert.equal(readWorkspaceModelMigrationReport(conflicted).status, 'legacy-conflicts');
});

function runCli(args) {
  closeAllWorkspacesStores();
  return spawnSync(process.execPath, ['--no-warnings', CLI, ...args], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
}

function fakeServerLock(dir) {
  const lockDir = path.join(dir, 'delegation-owner.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, pidStart: getProcessStartTime(process.pid) }));
}

test('startup hook ignores the auto-migrate flag while another live process owns the data dir', () => {
  const warnings = [];
  const log = { log() {}, warn(line) { warnings.push(String(line)); }, error() {} };
  const dir = makeDataDir();
  // A live foreign owner: the test runner's parent process.
  const lockDir = path.join(dir, 'delegation-owner.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.ppid, pidStart: getProcessStartTime(process.ppid) }));
  assert.equal(isForeignOwnerLive(dir), true);
  const report = runWorkspaceModelStartup({ dataDir: dir, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log });
  assert.equal(report.status, 'pending');
  assert.equal(isWorkspaceModelV2(dir), false);
  assert.ok(warnings.some((line) => line.includes('ignored')), warnings.join('\n'));
  // Our own pid in the lock (the server at boot after taking it) is not foreign.
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, pidStart: getProcessStartTime(process.pid) }));
  assert.equal(isForeignOwnerLive(dir), false);
});

test('CLI: --apply and --rollback refuse while the server runs; dry-run, apply and rollback work offline', async () => {
  const dir = makeDataDir();
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  fakeServerLock(dir);
  assert.equal(await isCretliServerRunning(dir), true);
  for (const mode of ['--apply', '--rollback']) {
    const run = runCli(['--data-dir', dir, mode]);
    assert.equal(run.status, 3, run.stderr);
    assert.match(run.stderr, /server is running/);
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  const dry = runCli(['--data-dir', dir, '--dry-run']);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).ok, true);

  fs.rmSync(path.join(dir, 'delegation-owner.lock'), { recursive: true });
  assert.equal(await isCretliServerRunning(dir), false);
  const apply = runCli(['--data-dir', dir, '--apply']);
  assert.equal(apply.status, 0, apply.stderr);
  assert.equal(JSON.parse(apply.stdout).status, 'applied');
  const rollback = runCli(['--data-dir', dir, '--rollback']);
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
});

test('CLI: conflicts exit 2; a map with grants needs --allow-grants', () => {
  const dir = makeDataDir({ projects: [...baseProjects(), project('p-empty', [], ['h-empty'])] });
  assert.equal(runCli(['--data-dir', dir, '--apply']).status, 2);
  const mapFile = path.join(dir, 'map.json');
  fs.writeFileSync(mapFile, JSON.stringify({ grants: [{ project: 'p-empty', folder: '/srv/empty-repo' }] }));
  const refused = runCli(['--data-dir', dir, '--dry-run', '--map', mapFile]);
  assert.equal(refused.status, 2);
  assert.ok(JSON.parse(refused.stdout).conflicts.some((c) => c.code === 'grants_not_allowed'));
  const ok = runCli(['--data-dir', dir, '--apply', '--map', mapFile, '--allow-grants']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).report.grants[0].folder, '/srv/empty-repo');
});

// ---------------------------------------------------------------- review round 3

/** A pid that has exited (reused pids are caught by the start-time check). */
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

function writeLock(dir, pid, pidStart = getProcessStartTime(pid)) {
  fs.writeFileSync(migrationLockPath(dir), JSON.stringify({ pid, pidStart, token: 'foreign' }));
}

test('migration lock: a second acquire is refused until release; apply/rollback refuse while it is held', () => {
  const dir = makeDataDir();
  const lock = acquireMigrationLock(dir);
  assert.throws(() => acquireMigrationLock(dir), (err) => err.code === 'migration_locked' && err.pid === process.pid);
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  assert.throws(() => applyWorkspaceModelMigration(dir, opts()), (err) => err.code === 'migration_locked');
  assert.throws(() => rollbackWorkspaceModelMigration(dir), (err) => err.code === 'migration_locked');
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
  lock.release();
  assert.equal(fs.existsSync(migrationLockPath(dir)), false);
  assert.equal(applyWorkspaceModelMigration(dir, opts()).status, 'applied');
  assert.equal(fs.existsSync(migrationLockPath(dir)), false, 'apply releases its lock');
});

test('migration lock: a stale lock (dead pid, or reused pid with another start time) is reclaimed', () => {
  const dir = makeDataDir();
  writeLock(dir, deadPid(), '1');
  const first = acquireMigrationLock(dir);
  first.release();
  writeLock(dir, process.ppid, 'not-the-real-start-time');
  const second = acquireMigrationLock(dir);
  second.release();
  // A live foreign owner is respected.
  writeLock(dir, process.ppid);
  assert.throws(() => acquireMigrationLock(dir), (err) => err.code === 'migration_locked' && err.pid === process.ppid);
  // release() of a lock we do not own never removes it.
  first.release();
  assert.equal(fs.existsSync(migrationLockPath(dir)), true);
});

test('CLI: --apply and --rollback exit 4 while a live foreign process holds the migration lock', () => {
  const dir = makeDataDir();
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  writeLock(dir, process.ppid);
  for (const mode of ['--apply', '--rollback']) {
    const run = runCli(['--data-dir', dir, mode]);
    assert.equal(run.status, 4, run.stderr);
    assert.match(run.stderr, /another workspace model migration/);
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.equal(runCli(['--data-dir', dir, '--dry-run']).status, 0, 'a dry run needs no lock');
});

test('startup hook never writes while another process holds the migration lock', () => {
  const quiet = { log() {}, warn() {}, error() {} };
  const dir = makeDataDir();
  writeLock(dir, process.ppid);
  const report = runWorkspaceModelStartup({ dataDir: dir, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log: quiet });
  assert.equal(report.status, 'pending');
  assert.equal(report.lockedBy, process.ppid);
  assert.equal(isWorkspaceModelV2(dir), false);
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
});

function interrupt(dir, step, phase) {
  const crash = new Error('simulated crash');
  assert.throws(() => applyWorkspaceModelMigration(dir, {
    ...opts(),
    onStep: (name, at) => { if (name === step && at === phase) throw crash; },
  }), (err) => err === crash);
}

test('resume refuses when a store changed after the interruption; --rollback still restores', () => {
  // projects.json edited after the workspaces step was recorded.
  const dir = makeDataDir();
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  interrupt(dir, 'workspaces', 'recorded');
  const doc = readProjects(dir);
  doc.projects[0].notes = 'edited by a human';
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(doc));
  assert.throws(() => applyWorkspaceModelMigration(dir, opts()),
    (err) => err.code === 'journal_stores_changed' && /--rollback/.test(err.message) && /projects/.test(err.message));
  assert.equal(isWorkspaceModelV2(dir), false);
  assert.equal(planWorkspaceModelMigration(dir, opts()).kind, 'interrupted', 'no fresh plan over a half-applied state');
  rollbackWorkspaceModelMigration(dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);

  // The workspace store edited while its own step was in flight (written, not recorded).
  const other = makeDataDir();
  interrupt(other, 'workspaces', 'action');
  const view = readWorkspaceSettingsView(other);
  view.workspaces = view.workspaces.filter((entry) => entry.id !== WS_LIB);
  replaceWorkspaceSettings(other, view);
  assert.throws(() => applyWorkspaceModelMigration(other, opts()), (err) => err.code === 'journal_stores_changed' && /workspaces/.test(err.message));

  // CLI: same refusal, exit 2, pointing to --rollback.
  const run = runCli(['--data-dir', other, '--apply']);
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /--rollback/);
});

test('startup hook reports an interrupted migration instead of planning over it', () => {
  const quiet = { log() {}, warn() {}, error() {} };
  const dir = makeDataDir();
  interrupt(dir, 'projects', 'recorded');
  const report = runWorkspaceModelStartup({ dataDir: dir, env: {}, log: quiet });
  assert.equal(report.status, 'interrupted');
  assert.match(report.journal, /projects-workspaces-.*migration\.json$/);
  assert.equal(readWorkspaceModelMigrationReport(dir).status, 'interrupted');
  // With the flag and a changed store it stays interrupted (nothing resumed).
  const doc = readProjects(dir);
  doc.projects[0].notes = 'edited';
  fs.writeFileSync(path.join(dir, 'projects.json'), JSON.stringify(doc));
  const blocked = runWorkspaceModelStartup({ dataDir: dir, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log: quiet });
  assert.equal(blocked.status, 'interrupted');
  assert.equal(blocked.reason, 'journal_stores_changed');
  assert.equal(isWorkspaceModelV2(dir), false);
  // Unchanged stores: the flag resumes it.
  const clean = makeDataDir();
  interrupt(clean, 'marker', 'action');
  const resumed = runWorkspaceModelStartup({ dataDir: clean, env: { CRETLI_WORKSPACE_MODEL_AUTO_MIGRATE: '1' }, log: quiet });
  assert.equal(resumed.status, 'migrated');
  assert.equal(resumed.resumed, true);
  assert.equal(isWorkspaceModelV2(clean), true);
});

test('browser report lists effective policy key changes (row A has a policy, row B none, A becomes context)', () => {
  // /srv/blog: default of WS_BLOG (no policy), regular folder of WS_LIB (has a policy).
  const dir = makeDataDir({ policies: { [WS_LIB]: { allowedOrigins: ['https://example.com'] } } });
  const plan = planWorkspaceModelMigration(dir, opts());
  assert.equal(plan.ok, true, JSON.stringify(plan.conflicts));
  const change = plan.report.browserPolicyKeyChanges.find((c) => c.folder === '/srv/blog');
  assert.deepEqual(change, { folder: '/srv/blog', before: WS_LIB, after: '/srv/blog' });
  // The Chrome-consent branch alone misses it: neither side has Chrome consent.
  assert.equal(plan.report.browserPolicyChanges.some((c) => c.folder === '/srv/blog'), false);
  // /srv/lib stays a WS_LIB repo folder: its key does not move.
  assert.equal(plan.report.browserPolicyKeyChanges.some((c) => c.folder === '/srv/lib'), false);
});

// ---------------------------------------------------------------- Cretli project -> workspace `cretli`

const WS_CRETLI = 'cretli:ws:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

/** The live "Cretli" project: a local and a production environment, one host with key metadata. */
function cretliFixture() {
  const cretli = {
    ...project('p-cretli', ['/srv/cretli'], []),
    name: 'Cretli',
    slug: 'cretli',
    environments: [
      { id: 'cretli-local', kind: 'local', label: 'Local', hosts: [] },
      {
        id: 'cretli-site',
        kind: 'production',
        label: 'Site',
        hosts: [{
          id: 'h-site', alias: 'cretli-site', hostname: 'site.example', port: 22, user: 'deploy',
          keyRefs: ['id_ed25519_site'], hostKeyFingerprints: [], notes: 'secret-free metadata',
        }],
        access: [{ person: 'owner', via: 'password-manager', since: '2026-01-01' }],
      },
    ],
  };
  return {
    settings: {
      workspaces: [{ id: WS_CRETLI, kind: 'folders', label: 'cretli' }],
      workspaceSidebarConfig: { [WS_CRETLI]: { folder: '/srv/cretli', folders: { '/srv/cretli': {} } } },
    },
    projects: [cretli],
  };
}

test('Cretli project migrates onto workspace `cretli`: workspaceId link, environments and host metadata kept verbatim', () => {
  const dir = makeDataDir(cretliFixture());
  const before = readProjects(dir).projects[0];
  const result = applyWorkspaceModelMigration(dir, opts());
  assert.equal(result.status, 'applied');
  const doc = readProjects(dir);
  assert.equal(doc.projects.length, 1);
  const after = doc.projects[0];
  assert.equal(after.id, before.id);
  assert.equal(after.workspaceId, WS_CRETLI);
  assert.deepEqual(after.environments, before.environments);
  assert.deepEqual(after.environments.map((e) => e.id), ['cretli-local', 'cretli-site']);
  // Reverse reading: the workspace row resolves to its project by workspaceId and by folder.
  const settings = readWorkspaceSettingsView(dir);
  assert.deepEqual(checkWorkspaceModelInvariants({ projects: doc.projects, settings }), []);
  assert.deepEqual(
    listProjectsForFolder(doc.projects, '/srv/cretli', { v2: true, settings }).map((p) => p.id),
    ['p-cretli'],
  );
  assert.equal(readJournal(result.backupDir).status, 'completed');
  assert.ok(fs.existsSync(path.join(result.backupDir, 'projects.json')));
});

test('Cretli project rollback restores projects.json byte for byte and drops workspaceId', () => {
  const dir = makeDataDir(cretliFixture());
  const bytes = fs.readFileSync(path.join(dir, 'projects.json'));
  applyWorkspaceModelMigration(dir, opts());
  assert.equal(readProjects(dir).projects[0].workspaceId, WS_CRETLI);
  rollbackWorkspaceModelMigration(dir);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'projects.json')), bytes);
  assert.equal(readProjects(dir).projects[0].workspaceId, undefined);
  assert.equal(isWorkspaceModelV2(dir), false);
});
