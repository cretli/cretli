/**
 * Unified project model, stage 3: enforcement at the registry write point.
 *
 * `replaceWorkspaceSettings` is the single write point of the workspace registry;
 * in v2 every path that saves it (settings routes, seed / scan, workspace-list
 * helpers, sidebar merge, `wsreg_*`, backup import, the project service) goes
 * through the write guard. Covered here: new row -> empty project with a `repo`
 * default folder; removing a project with environments -> 409; I2/I3 -> 409;
 * appended folders are `context` and see no hosts; role promotion without the
 * human actor -> 403; compensation of the two-store write; routes answer 409/403,
 * never 500.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';

const DATA = ISOLATED_DATA_DIR;
const auth = await import('../lib/auth.js');
const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
const {
  closeAllWorkspacesStores, readWorkspaceSettingsView, replaceWorkspaceSettings, setWorkspaceWriteFaultsForTests,
} = await import('../lib/persist/workspaces-store.js');
const { createProjectStore } = await import('../lib/projects/store.js');
const { listProjectsForFolderFromStore } = await import('../lib/projects/workspace-model.js');
const { mergeWorkspaceSidebarConfig } = await import('../lib/persist/settings-sidebar.js');
const {
  applyWorkspaceAddPath, applyWorkspaceConvertToSelf, applyWorkspaceRefreshFromFile, applyWorkspaceRemoveId,
} = await import('../lib/workspace-list.js');
const { WORKSPACE_REGISTRY_MCP_TOOLS } = await import('../lib/mcp/builtin/workspace-registry-tools.js');
const { registerProjectsRoutes } = await import('../lib/routes/projects-routes.js');
const { registerSettingsRoutes, registerWorkspaceRoutes } = await import('../lib/routes/settings-routes.js');
const { createProjectWorkspaceService } = await import('../lib/projects/project-workspace-service.js');
const { planWorkspaceWrite } = await import('../lib/projects/workspace-write-guard.js');
const backup = await import('../lib/backup/settings-backup-service.js');

const WS_A = 'cretli:ws:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS_B = 'cretli:ws:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-write-point-'));
const dir = (name) => {
  const full = path.join(ROOT, name);
  fs.mkdirSync(full, { recursive: true });
  return full.replace(/\\/g, '/');
};
const SHOP = dir('shop');
const SHOP_DOCS = dir('shop-docs');
const BLOG = dir('blog');
const LIB = dir('lib');
const FRESH = dir('fresh');

const HOSTS_ENV = [{ kind: 'production', label: 'Prod', hosts: [{ id: 'web', alias: 'web', hostname: 'web.example.com' }] }];

function projectsFile() {
  return path.join(DATA, 'projects.json');
}

/** Reset both stores to a v2 install with `projects` and the given registry sections. */
function reset({ projects, settings }) {
  closeAllWorkspacesStores();
  for (const name of fs.readdirSync(DATA)) {
    if (name.startsWith('workspaces.sqlite') || name === 'projects.json' || name.startsWith('config.json')) {
      fs.rmSync(path.join(DATA, name), { force: true });
    }
  }
  fs.writeFileSync(path.join(DATA, 'config.json'), '{}\n');
  fs.writeFileSync(projectsFile(), JSON.stringify({ version: 1, meta: { instanceId: '', workspaceModel: 'v2' }, projects }));
  // Seeding a fresh store with projects that have environments is an authorized restore here.
  if (settings) replaceWorkspaceSettings(DATA, structuredClone(settings), { workspaceRoleActor: 'human' });
}

/** Shop (repo shop + shop-docs, context lib, with hosts) and Blog (repo blog, no hosts). */
function baseline() {
  reset({
    projects: [
      { id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: [], environments: HOSTS_ENV },
      { id: 'p-blog', name: 'Blog', slug: 'blog', workspaceId: WS_B, workspaceFolders: [], environments: [] },
    ],
    settings: {
      workspaces: [{ id: WS_A, kind: 'folders', label: 'Shop' }, { id: WS_B, kind: 'folders', label: 'Blog' }],
      workspaceSidebarConfig: {
        [WS_A]: { folder: SHOP, folders: { [SHOP]: { role: 'repo' }, [SHOP_DOCS]: { role: 'repo', enabled: false }, [LIB]: { role: 'context' } } },
        [WS_B]: { folder: BLOG, folders: { [BLOG]: { role: 'repo' } } },
      },
    },
  });
}

const store = () => createProjectStore({ dataDir: DATA });
const view = () => readWorkspaceSettingsView(DATA);
const roleOf = (rowId, folder) => view().workspaceSidebarConfig[rowId]?.folders?.[folder]?.role;
const hostsSeenFrom = (folder) => listProjectsForFolderFromStore(store(), folder)
  .flatMap((project) => (project.environments || []).flatMap((env) => env.hosts || []));

