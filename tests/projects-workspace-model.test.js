/**
 * Unified project model, stage 1: folder roles, the shared project <-> folder
 * resolver, invariants I1-I3, the `meta.workspaceModel` marker, and legacy-mode
 * equivalence of every consumer that used to filter by `project.workspaceFolders`.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { samePath } from '../lib/same-path.js';
import { createProjectStore, ProjectStoreError } from '../lib/projects/store.js';
import {
  checkWorkspaceModelInvariants,
  enforceWorkspaceModelInvariants,
  isWorkspaceModelV2,
  listProjectsForFolder,
  listProjectsForFolderFromStore,
  loadWorkspaceModelContext,
  projectRepoFolders,
  resolveProjectForFolder,
  resolveProjectWorkspace,
  WORKSPACE_MODEL_V2,
} from '../lib/projects/workspace-model.js';
import { findProjectForWorkspace, listProjectsForWorkspace, projectHasWorkspace } from '../lib/projects/service.js';
import { pickConnectWorkspace } from '../lib/projects/connect.js';
import { resolveCompanionContext } from '../lib/companion/companion-resolve.js';
import { listRegisteredWorkspacesForFolder } from '../lib/workspace-registry-service.js';
import { folderRole, mergeWorkspaceSidebarConfig, sanitizeWorkspaceSidebarConfig } from '../lib/persist/settings-sidebar.js';
import { closeAllWorkspacesStores, readWorkspaceSettingsView, replaceWorkspaceSettings } from '../lib/persist/workspaces-store.js';
import { resolveTodoHome } from '../lib/todo-home.js';
import { resolveWorkspaceScope } from '../lib/workspace-scope.js';
import { resolveBrowserPolicy, resolveBrowserPolicyKey, setWorkspacePolicy } from '../lib/browser/policy-store.js';

const WS_A = 'cretli:ws:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WS_B = 'cretli:ws:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Two folder workspaces sharing `/srv/lib`; roles as given. */
function settingsWith(roles = {}) {
  const meta = (folder, extra = {}) => ({ ...extra, ...(roles[folder] ? { role: roles[folder] } : {}) });
  return {
    workspaces: [{ id: WS_A, kind: 'folders' }, { id: WS_B, kind: 'folders' }],
    workspaceSidebarConfig: {
      [WS_A]: {
        folder: '/srv/shop',
        folders: {
          '/srv/shop': meta('/srv/shop'),
          '/srv/shop-old': meta('/srv/shop-old', { enabled: false }),
          '/srv/lib': meta('/srv/lib'),
        },
      },
      [WS_B]: { folder: '/srv/blog', folders: { '/srv/blog': meta('/srv/blog'), '/srv/lib': meta('/srv/lib') } },
    },
  };
}

const ROLES_V2 = { '/srv/shop': 'repo', '/srv/shop-old': 'repo', '/srv/lib': 'context', '/srv/blog': 'repo' };

const PROJECTS = [
  { id: 'p-shop', name: 'Shop', slug: 'shop', workspaceId: WS_A, workspaceFolders: ['/srv/shop', '/srv/lib'], environments: [] },
  { id: 'p-blog', name: 'Blog', slug: 'blog', workspaceId: WS_B, workspaceFolders: ['/srv/blog/', '/srv/lib'], environments: [] },
  { id: 'p-none', name: 'None', slug: 'none', workspaceFolders: [], environments: [] },
];

const FOLDERS = ['/srv/shop', '/srv/shop/', '/srv/shop-old', '/srv/lib', '/srv/blog', '/srv/other', '', '  '];

// ---------------------------------------------------------------- roles

test('folder role: only an explicit repo is repo; a missing or unknown role is context', () => {
  assert.equal(folderRole({ role: 'repo' }), 'repo');
  assert.equal(folderRole({ role: 'context' }), 'context');
  assert.equal(folderRole({}), 'context');
  assert.equal(folderRole({ role: 'owner' }), 'context');
  assert.equal(folderRole(undefined), 'context');
  const clean = sanitizeWorkspaceSidebarConfig({ x: { folders: { '/a': { role: 'repo' }, '/b': { role: 'bogus' } } } });
  assert.deepEqual(clean.x.folders, { '/a': { role: 'repo' }, '/b': {} });
});