/** @param {() => unknown} fn @param {number} status @param {string} code */
function assertRefused(fn, status, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.status, status, `status of ${err.code}`);
    assert.equal(err.code, code);
    assert.equal(err.registryRefusal, true);
    return true;
  });
}

test.after(() => {
  closeAllWorkspacesStores();
  fs.rmSync(ROOT, { recursive: true, force: true });
});

// ---------------------------------------------------------------- (a) new row

test('(a) a new row gets an empty project; its default folder is repo, the rest context', () => {
  baseline();
  const settings = loadSettings();
  const added = applyWorkspaceAddPath(settings, FRESH, { preferFolders: true, activate: false });
  assert.equal(added.ok, true);
  // A client-sent role on the new row is not trusted.
  settings.workspaceSidebarConfig[added.id].folders[LIB] = { enabled: true, role: 'repo' };
  saveSettings(settings);
  const project = store().list().find((item) => item.workspaceId === added.id);
  assert.ok(project, 'the new row is paired with a project');
  assert.deepEqual(project.environments, []);
  assert.equal(roleOf(added.id, FRESH), 'repo');
  assert.equal(roleOf(added.id, LIB), 'context');
  assert.deepEqual(hostsSeenFrom(FRESH), [], 'the new folder sees no hosts');
});

test('(a) a new row whose default folder is already a repo elsewhere is refused (I2 -> 409)', () => {
  baseline();
  const before = fs.readFileSync(projectsFile(), 'utf8');
  const settings = loadSettings();
  applyWorkspaceAddPath(settings, SHOP, { preferFolders: true, activate: false });
  assertRefused(() => saveSettings(settings), 409, 'workspaceModelInvariant');
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), before, 'projects.json untouched');
  assert.equal(view().workspaces.length, 2, 'registry untouched');
});

// ---------------------------------------------------------------- (b) removal

test('(b) removing a row whose project has environments is a 409; without environments the project goes too', () => {
  baseline();
  let settings = loadSettings();
  applyWorkspaceRemoveId(settings, WS_A);
  assertRefused(() => saveSettings(settings), 409, 'workspaceProjectHasEnvironments');
  assert.ok(store().get('p-shop'));
  settings = loadSettings();
  applyWorkspaceRemoveId(settings, WS_B);
  saveSettings(settings);
  assert.equal(store().get('p-blog'), null, 'the paired project is removed with its row');
  assert.deepEqual(view().workspaces.map((row) => row.id), [WS_A]);
});

// ---------------------------------------------------------------- (c) I2 / I3

test('(c) I3: pinning a context folder as default is a 409; an unrelated broken row does not block other writes', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaceSidebarConfig = mergeWorkspaceSidebarConfig(settings.workspaceSidebarConfig, {
    ...settings.workspaceSidebarConfig,
    [WS_A]: { ...settings.workspaceSidebarConfig[WS_A], folder: LIB },
  });
  assertRefused(() => saveSettings(settings), 409, 'workspaceModelInvariant');

  // A pre-existing I3 violation on WS_B (written by an older build) is not re-judged
  // when the write only touches WS_A.
  const broken = view();
  broken.workspaceSidebarConfig[WS_B].folders[BLOG].role = 'context';
  setWorkspaceWriteFaultsForTests(null);
  closeAllWorkspacesStores();
  const markerless = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
  delete markerless.meta.workspaceModel;
  fs.writeFileSync(projectsFile(), JSON.stringify(markerless));
  replaceWorkspaceSettings(DATA, broken); // legacy mode: written as is
  markerless.meta.workspaceModel = 'v2';
  fs.writeFileSync(projectsFile(), JSON.stringify(markerless));
  const next = loadSettings();
  next.workspaceSidebarConfig[WS_A].label = 'Shop renamed';
  saveSettings(next);
  assert.equal(view().workspaceSidebarConfig[WS_A].label, 'Shop renamed');
  // Touching the broken row is refused until it is repaired.
  const touch = loadSettings();
  touch.workspaceSidebarConfig[WS_B].label = 'Blog renamed';
  assertRefused(() => saveSettings(touch), 409, 'workspaceModelInvariant');
});

test('(c) I2: a human promotion of a path that is repo elsewhere is a 409', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaceSidebarConfig[WS_B].folders[SHOP] = {};
  saveSettings(settings); // appended as context: allowed
  assert.equal(roleOf(WS_B, SHOP), 'context');
  const promote = loadSettings();
  promote.workspaceSidebarConfig[WS_B].folders[SHOP].role = 'repo';
  assertRefused(() => saveSettings(promote, { workspaceRoleActor: 'human' }), 409, 'workspaceModelInvariant');
});

// ---------------------------------------------------------------- (d) appended folders and roles

test('(d) refresh from .code-workspace appends folders as context; the new folder sees no hosts', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaces = settings.workspaces.map((row) => (row.id === WS_A ? { ...row, importedFrom: '/tmp/shop.code-workspace' } : row));
  saveSettings(settings);
  const refreshed = loadSettings();
  const result = applyWorkspaceRefreshFromFile(refreshed, WS_A, {
    loadWorkspaceFn: () => ({ folders: [{ name: 'fresh', resolvedPath: FRESH }] }),
  });
  assert.equal(result.added, 1);
  saveSettings(refreshed);
  assert.equal(roleOf(WS_A, FRESH), 'context');
  assert.equal(roleOf(WS_A, SHOP), 'repo', 'existing roles unchanged');
  assert.deepEqual(hostsSeenFrom(FRESH), []);
  assert.equal(hostsSeenFrom(SHOP).length, 1, 'the repo folder still sees the project hosts');
});

test('(d) refresh that pins a context folder as default is a 409 (no promotion)', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaces = settings.workspaces.map((row) => (row.id === WS_B ? { ...row, importedFrom: '/tmp/blog.code-workspace' } : row));
  // No pinned default: the first enabled folder (blog, repo) is the default today.
  settings.workspaceSidebarConfig[WS_B] = { folders: { [LIB]: { enabled: false }, [BLOG]: {} } };
  saveSettings(settings);
  assert.equal(roleOf(WS_B, LIB), 'context');
  const refreshed = loadSettings();
  applyWorkspaceRefreshFromFile(refreshed, WS_B, { loadWorkspaceFn: () => ({ folders: [{ name: 'fresh', resolvedPath: FRESH }] }) });
  assert.equal(refreshed.workspaceSidebarConfig[WS_B].folder, LIB);
  assertRefused(() => saveSettings(refreshed), 409, 'workspaceModelInvariant');
});

test('(d) sidebar merge: appended folder is context, an omitted role keeps repo, an incoming repo never promotes', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaceSidebarConfig = mergeWorkspaceSidebarConfig(settings.workspaceSidebarConfig, {
    ...settings.workspaceSidebarConfig,
    [WS_A]: {
      folder: SHOP,
      // A client unaware of roles echoes folders without them and asks for repo on new/context ones.
      folders: { [SHOP]: { enabled: true }, [SHOP_DOCS]: { enabled: false }, [LIB]: { role: 'repo' }, [FRESH]: { role: 'repo' } },
    },
  });
  saveSettings(settings);
  assert.equal(roleOf(WS_A, SHOP), 'repo', 'missing role does not demote');
  assert.equal(roleOf(WS_A, SHOP_DOCS), 'repo');
  assert.equal(roleOf(WS_A, LIB), 'context', 'merge ignores a promotion');
  assert.equal(roleOf(WS_A, FRESH), 'context');
  assert.deepEqual(hostsSeenFrom(FRESH), []);
  assert.deepEqual(hostsSeenFrom(LIB), []);
});

test('(d) a promotion without the human actor is a 403 at the write point', () => {
  baseline();
  const settings = loadSettings();
  settings.workspaceSidebarConfig[WS_A].folders[LIB].role = 'repo';
  assertRefused(() => saveSettings(settings), 403, 'workspaceRoleChangeDenied');
  assert.equal(roleOf(WS_A, LIB), 'context');
  saveSettings(settings, { workspaceRoleActor: 'human' });
  assert.equal(roleOf(WS_A, LIB), 'repo');
});

test('convert-to-self keeps folder roles and re-points the project to the new row id', () => {
  const FILE = `${ROOT}/legacy.code-workspace`;
  reset({
    projects: [{ id: 'p-file', name: 'File', slug: 'file', workspaceId: FILE, workspaceFolders: [], environments: HOSTS_ENV }],
    settings: {
      workspaces: [{ id: FILE, kind: 'file', workspaceFile: FILE }],
      workspaceSidebarConfig: { [FILE]: { folder: SHOP, folders: { [SHOP]: { role: 'repo' }, [LIB]: { role: 'context' } } } },
    },
  });
  const settings = loadSettings();
  const converted = applyWorkspaceConvertToSelf(settings, FILE);
  assert.equal(converted.ok, true);
  saveSettings(settings);
  assert.equal(roleOf(converted.id, SHOP), 'repo');
  assert.equal(roleOf(converted.id, LIB), 'context');
  assert.equal(store().get('p-file').workspaceId, converted.id);
  assert.equal(hostsSeenFrom(SHOP).length, 1);
});

// ---------------------------------------------------------------- wsreg_*

const tool = (name) => WORKSPACE_REGISTRY_MCP_TOOLS.find((item) => item.name === name);