test('sidebar merge keeps a stored role when the client omits it, and applies an explicit one', () => {
  const existing = { [WS_A]: { folders: { '/srv/shop': { role: 'repo' }, '/srv/lib': { role: 'context' } } } };
  const echoed = mergeWorkspaceSidebarConfig(existing, { [WS_A]: { folders: { '/srv/shop': { enabled: false }, '/srv/lib': {}, '/srv/new': {} } } });
  assert.deepEqual(echoed[WS_A].folders, {
    '/srv/shop': { enabled: false, role: 'repo' },
    '/srv/lib': { role: 'context' },
    '/srv/new': {},
  });
  const changed = mergeWorkspaceSidebarConfig(existing, { [WS_A]: { folders: { '/srv/shop': { role: 'context' } } } });
  assert.equal(changed[WS_A].folders['/srv/shop'].role, 'context');
});

test('workspaces store: the folder role survives a save / load round trip; no role stays unset', () => {
  const dataDir = tempDir('cretli-ws-role-');
  try {
    replaceWorkspaceSettings(dataDir, settingsWith(ROLES_V2));
    const view = readWorkspaceSettingsView(dataDir);
    assert.equal(view.workspaceSidebarConfig[WS_A].folders['/srv/shop'].role, 'repo');
    assert.equal(view.workspaceSidebarConfig[WS_A].folders['/srv/lib'].role, 'context');
    replaceWorkspaceSettings(dataDir, settingsWith({}));
    const plain = readWorkspaceSettingsView(dataDir);
    assert.equal(plain.workspaceSidebarConfig[WS_A].folders['/srv/shop'].role, undefined);
    assert.equal(folderRole(plain.workspaceSidebarConfig[WS_A].folders['/srv/shop']), 'context');
  } finally {
    closeAllWorkspacesStores();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- marker and fields

test('project fields: workspaceId and relatedProjectIds are validated and omitted when empty', () => {
  const { store } = { store: createProjectStore({ dataDir: tempDir('cretli-projects-fields-') }) };
  const lib = store.create({ name: 'Lib' });
  assert.equal('workspaceId' in lib, false);
  assert.equal('relatedProjectIds' in lib, false);
  const shop = store.create({ name: 'Shop', workspaceId: WS_A, relatedProjectIds: [lib.id, lib.id] });
  assert.equal(shop.workspaceId, WS_A);
  assert.deepEqual(shop.relatedProjectIds, [lib.id]);
  assert.throws(() => store.create({ name: 'Bad', relatedProjectIds: ['not an id!'] }),
    (err) => err instanceof ProjectStoreError && err.code === 'projectInvalid');
  assert.throws(() => store.update(shop.id, { relatedProjectIds: [shop.id] }),
    (err) => err instanceof ProjectStoreError && err.field === 'relatedProjectIds');
  // Omitted on update: kept. Empty string: cleared.
  assert.equal(store.update(shop.id, { notes: 'n' }).workspaceId, WS_A);
  assert.equal('workspaceId' in store.update(shop.id, { workspaceId: '' }), false);
});

test('marker: meta.workspaceModel is preserved by every project save', () => {
  const dataDir = tempDir('cretli-projects-marker-');
  const store = createProjectStore({ dataDir });
  const readMeta = () => JSON.parse(fs.readFileSync(store.file, 'utf8')).meta;
  assert.equal(store.workspaceModel(), '');
  assert.equal(isWorkspaceModelV2(dataDir), false);
  const project = store.create({ name: 'Shop', environments: [{ kind: 'production', label: 'Prod', hosts: [{ alias: 'web', hostname: 'web.example.com' }] }] });
  store.setWorkspaceModel(WORKSPACE_MODEL_V2);
  const instanceId = readMeta().instanceId;
  assert.equal(readMeta().workspaceModel, 'v2');
  const hostId = project.environments[0].hosts[0].id;
  const envId = project.environments[0].id;
  // create, update, host mutation, environment policy, remove: the marker stays.
  const other = store.create({ name: 'Blog' });
  store.update(project.id, { notes: 'edited' });
  store.addHostKeyFingerprint(hostId, `SHA256:${'A'.repeat(43)}`);
  store.setEnvironmentAgentRead(envId, 'audit');
  store.remove(other.id);
  assert.deepEqual(readMeta(), { instanceId, workspaceModel: 'v2' });
  assert.equal(store.workspaceModel(), 'v2');
  assert.equal(isWorkspaceModelV2(dataDir), true);
  // Unknown meta keys written by a newer build survive too.
  const doc = JSON.parse(fs.readFileSync(store.file, 'utf8'));
  doc.meta.futureKey = 'x';
  fs.writeFileSync(store.file, JSON.stringify(doc));
  store.update(project.id, { notes: 'again' });
  assert.equal(readMeta().futureKey, 'x');
  assert.equal(readMeta().workspaceModel, 'v2');
  store.setWorkspaceModel('');
  assert.equal('workspaceModel' in readMeta(), false);
  assert.equal(isWorkspaceModelV2(dataDir), false);
  assert.throws(() => store.setWorkspaceModel('v9'), (err) => err.code === 'projectInvalid');
});

test('marker: an unknown marker value makes the registry unavailable instead of guessing', () => {
  const dataDir = tempDir('cretli-projects-marker-bad-');
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({ version: 1, meta: { instanceId: '', workspaceModel: 'v7' }, projects: [] }));
  assert.throws(() => createProjectStore({ dataDir }).list(), (err) => err.code === 'projectStorageUnavailable');
  assert.equal(isWorkspaceModelV2(dataDir), false);
});

// ---------------------------------------------------------------- resolver

test('resolver v2: enabled and disabled repo folders resolve, context and role-less folders do not', () => {
  const ctx = { v2: true, settings: settingsWith(ROLES_V2) };
  assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/shop', ctx).map((p) => p.id), ['p-shop']);
  assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/shop-old', ctx).map((p) => p.id), ['p-shop'], 'disabled repo counts');
  assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/lib', ctx), [], 'context grants nothing');
  assert.equal(resolveProjectForFolder(PROJECTS, '/srv/blog', ctx)?.id, 'p-blog');
  assert.equal(resolveProjectForFolder(PROJECTS, '/srv/other', ctx), null);
  // No role field at all = context: nothing resolves in v2.
  const roleless = { v2: true, settings: settingsWith({}) };
  for (const folder of FOLDERS) assert.deepEqual(listProjectsForFolder(PROJECTS, folder, roleless), [], folder);
  // workspaceFolders is ignored in v2.
  assert.deepEqual(listProjectsForFolder([{ ...PROJECTS[0], workspaceId: '' }], '/srv/shop', ctx), []);
});

test('resolver v2: a project paired through an alias resolves to its row', () => {
  const ctx = { v2: true, settings: settingsWith(ROLES_V2), resolveAlias: (ref) => (ref === 'old-id' ? WS_A : '') };
  const aliased = [{ ...PROJECTS[0], workspaceId: 'old-id' }];
  assert.deepEqual(listProjectsForFolder(aliased, '/srv/shop', ctx).map((p) => p.id), ['p-shop']);
  assert.deepEqual(projectRepoFolders(aliased[0], ctx), ['/srv/shop', '/srv/shop-old']);
});

test('resolver legacy: workspaceFolders decide and roles are ignored', () => {
  for (const roles of [{}, ROLES_V2]) {
    const ctx = { v2: false, settings: settingsWith(roles) };
    assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/lib', ctx).map((p) => p.id), ['p-shop', 'p-blog']);
    assert.equal(resolveProjectForFolder(PROJECTS, '/srv/lib', ctx), null, 'ambiguous is never guessed');
    assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/shop-old', ctx), []);
    assert.deepEqual(listProjectsForFolder(PROJECTS, '/srv/blog', ctx).map((p) => p.id), ['p-blog']);
  }
});

test('projectRepoFolders: v2 lists repo folders default first; legacy returns workspaceFolders', () => {
  const ctx = { v2: true, settings: settingsWith(ROLES_V2) };
  assert.deepEqual(projectRepoFolders(PROJECTS[0], ctx), ['/srv/shop', '/srv/shop-old']);
  assert.deepEqual(projectRepoFolders(PROJECTS[2], ctx), []);
  assert.deepEqual(projectRepoFolders(PROJECTS[1], {}), ['/srv/blog/', '/srv/lib']);
  assert.deepEqual(resolveProjectWorkspace(PROJECTS[0], ctx.settings, ctx), { workspaceId: WS_A, workspaceFolder: '/srv/shop' });
});

// ---------------------------------------------------------------- legacy equivalence (before == after)

/** The six consumer filters exactly as they were before the shared resolver. */
const BEFORE = {
  projectHasWorkspace(project, workspaceFolder) {
    const folder = String(workspaceFolder || '').trim();
    if (!folder) return false;
    return (Array.isArray(project?.workspaceFolders) ? project.workspaceFolders : [])
      .some((entry) => samePath(String(entry || ''), folder));
  },
  rowsFor(projects, folder) {
    return projects.filter((p) => (p.workspaceFolders || []).some((f) => samePath(f, folder)));
  },
  agentAccess(projects, folder) {
    return projects.filter((p) => (p.workspaceFolders || []).some((entry) => samePath(entry, folder)));
  },
  projectWorkspace(project, settings) {
    for (const folder of project?.workspaceFolders || []) {
      const matches = listRegisteredWorkspacesForFolder(settings, folder);
      if (matches.length === 1) return { workspaceId: matches[0].id, workspaceFolder: folder };
    }
    return { workspaceId: '', workspaceFolder: '' };
  },
  pickConnectWorkspace(project, currentFolder) {
    const folders = Array.isArray(project?.workspaceFolders) ? project.workspaceFolders.filter(Boolean) : [];
    if (!folders.length) return '';
    const current = String(currentFolder || '').trim();
    if (current) {
      const match = folders.find((folder) => samePath(folder, current));
      if (match) return match;
    }
    return folders[0];
  },
};

function legacyStore(projects) {
  const dataDir = tempDir('cretli-projects-legacy-');
  fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({ version: 1, meta: { instanceId: '' }, projects }));
  return { dataDir, store: createProjectStore({ dataDir }) };
}

test('legacy equivalence: the six consumers match their previous filters', () => {
  const { dataDir, store } = legacyStore(PROJECTS);
  assert.equal(loadWorkspaceModelContext(dataDir).v2, false);
  for (const roles of [{}, ROLES_V2]) {
    const settings = settingsWith(roles);
    for (const folder of FOLDERS) {
      const ids = (list) => list.map((p) => p.id);
      // 1. lib/projects/service.js (also behind 6. lib/mcp/builtin/project-tools.js)
      for (const project of PROJECTS) assert.equal(projectHasWorkspace(project, folder), BEFORE.projectHasWorkspace(project, folder), folder);
      assert.deepEqual(ids(listProjectsForWorkspace(store, folder)), ids(PROJECTS.filter((p) => BEFORE.projectHasWorkspace(p, folder))), folder);
      assert.equal(findProjectForWorkspace(store, folder, 'shop')?.id, PROJECTS.filter((p) => BEFORE.projectHasWorkspace(p, folder)).find((p) => p.slug === 'shop')?.id);
      // 2. server-tools rowsFor and 3. servers-routes agent-access share listProjectsForFolderFromStore.
      assert.deepEqual(ids(listProjectsForFolderFromStore(store, folder)), ids(BEFORE.rowsFor(PROJECTS, folder)), folder);
      assert.deepEqual(ids(listProjectsForFolderFromStore(store, folder)), ids(BEFORE.agentAccess(PROJECTS, folder)), folder);
      // 5. lib/projects/connect.js
      for (const project of PROJECTS) assert.equal(pickConnectWorkspace(project, folder), BEFORE.pickConnectWorkspace(project, folder));
    }
    // 4. lib/companion/companion-resolve.js
    for (const project of PROJECTS) {
      assert.deepEqual(resolveProjectWorkspace(project, settings, { v2: false }), BEFORE.projectWorkspace(project, settings));
    }
    const companionProjects = PROJECTS.map((p) => ({ ...p, triggers: { packages: ['com.example'], urls: [], screens: [] } }));
    const matches = resolveCompanionContext({ projects: companionProjects, settings, context: { packageName: 'com.example' }, workspaceModel: { v2: false } });
    assert.deepEqual(matches.map((m) => [m.projectId, m.workspaceId, m.workspaceFolder]),
      companionProjects.map((p) => [p.id, BEFORE.projectWorkspace(p, settings).workspaceId, BEFORE.projectWorkspace(p, settings).workspaceFolder]));
  }
});

test('legacy equivalence: todo-home, workspace scope and browser policy ignore roles', () => {
  const dataDir = tempDir('cretli-policy-legacy-');
  setWorkspacePolicy(dataDir, WS_A, { allowExternalBrowser: true });
  for (const roles of [{}, ROLES_V2]) {
    const settings = settingsWith(roles);
    const home = resolveTodoHome({ workspaceFolder: '/srv/lib' }, {
      registry: settings.workspaces, sidebarConfig: settings.workspaceSidebarConfig, existsSet: new Set(['/srv/shop', '/srv/blog', '/srv/lib']),
    });
    assert.deepEqual(home, { ok: false, code: 'workspace_required', candidates: [WS_A, WS_B] });
    const scope = resolveWorkspaceScope({ workspaceFolder: '/srv/lib' }, settings, { workspaceModelV2: false });
    assert.equal(scope.ambiguous, true);
    assert.equal(resolveWorkspaceScope({ workspaceFolder: '/srv/lib' }, settings).ambiguous, true, 'default mode is legacy here');
    // Only WS_A has a policy, so the folder key inherits it in legacy whatever the roles.
    assert.equal(resolveBrowserPolicyKey(dataDir, '/srv/lib', settings), WS_A);
    assert.equal(resolveBrowserPolicy(dataDir, '/srv/shop', settings).allowExternalBrowser, true);
  }
});

// ---------------------------------------------------------------- v2 skips context candidates

test('v2: todo-home, workspace scope and browser policy skip context folders', () => {
  const settings = settingsWith({ ...ROLES_V2, '/srv/lib': 'context' });
  // /srv/lib is repo in WS_B only (I2 allows one owner) and context in WS_A.
  settings.workspaceSidebarConfig[WS_B].folders['/srv/lib'].role = 'repo';
  const home = resolveTodoHome({ workspaceFolder: '/srv/lib' }, {
    registry: settings.workspaces, sidebarConfig: settings.workspaceSidebarConfig,
    existsSet: new Set(['/srv/shop', '/srv/blog', '/srv/lib']), workspaceModelV2: true,
  });
  assert.equal(home.ok, true);
  assert.equal(home.workspaceId, WS_B);
  const scope = resolveWorkspaceScope({ workspaceFolder: '/srv/lib' }, settings, { workspaceModelV2: true });
  assert.equal(scope.ambiguous, false);
  assert.equal(scope.workspaceId, WS_B);

  const dataDir = tempDir('cretli-policy-v2-');
  const store = createProjectStore({ dataDir });
  store.setWorkspaceModel(WORKSPACE_MODEL_V2);
  setWorkspacePolicy(dataDir, WS_A, { allowExternalBrowser: true });
  // WS_A has the policy but /srv/lib is only context there: nothing is inherited.
  assert.equal(resolveBrowserPolicyKey(dataDir, '/srv/lib', settings), '/srv/lib');
  assert.equal(resolveBrowserPolicy(dataDir, '/srv/lib', settings).allowExternalBrowser, false);
  // The repo folder of WS_A still inherits it.
  assert.equal(resolveBrowserPolicyKey(dataDir, '/srv/shop', settings), WS_A);
  assert.equal(resolveBrowserPolicy(dataDir, '/srv/shop', settings).allowExternalBrowser, true);
});

test('v2 from the store: consumers read the marker and the workspaces store of the data dir', () => {
  const dataDir = tempDir('cretli-projects-v2-');
  try {
    fs.writeFileSync(path.join(dataDir, 'projects.json'), JSON.stringify({ version: 1, meta: { instanceId: '', workspaceModel: 'v2' }, projects: PROJECTS }));
    replaceWorkspaceSettings(dataDir, settingsWith(ROLES_V2));
    const store = createProjectStore({ dataDir });
    assert.deepEqual(listProjectsForWorkspace(store, '/srv/shop-old').map((p) => p.id), ['p-shop']);
    assert.deepEqual(listProjectsForWorkspace(store, '/srv/lib'), [], 'legacy would have shown two projects');
    assert.equal(findProjectForWorkspace(store, '/srv/blog', 'blog')?.id, 'p-blog');
  } finally {
    closeAllWorkspacesStores();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- invariants

function cleanModel() {
  return {
    projects: PROJECTS.slice(0, 2),
    settings: settingsWith(ROLES_V2),
  };
}

test('invariants: a consistent model has no violations', () => {
  assert.deepEqual(checkWorkspaceModelInvariants(cleanModel()), []);
});

test('I1: rows and projects pair one to one', () => {
  const model = cleanModel();
  const codes = (input) => checkWorkspaceModelInvariants(input).filter((v) => v.invariant === 'I1').map((v) => v.code).sort();
  assert.deepEqual(codes({ ...model, projects: [model.projects[0]] }), ['workspace_without_project']);
  assert.deepEqual(codes({ ...model, projects: [...model.projects, { id: 'p-x', workspaceId: WS_A }] }), ['workspace_multiple_projects']);
  assert.deepEqual(codes({ ...model, projects: [...model.projects, { id: 'p-y' }] }), ['project_without_workspace']);
  assert.deepEqual(codes({ ...model, projects: [...model.projects, { id: 'p-z', workspaceId: 'cretli:ws:gone' }] }), ['project_workspace_unknown']);
});

test('I2: a repo path (enabled or disabled) has at most one owner', () => {
  const model = cleanModel();
  model.settings.workspaceSidebarConfig[WS_B].folders['/srv/shop-old'] = { enabled: false, role: 'repo' };
  const violations = checkWorkspaceModelInvariants(model).filter((v) => v.invariant === 'I2');
  assert.deepEqual(violations, [{ invariant: 'I2', code: 'repo_folder_shared', folder: '/srv/shop-old', workspaceIds: [WS_A, WS_B] }]);
  // The same path as context in a second row is fine.
  const ok = cleanModel();
  ok.settings.workspaceSidebarConfig[WS_B].folders['/srv/shop'] = { role: 'context' };
  assert.deepEqual(checkWorkspaceModelInvariants(ok), []);
});

test('I3: the default folder of a row has the repo role', () => {
  const pinned = cleanModel();
  pinned.settings.workspaceSidebarConfig[WS_A].folders['/srv/shop'].role = 'context';
  assert.deepEqual(checkWorkspaceModelInvariants(pinned).filter((v) => v.invariant === 'I3'),
    [{ invariant: 'I3', code: 'default_folder_not_repo', workspaceId: WS_A, folder: '/srv/shop' }]);
  // Without a pinned folder the first enabled folder is the default.
  const unpinned = cleanModel();
  delete unpinned.settings.workspaceSidebarConfig[WS_B].folder;
  delete unpinned.settings.workspaceSidebarConfig[WS_B].folders['/srv/blog'].role;
  assert.deepEqual(checkWorkspaceModelInvariants(unpinned).filter((v) => v.invariant === 'I3').map((v) => v.folder), ['/srv/blog']);
});

test('invariants: legacy mode only warns, v2 refuses with 409', () => {
  const broken = { ...cleanModel(), projects: [] };
  const warnings = [];
  const violations = enforceWorkspaceModelInvariants(broken, { v2: false, warn: (message, detail) => warnings.push([message, detail]) });
  assert.equal(violations.length, 2);
  assert.equal(warnings.length, 1);
  assert.throws(() => enforceWorkspaceModelInvariants(broken, { v2: true }),
    (err) => err instanceof ProjectStoreError && err.status === 409 && err.code === 'workspaceModelInvariant' && err.violations.length === 2);
  assert.deepEqual(enforceWorkspaceModelInvariants(cleanModel(), { v2: true }), []);
});