test('wsreg_add: a new row is an empty project (no hosts); a repo path of another row is a CONFLICT', () => {
  baseline();
  const out = tool('wsreg_add').handler({ path: FRESH });
  const id = out.structuredContent?.workspace?.id || loadSettings().workspaces.at(-1).id;
  assert.ok(store().list().some((project) => project.workspaceId === id && project.environments.length === 0));
  assert.deepEqual(hostsSeenFrom(FRESH), []);
  assert.throws(() => tool('wsreg_add').handler({ path: SHOP, allow_duplicate: true }), (err) => err.code === 'CONFLICT');
});

test('wsreg_remove: an agent cannot remove a project with environments', () => {
  baseline();
  assert.throws(() => tool('wsreg_remove').handler({ id: WS_A, confirm: true, force_active: true }), (err) => {
    assert.equal(err.code, 'CONFLICT');
    assert.equal(err.details?.reason, 'workspaceProjectHasEnvironments');
    return true;
  });
  assert.ok(store().get('p-shop'));
  tool('wsreg_remove').handler({ id: WS_B, confirm: true, force_active: true });
  assert.equal(store().get('p-blog'), null);
});

// ---------------------------------------------------------------- backup import

test('backup import: a restored row is a new empty project; a restored repo path of another row is a 409 report', async () => {
  baseline();
  const doc = backup.buildSettingsDocument({ includeMachine: true });
  doc.sections.workspaces = {
    workspaces: [{ id: 'cretli:ws:cccccccc-cccc-4ccc-8ccc-cccccccccccc', kind: 'folders', label: 'Old' }],
    workspaceSidebarConfig: { 'cretli:ws:cccccccc-cccc-4ccc-8ccc-cccccccccccc': { label: 'Old' } },
  };
  let preview = backup.previewImport({ document: doc });
  await assert.rejects(backup.applyImport({
    previewId: preview.previewId, sections: ['workspaces'],
    workspaceMapping: { 'cretli:ws:cccccccc-cccc-4ccc-8ccc-cccccccccccc': SHOP },
  }), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'WORKSPACE_REFUSED');
    assert.equal(err.extra.refusal.code, 'workspaceModelInvariant');
    assert.ok(Array.isArray(err.extra.results));
    return true;
  });
  assert.equal(view().workspaces.length, 2, 'nothing written');
  preview = backup.previewImport({ document: doc });
  await backup.applyImport({
    previewId: preview.previewId, sections: ['workspaces'],
    workspaceMapping: { 'cretli:ws:cccccccc-cccc-4ccc-8ccc-cccccccccccc': FRESH },
  });
  const restored = store().list().find((project) => project.workspaceId === 'cretli:ws:cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  assert.ok(restored);
  assert.deepEqual(restored.environments, []);
  assert.deepEqual(hostsSeenFrom(FRESH), []);
});

// ---------------------------------------------------------------- compensation

test('compensation: a failure after the projects write restores projects.json and rolls the registry back', () => {
  baseline();
  const before = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
  const viewBefore = view();
  const settings = loadSettings();
  applyWorkspaceRemoveId(settings, WS_B);
  setWorkspaceWriteFaultsForTests({ afterProjectsWrite: () => { throw new Error('disk full'); } });
  try {
    assert.throws(() => saveSettings(settings), /disk full/);
  } finally {
    setWorkspaceWriteFaultsForTests(null);
  }
  const after = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
  assert.deepEqual(after.projects, before.projects);
  assert.equal(after.meta.workspaceModel, 'v2', 'marker kept');
  assert.deepEqual(view(), viewBefore);
});

test('project service: a failed second write of create removes the new row again', () => {
  baseline();
  const real = store();
  const failing = { ...real, update: () => { throw new Error('projects write failed'); } };
  const service = createProjectWorkspaceService({ store: failing, dataDir: DATA, accessLog: null });
  assert.throws(() => service.create({ name: 'Fresh', folder: FRESH }), /projects write failed/);
  assert.equal(view().workspaces.length, 2, 'the row is compensated');
  assert.equal(real.list().length, 2, 'its empty project went with it');
});

/** A save that commits the registry (SQLite + paired project) and then fails like a config.json write. */
function failAfterRegistryCommitOnce() {
  const state = { failed: false };
  const save = (settings, options = {}) => {
    saveSettings(settings, options);
    if (!state.failed) {
      state.failed = true;
      throw Object.assign(new Error('ENOSPC: config.json write failed'), { code: 'ENOSPC' });
    }
  };
  return { state, save };
}

test('F5 (round 5): a config.json failure in the first save of create leaves no row or project; a retry succeeds', () => {
  baseline();
  const projectsBefore = store().list();
  const viewBefore = view();
  const { state, save } = failAfterRegistryCommitOnce();
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, saveSettings: save, accessLog: null, log: () => {} });
  assert.throws(() => service.create({ name: 'Fresh', notes: 'x', folder: FRESH }), /ENOSPC/);
  assert.equal(state.failed, true, 'the failure was injected after the registry commit');
  assert.deepEqual(view().workspaces, viewBefore.workspaces, 'the committed row is compensated');
  assert.equal(view().workspaceSidebarConfig[viewBefore.workspaces[0].id]?.folder, SHOP);
  assert.ok(!Object.values(view().workspaceSidebarConfig).some((entry) => entry?.folder === FRESH), 'no overlay for the folder stays');
  assert.deepEqual(store().list(), projectsBefore, 'the paired empty project is gone');

  // Retry for the same folder: no I2 conflict, one new pair with the submitted fields.
  const created = service.create({ name: 'Fresh', notes: 'x', folder: FRESH });
  assert.equal(created.name, 'Fresh');
  assert.equal(created.notes, 'x');
  assert.equal(view().workspaces.length, 3);
  assert.equal(roleOf(created.workspaceId, FRESH), 'repo');
  assert.equal(store().list().filter((project) => project.workspaceId === created.workspaceId).length, 1);
});

test('F5 (round 5): a registry refusal in the first save of create compensates nothing and keeps its code', () => {
  baseline();
  const projectsBefore = store().list();
  const viewBefore = view();
  const refusing = () => {
    throw Object.assign(new Error('refused'), { code: 'workspaceModelInvariant', status: 409 });
  };
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, saveSettings: refusing, accessLog: null, log: () => {} });
  assert.throws(() => service.create({ name: 'Fresh', folder: FRESH }), (err) => err.code === 'workspaceModelInvariant');
  assert.deepEqual(view(), viewBefore);
  assert.deepEqual(store().list(), projectsBefore);
});

test('write guard (pure): unrelated rows and untouched projects pass through unchanged', () => {
  const current = {
    workspaces: [{ id: WS_A, kind: 'folders' }],
    workspaceSidebarConfig: { [WS_A]: { folder: SHOP, folders: { [SHOP]: { role: 'repo' } } } },
  };
  const projects = [{ id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: [], environments: [] }];
  const plan = planWorkspaceWrite({ current, next: structuredClone(current), projects });
  assert.deepEqual(plan.projects, projects);
  assert.deepEqual(plan.promotions, []);
});

// ---------------------------------------------------------------- HTTP routes

async function startApp(register, { agentSession = false, browserPreview = false } = {}) {
  auth.setPassword('write-point-password-123');
  const session = auth.createSession({ agentSession, browserPreview });
  const headers = {
    cookie: `cr_session=${session}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'Content-Type': 'application/json',
  };
  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use((req, _res, next) => {
    if (req.headers['x-test-mcp']) req.mcpIntegration = {};
    if (req.headers['x-test-widget']) req.widgetAccess = { installationId: 'w1' };
    next();
  });
  register(app);
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (url, method = 'GET', body, extra = {}) => {
    const res = await fetch(base + url, { method, headers: { ...headers, ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('routes: role change is human-only (403 for MCP and widget tokens); refusals are 409, never 500', async (t) => {
  baseline();
  const { call, close } = await startApp((app) => {
    registerProjectsRoutes(app, { store: store() });
    registerSettingsRoutes(app, /** @type {any} */ ({}));
  });
  t.after(close);
  const body = { workspaceId: WS_A, folder: LIB, role: 'repo' };
  assert.equal((await call('/api/projects/workspace-folders/role', 'POST', body, { 'x-test-mcp': '1' })).status, 403);
  assert.equal((await call('/api/projects/workspace-folders/role', 'POST', body, { 'x-test-widget': '1' })).status, 403);
  assert.equal(roleOf(WS_A, LIB), 'context');

  // The human panel promotes; on a project with hosts this is an access grant.
  const promoted = await call('/api/projects/workspace-folders/role', 'POST', body);
  assert.equal(promoted.status, 200);
  assert.equal(promoted.body.changed, true);
  assert.equal(roleOf(WS_A, LIB), 'repo');
  assert.equal(hostsSeenFrom(LIB).length, 1);
  const log = fs.readFileSync(path.join(DATA, 'server-agent-access.jsonl'), 'utf8');
  assert.match(log, /workspaceFolderRepoGrant/);

  // Demoting the default folder breaks I3: 409 with the structured code.
  const demote = await call('/api/projects/workspace-folders/role', 'POST', { workspaceId: WS_A, folder: SHOP, role: 'context' });
  assert.equal(demote.status, 409);
  assert.equal(demote.body.code, 'workspaceModelInvariant');

  // Deleting a project with environments: 409.
  const del = await call('/api/projects/p-shop', 'DELETE');
  assert.equal(del.status, 409);
  assert.equal(del.body.code, 'workspaceProjectHasEnvironments');

  // PATCH /api/settings: a registry refusal is 409 (I3), not 500.
  const patch = await call('/api/settings', 'PATCH', {
    workspaceSidebarConfig: { ...view().workspaceSidebarConfig, [WS_B]: { folder: LIB, folders: { [BLOG]: {}, [LIB]: {} } } },
  });
  assert.equal(patch.status, 409);
  assert.equal(patch.body.code, 'workspaceModelInvariant');
});

test('routes: project create/delete pair a registry row in v2', async (t) => {
  baseline();
  const { call, close } = await startApp((app) => registerProjectsRoutes(app, { store: store() }));
  t.after(close);
  const created = await call('/api/projects', 'POST', { name: 'Fresh', folder: FRESH, workspaceFolders: ['/ignored'] });
  assert.equal(created.status, 201);
  assert.deepEqual(created.body.project.workspaceFolders, [], 'workspaceFolders is not editable in v2');
  const rowId = created.body.project.workspaceId;
  assert.ok(view().workspaces.some((row) => row.id === rowId));
  assert.equal(roleOf(rowId, FRESH), 'repo');
  const listed = await call('/api/projects');
  const fresh = listed.body.projects.find((project) => project.id === created.body.project.id);
  assert.equal(fresh.workspace.folders[0].role, 'repo');
  assert.equal(listed.body.workspaceModel, 'v2');
  assert.equal((await call(`/api/projects/${created.body.project.id}`, 'DELETE')).status, 200);
  assert.equal(view().workspaces.some((row) => row.id === rowId), false);
});

test('F5 (round 5): POST /api/projects answers a structured 503 on a config.json failure and leaves no partial pair', async (t) => {
  baseline();
  const projectsBefore = store().list();
  const viewBefore = view();
  const { save } = failAfterRegistryCommitOnce();
  const pairs = createProjectWorkspaceService({ store: store(), dataDir: DATA, saveSettings: save, accessLog: null, log: () => {} });
  const { call, close } = await startApp((app) => registerProjectsRoutes(app, { store: store(), pairs }));
  t.after(close);
  const failed = await call('/api/projects', 'POST', { name: 'Fresh', folder: FRESH });
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, { ok: false, error: 'projectStorageUnavailable' });
  assert.deepEqual(view().workspaces, viewBefore.workspaces);
  assert.deepEqual(store().list(), projectsBefore);
  const retried = await call('/api/projects', 'POST', { name: 'Fresh', folder: FRESH });
  assert.equal(retried.status, 201);
  assert.equal(roleOf(retried.body.project.workspaceId, FRESH), 'repo');
});

test('routes: GET /api/workspaces?scan=1 answers 409 when a scanned file row conflicts', async (t) => {
  baseline();
  const scanDir = dir('scan');
  fs.writeFileSync(path.join(scanDir, 'dup.code-workspace'), JSON.stringify({ folders: [{ path: SHOP }] }));
  const previous = process.env.WORKSPACES_SCAN_DIR;
  process.env.WORKSPACES_SCAN_DIR = scanDir;
  t.after(() => { if (previous === undefined) delete process.env.WORKSPACES_SCAN_DIR; else process.env.WORKSPACES_SCAN_DIR = previous; });
  const { call, close } = await startApp((app) => registerWorkspaceRoutes(app, /** @type {any} */ ({
    projectRoot: ROOT, getCurrentWorkspace: () => null, getCurrentWorkspaceFile: () => '',
  })));
  t.after(close);
  const res = await call('/api/workspaces?scan=1');
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'workspaceModelInvariant');
});

// ---------------------------------------------------------------- review fixes (round 2)

const SHOP_ENVS_NO_HOSTS = [{ id: 'env-empty', kind: 'staging', label: 'Staging', hosts: [] }];

test('F1: an audit failure reverts the promotion (role stays context) and the call fails with a structured 503', () => {
  baseline();
  const failingLog = { append: () => { throw new Error('serverAgentAccessLogUnavailable'); } };
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, accessLog: failingLog, log: () => {} });
  assert.throws(() => service.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' }), (err) => {
    assert.equal(err.status, 503);
    assert.equal(err.code, 'workspaceRoleAuditUnavailable');
    return true;
  });
  assert.equal(roleOf(WS_A, LIB), 'context');
  assert.deepEqual(hostsSeenFrom(LIB), []);
});

test('F1: a promotion in a project with environments but no hosts is still audited', () => {
  baseline();
  const project = store().get('p-shop');
  store().update('p-shop', { ...project, environments: SHOP_ENVS_NO_HOSTS });
  const rows = [];
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, accessLog: { append: (row) => rows.push(row) }, log: () => {} });
  const out = service.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' });
  assert.equal(out.changed, true);
  assert.equal(roleOf(WS_A, LIB), 'repo');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'workspaceFolderRepoGrant');
  assert.equal(rows[0].projectId, 'p-shop');
  assert.equal(rows[0].environmentId, 'env-empty');
  assert.equal(rows[0].hostId, '');
  assert.equal(rows[0].folder, LIB);
});

test('F2: a restricted agent session (production detection) gets 403 on the role route', async (t) => {
  baseline();
  const { call, close } = await startApp((app) => registerProjectsRoutes(app, { store: store() }), { agentSession: true });
  t.after(close);
  const res = await call('/api/projects/workspace-folders/role', 'POST', { workspaceId: WS_A, folder: LIB, role: 'repo' });
  assert.equal(res.status, 403);
  assert.equal(roleOf(WS_A, LIB), 'context');
});

test('F2: an actor field in a request body never unlocks a promotion', async (t) => {
  baseline();
  const { call, close } = await startApp((app) => {
    registerProjectsRoutes(app, { store: store() });
    registerSettingsRoutes(app, /** @type {any} */ ({}));
  });
  t.after(close);
  const sidebar = view().workspaceSidebarConfig;
  const spoofed = {
    ...sidebar,
    [WS_A]: { ...sidebar[WS_A], folders: { ...sidebar[WS_A].folders, [LIB]: { role: 'repo' } } },
  };
  const patch = await call('/api/settings', 'PATCH', {
    workspaceSidebarConfig: spoofed, workspaceRoleActor: 'human', actor: 'human', roleActor: 'human',
  });
  // The save itself succeeds; the stub route context cannot build the full settings
  // response afterwards, so only the persisted state is asserted here.
  assert.notEqual(patch.status, 403, 'an ignored promotion is not an error');
  assert.equal(roleOf(WS_A, LIB), 'context', 'the settings merge ignores a promotion whatever the body says');
  assert.deepEqual(hostsSeenFrom(LIB), []);
  // The write point itself refuses a promotion without the actor option, even with actor-like keys in settings.
  const settings = loadSettings();
  settings.workspaceSidebarConfig[WS_A].folders[LIB].role = 'repo';
  settings.workspaceRoleActor = 'human';
  assertRefused(() => saveSettings(settings), 403, 'workspaceRoleChangeDenied');
  assert.equal(roleOf(WS_A, LIB), 'context');
});

test('F3: a restored row cannot adopt a dangling project with environments (403); nothing is written', async () => {
  baseline();
  const RESTORED = 'cretli:ws:dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const doc = JSON.parse(fs.readFileSync(projectsFile(), 'utf8'));
  doc.projects.push({ id: 'p-orphan', name: 'Orphan', slug: 'orphan', workspaceId: RESTORED, workspaceFolders: [], environments: HOSTS_ENV.map((env) => ({ ...env, hosts: [{ id: 'orphan-web', alias: 'orphan-web', hostname: 'o.example.com' }] })) });
  fs.writeFileSync(projectsFile(), JSON.stringify(doc));
  const before = fs.readFileSync(projectsFile(), 'utf8');
  const backupDoc = backup.buildSettingsDocument({ includeMachine: true });
  backupDoc.sections.workspaces = { workspaces: [{ id: RESTORED, kind: 'folders', label: 'Orphan' }], workspaceSidebarConfig: { [RESTORED]: { label: 'Orphan' } } };
  const preview = backup.previewImport({ document: backupDoc });
  await assert.rejects(backup.applyImport({ previewId: preview.previewId, sections: ['workspaces'], workspaceMapping: { [RESTORED]: FRESH } }), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, 'WORKSPACE_REFUSED');
    assert.equal(err.extra.refusal.code, 'workspaceRoleChangeDenied');
    assert.equal(err.extra.refusal.details.reason, 'adoptProjectWithEnvironments');
    return true;
  });
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), before);
  assert.equal(view().workspaces.some((row) => row.id === RESTORED), false);
  assert.deepEqual(hostsSeenFrom(FRESH), []);

  // Pure guard: the same adoption by a human is a recorded promotion; a project without environments is adopted silently.
  const current = { workspaces: [], workspaceSidebarConfig: {} };
  const next = { workspaces: [{ id: RESTORED, kind: 'folders' }], workspaceSidebarConfig: { [RESTORED]: { folder: FRESH } } };
  const orphan = { id: 'p-orphan', name: 'Orphan', slug: 'orphan', workspaceId: RESTORED, workspaceFolders: [], environments: HOSTS_ENV };
  const human = planWorkspaceWrite({ current, next, projects: [orphan], roleActor: 'human' });
  assert.equal(human.promotions.length, 1);
  assert.equal(human.promotions[0].projectId, 'p-orphan');
  const bare = planWorkspaceWrite({ current, next, projects: [{ ...orphan, environments: [] }] });
  assert.deepEqual(bare.createdProjectIds, []);
});

// ---------------------------------------------------------------- review fixes (round 4)

function auditRows() {
  const file = path.join(DATA, 'audit-test.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function fileAccessLog() {
  const file = path.join(DATA, 'audit-test.jsonl');
  fs.rmSync(file, { force: true });
  return { append: (row) => fs.appendFileSync(file, `${JSON.stringify(row)}\n`) };
}

test('F1 (round 4): a config.json failure after the registry commit leaves no unaudited repo access', () => {
  baseline();
  let failed = false;
  // The real save commits SQLite first; the injected failure stands for the config.json write after it.
  const flakySave = (settings, options = {}) => {
    saveSettings(settings, options);
    if (options.workspaceRoleActor === 'human' && !failed) {
      failed = true;
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
  };
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, saveSettings: flakySave, accessLog: fileAccessLog(), log: () => {} });
  assert.throws(() => service.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' }), (err) => {
    assert.equal(err.status, 503);
    assert.equal(err.code, 'workspaceRoleSaveFailed');
    return true;
  });
  assert.equal(failed, true);
  assert.equal(roleOf(WS_A, LIB), 'context', 'the committed promotion is reverted');
  assert.deepEqual(hostsSeenFrom(LIB), []);
  const kinds = auditRows().map((row) => row.kind);
  assert.deepEqual(kinds, ['workspaceFolderRepoGrant', 'workspaceFolderRepoGrantFailed'], 'the attempt is audited before it can take effect');
});

test('F1 (round 4): the audit entry is written before the promotion; a retry on a repo folder re-records it', () => {
  baseline();
  const service = createProjectWorkspaceService({ store: store(), dataDir: DATA, accessLog: fileAccessLog(), log: () => {} });
  assert.equal(service.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' }).changed, true);
  assert.equal(auditRows().length, 1);
  const again = service.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' });
  assert.equal(again.changed, false);
  assert.equal(auditRows().length, 2, 'a repeated promotion never succeeds without an audit entry');
  const failing = createProjectWorkspaceService({ store: store(), dataDir: DATA, accessLog: { append: () => { throw new Error('down'); } }, log: () => {} });
  assert.throws(() => failing.setFolderRole({ workspaceId: WS_A, folder: LIB, role: 'repo' }), (err) => err.code === 'workspaceRoleAuditUnavailable');
});

test('F3 (round 4): first write of a fresh store cannot take over a project with environments without a human actor', () => {
  closeAllWorkspacesStores();
  for (const name of fs.readdirSync(DATA)) {
    if (name.startsWith('workspaces.sqlite')) fs.rmSync(path.join(DATA, name), { force: true });
  }
  fs.writeFileSync(projectsFile(), JSON.stringify({
    version: 1,
    meta: { instanceId: '', workspaceModel: 'v2' },
    projects: [{ id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: [], environments: HOSTS_ENV }],
  }));
  const before = fs.readFileSync(projectsFile(), 'utf8');
  const restored = {
    workspaces: [{ id: WS_A, kind: 'folders' }],
    workspaceSidebarConfig: { [WS_A]: { folder: SHOP, folders: { [SHOP]: { role: 'repo' }, [FRESH]: { role: 'repo' } } } },
  };
  assertRefused(() => replaceWorkspaceSettings(DATA, structuredClone(restored)), 403, 'workspaceRoleChangeDenied');
  assert.equal(fs.readFileSync(projectsFile(), 'utf8'), before);
  assert.equal(readWorkspaceSettingsView(DATA).workspaces, undefined, 'nothing written');
  assert.deepEqual(hostsSeenFrom(FRESH), []);
  // A project without environments is still taken over as it is.
  const plan = planWorkspaceWrite({
    current: {}, next: restored, takeover: true,
    projects: [{ id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: [], environments: [] }],
  });
  assert.equal(plan.sidebar[WS_A].folders[FRESH].role, 'repo');
  const human = planWorkspaceWrite({
    current: {}, next: restored, takeover: true, roleActor: 'human',
    projects: [{ id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: [], environments: HOSTS_ENV }],
  });
  assert.equal(human.promotions.length, 2, 'a human takeover records every repo folder as a grant');
});

test('F4: a Browser preview session cannot change a folder role (403); a human session can', async (t) => {
  baseline();
  const preview = await startApp((app) => registerProjectsRoutes(app, { store: store() }), { browserPreview: true });
  t.after(preview.close);
  const body = { workspaceId: WS_A, folder: LIB, role: 'repo' };
  // The session itself is valid (reads pass); only the role route refuses it.
  assert.equal((await preview.call('/api/projects')).status, 200);
  const res = await preview.call('/api/projects/workspace-folders/role', 'POST', body);
  assert.equal(res.status, 403);
  assert.equal(res.body.error, 'sessionRequired');
  assert.equal(roleOf(WS_A, LIB), 'context');
  const human = await startApp((app) => registerProjectsRoutes(app, { store: store() }));
  t.after(human.close);
  assert.equal((await human.call('/api/projects/workspace-folders/role', 'POST', body)).status, 200);
  assert.equal(roleOf(WS_A, LIB), 'repo');
});
