/**
 * Regression suite for project modules, bounded discovery with evidence,
 * persistent candidate dismissal, safe path/symlink/worktree resolution,
 * cross-workspace moduleId isolation, and chat context selection precedence.
 */

import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { createProjectStore } from '../lib/projects/store.js';
import { createProjectModuleService } from '../lib/projects/module-service.js';
import {
  MODULE_MANIFEST_VERSION,
  assertManifestRepoBounds,
  getProjectModuleManifest,
  normalizeModuleEntry,
  moduleIdentity,
  resolveChatModuleContext,
  resolveSafeModulePath,
  sameModuleIdentity,
} from '../lib/projects/modules.js';
import { discoverProjectModules } from '../lib/projects/module-discovery.js';
import { registerProjectsRoutes } from '../lib/routes/projects-routes.js';
import { applyChatUpdates, planAddChat } from '../lib/persist/chats-backend-domain.js';
import { toChatListDto } from '../lib/chat-list-dto.js';
import {
  candidateToModuleDraft,
  draftToModulePayload,
  moduleErrorKey,
} from '../app_front/features/projects/projectModules.js';

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createMixedRepo() {
  const repo = mkTempDir('cretli-mod-repo-');
  // Simulate a git worktree `.git` file (not a directory).
  writeText(path.join(repo, '.git'), 'gitdir: /tmp/fake-gitdir\n');
  // Two Android modules in one repo.
  writeText(
    path.join(repo, 'apps/driver/build.gradle.kts'),
    'plugins { id("com.android.application") }\nandroid { applicationId = "com.example.driver" }\n',
  );
  writeText(path.join(repo, 'apps/driver/src/main/AndroidManifest.xml'), '<manifest package="com.example.driver"/>');
  writeText(
    path.join(repo, 'apps/customer/build.gradle'),
    'apply plugin: "com.android.application"\nandroid { applicationId "com.example.customer" }\n',
  );
  // Web module.
  writeText(
    path.join(repo, 'web/package.json'),
    JSON.stringify({ name: 'shop-web', scripts: { dev: 'vite', build: 'vite build', test: 'vitest' }, devDependencies: { vite: '^5.0.0' } }),
  );
  writeText(path.join(repo, 'web/vite.config.ts'), 'export default {};\n');
  // Firmware module.
  writeText(
    path.join(repo, 'firmware/esp32/platformio.ini'),
    '[env:esp32dev]\nplatform = espressif32\nboard = esp32dev\n',
  );
  // Ignored dependency & build output dirs (must be skipped).
  writeText(
    path.join(repo, 'node_modules/fake-web/package.json'),
    JSON.stringify({ name: 'ignored-dep', scripts: { dev: 'vite' }, devDependencies: { vite: '^5.0.0' } }),
  );
  writeText(
    path.join(repo, 'build/generated/build.gradle'),
    'apply plugin: "com.android.application"\n',
  );
  return repo;
}

test('unconfigured project without moduleManifest stays compatible', () => {
  const dataDir = mkTempDir('cretli-mod-unconf-');
  const repo = mkTempDir('cretli-mod-empty-');
  const store = createProjectStore({ dataDir });
  const project = store.create({
    name: 'Legacy Project',
    workspaceId: 'ws-legacy',
    workspaceFolders: [repo],
    environments: [{ kind: 'production', label: 'Prod', hosts: [] }],
  });

  assert.equal(project.moduleManifest, undefined);
  assert.deepEqual(getProjectModuleManifest(project), {
    version: MODULE_MANIFEST_VERSION,
    defaultModuleId: '',
    modules: [],
    dismissedCandidates: [],
  });

  const resolved = resolveChatModuleContext({ project, chat: { id: 'c1', workspaceId: 'ws-legacy', workspaceFolder: repo } });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.source, 'none');
  assert.equal(resolved.module, null);
  assert.equal(project.environments.length, 1);
  assert.equal(project.environments[0].kind, 'production');
});

test('Web module profile binds app IDs, route and project task labels with bounded input', () => {
  const repo = mkTempDir('cretli-web-module-');
  const input = { id: 'shop', name: 'Shop', repoFolder: repo, relativePath: '.', capabilities: ['web'], runProfiles: [],
    web: { frontendAppId: 'shop-dev', apiAppId: 'shared-api', serviceAppIds: ['search'], route: '/cart', tasks: { build: 'Build shop', lint: 'Lint shop', test: 'Test shop', dev: 'Dev shop', e2e: 'E2E shop' } } };
  assert.deepEqual(normalizeModuleEntry(input, 'module').web, input.web);
  assert.deepEqual(draftToModulePayload({ ...input }).web, input.web);
  for (const invalid of ['//evil.example', '/x#fragment', '/x?query', '/x\\redirect']) {
    assert.throws(() => normalizeModuleEntry({ ...input, web: { ...input.web, route: invalid } }, 'module'));
  }
  assert.throws(() => normalizeModuleEntry({ ...input, web: { ...input.web, serviceAppIds: ['shared-api'] } }, 'module'));
  assert.throws(() => normalizeModuleEntry({ ...input, capabilities: ['android'] }, 'module'));
});

test('two Android modules in one repo and two modules in the same directory stay distinct', () => {
  const dataDir = mkTempDir('cretli-mod-multi-');
  const repo = createMixedRepo();
  const store = createProjectStore({ dataDir });
  const service = createProjectModuleService({ store, dataDir });

  const project = store.create({
    name: 'Fleet Suite',
    workspaceId: 'ws-fleet',
    workspaceFolders: [repo],
    environments: [
      { kind: 'local', label: 'Local', hosts: [] },
      { kind: 'staging', label: 'Staging', hosts: [] },
      { kind: 'production', label: 'Prod', hosts: [] },
    ],
  });

  const saved = service.saveManifest(project.id, {
    version: 1,
    defaultModuleId: 'android-driver',
    modules: [
      {
        id: 'android-driver',
        name: 'Driver App',
        repoFolder: repo,
        relativePath: 'apps/driver',
        capabilities: ['android'],
        runProfiles: [{ id: 'debug', label: 'Debug', kind: 'build', command: './gradlew :apps:driver:assembleDebug' }],
      },
      {
        id: 'android-customer',
        name: 'Customer App',
        repoFolder: repo,
        relativePath: 'apps/customer',
        capabilities: ['android'],
        runProfiles: [{ id: 'debug', label: 'Debug', kind: 'build', command: './gradlew :apps:customer:assembleDebug' }],
      },
      {
        id: 'root-web',
        name: 'Root Web',
        repoFolder: repo,
        relativePath: '.',
        capabilities: ['web'],
        runProfiles: [{ id: 'dev', label: 'Dev', kind: 'dev', command: 'npm run dev' }],
      },
      {
        id: 'root-api',
        name: 'Root API',
        repoFolder: repo,
        relativePath: '.',
        capabilities: ['backend', 'web'],
        runProfiles: [{ id: 'start', label: 'Start', kind: 'run', command: 'npm start' }],
      },
    ],
  });

  assert.equal(saved.manifest.version, 1);
  assert.equal(saved.manifest.modules.length, 4);
  const reloaded = store.get(project.id);
  // Deployment environments remain separate from module technology choices.
  assert.deepEqual(reloaded.environments.map((e) => e.kind), ['local', 'staging', 'production']);

  // Both Android modules and both root-directory modules resolve distinctly.
  const driverCtx = service.resolveForChat({ chat: { workspaceId: 'ws-fleet', workspaceFolder: repo, moduleId: 'android-driver' } });
  const customerCtx = service.resolveForChat({ chat: { workspaceId: 'ws-fleet', workspaceFolder: repo, moduleId: 'android-customer' } });
  const webCtx = service.resolveForChat({ chat: { workspaceId: 'ws-fleet', workspaceFolder: repo, moduleId: 'root-web' } });
  const apiCtx = service.resolveForChat({ chat: { workspaceId: 'ws-fleet', workspaceFolder: repo, moduleId: 'root-api' } });

  assert.equal(driverCtx.module.id, 'android-driver');
  assert.equal(customerCtx.module.id, 'android-customer');
  assert.notEqual(driverCtx.resolvedPath, customerCtx.resolvedPath);
  assert.equal(webCtx.module.id, 'root-web');
  assert.equal(apiCtx.module.id, 'root-api');
  assert.equal(webCtx.resolvedPath, apiCtx.resolvedPath);
  assert.deepEqual(apiCtx.module.capabilities, ['backend', 'web']);
});

test('same moduleId in two different workspaces has isolated identity and zero leakage', () => {
  const dataDir = mkTempDir('cretli-mod-iso-');
  const repoA = mkTempDir('cretli-mod-ws-a-');
  const repoB = mkTempDir('cretli-mod-ws-b-');
  fs.mkdirSync(path.join(repoA, 'mobile'), { recursive: true });
  fs.mkdirSync(path.join(repoB, 'portal'), { recursive: true });

  const store = createProjectStore({ dataDir });
  const service = createProjectModuleService({ store, dataDir });

  const projA = store.create({ name: 'Alpha', workspaceId: 'ws-alpha', workspaceFolders: [repoA] });
  const projB = store.create({ name: 'Beta', workspaceId: 'ws-beta', workspaceFolders: [repoB] });

  service.saveManifest(projA.id, {
    version: 1,
    defaultModuleId: 'app',
    modules: [{ id: 'app', name: 'Alpha Android', repoFolder: repoA, relativePath: 'mobile', capabilities: ['android'], runProfiles: [] }],
  });
  service.saveManifest(projB.id, {
    version: 1,
    defaultModuleId: 'app',
    modules: [{ id: 'app', name: 'Beta Web', repoFolder: repoB, relativePath: 'portal', capabilities: ['web'], runProfiles: [] }],
  });

  const ctxA = service.resolveForChat({ chat: { workspaceId: 'ws-alpha', workspaceFolder: repoA, moduleId: 'app' } });
  const ctxB = service.resolveForChat({ chat: { workspaceId: 'ws-beta', workspaceFolder: repoB, moduleId: 'app' } });

  assert.equal(ctxA.module.name, 'Alpha Android');
  assert.equal(ctxB.module.name, 'Beta Web');
  assert.deepEqual(ctxA.identity, moduleIdentity('ws-alpha', 'app'));
  assert.deepEqual(ctxB.identity, moduleIdentity('ws-beta', 'app'));
  assert.equal(sameModuleIdentity(ctxA.identity, ctxB.identity), false);
  assert.equal(sameModuleIdentity(ctxA.identity, { workspaceId: 'ws-alpha', moduleId: 'app' }), true);
  assert.ok(ctxA.resolvedPath.endsWith(path.join(path.basename(repoA), 'mobile')));
  assert.ok(ctxB.resolvedPath.endsWith(path.join(path.basename(repoB), 'portal')));
});

test('path traversal, outside repoFolder, symlink escape and dangling symlink are rejected', () => {
  const dataDir = mkTempDir('cretli-mod-sec-');
  const repo = mkTempDir('cretli-mod-sec-repo-');
  const outside = mkTempDir('cretli-mod-sec-out-');
  fs.mkdirSync(path.join(outside, 'secret-app'), { recursive: true });
  fs.symlinkSync(outside, path.join(repo, 'escape-link'));
  fs.symlinkSync(path.join(outside, 'does-not-exist'), path.join(repo, 'dangling-link'));

  assert.throws(() => resolveSafeModulePath(repo, '../outside'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, 'a/../../outside'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, '/etc/passwd'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, 'escape-link'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, 'escape-link/secret-app'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, 'escape-link/future-subdir'), (err) => err.code === 'modulePathOutsideRepo');
  assert.throws(() => resolveSafeModulePath(repo, 'dangling-link'), (err) => err.code === 'modulePathOutsideRepo');

  const store = createProjectStore({ dataDir });
  const service = createProjectModuleService({ store, dataDir });
  const project = store.create({ name: 'Guarded', workspaceId: 'ws-guard', workspaceFolders: [repo] });

  assert.throws(
    () => service.saveManifest(project.id, {
      version: 1,
      modules: [{ id: 'bad', name: 'Bad', repoFolder: outside, relativePath: '.', capabilities: ['web'], runProfiles: [] }],
    }),
    (err) => err.code === 'modulePathOutsideRepo',
  );
  assert.throws(
    () => service.saveManifest(project.id, {
      version: 1,
      modules: [{ id: 'sym', name: 'Sym', repoFolder: repo, relativePath: 'escape-link', capabilities: ['web'], runProfiles: [] }],
    }),
    (err) => err.code === 'modulePathOutsideRepo',
  );
});

test('bounded discovery finds Android/Web/Firmware with evidence, skips ignored dirs & symlinks, and respects limits', () => {
  const repo = createMixedRepo();
  const outside = mkTempDir('cretli-mod-out-scan-');
  writeText(path.join(outside, 'build.gradle'), 'apply plugin: "com.android.application"\n');
  fs.symlinkSync(outside, path.join(repo, 'linked-outside'));

  const scan = discoverProjectModules({ repoFolders: [repo] });
  const paths = scan.candidates.map((c) => `${c.capability}:${c.relativePath}`).sort();
  assert.deepEqual(paths, [
    'android:apps/customer',
    'android:apps/driver',
    'firmware:firmware/esp32',
    'web:web',
  ]);

  const driver = scan.candidates.find((c) => c.relativePath === 'apps/driver');
  assert.ok(driver.evidence.some((e) => e.includes('com.android.application')));
  assert.ok(driver.evidence.some((e) => e.includes('AndroidManifest.xml')));
  const web = scan.candidates.find((c) => c.relativePath === 'web');
  assert.ok(web.evidence.some((e) => e.includes('package.json scripts:')));
  const fw = scan.candidates.find((c) => c.relativePath === 'firmware/esp32');
  assert.ok(fw.evidence.some((e) => e.includes('platformio.ini') && e.includes('env:esp32dev')));

  // Bounded scan truncates cleanly when maxDepth or maxDirs is small.
  const bounded = discoverProjectModules({ repoFolders: [repo], limits: { maxDepth: 1, maxDirs: 2 } });
  assert.equal(bounded.truncated, true);
  assert.ok(bounded.stats.scannedDirs <= 2);
});

test('explicit chat moduleId overrides project default and resolves safely inside a worktree', () => {
  const dataDir = mkTempDir('cretli-mod-chat-');
  const repo = createMixedRepo();
  const worktree = createMixedRepo();
  const store = createProjectStore({ dataDir });
  const service = createProjectModuleService({ store, dataDir });

  const project = store.create({ name: 'Dual', workspaceId: 'ws-dual', workspaceFolders: [repo] });
  service.saveManifest(project.id, {
    version: 1,
    defaultModuleId: 'driver',
    modules: [
      { id: 'driver', name: 'Driver', repoFolder: repo, relativePath: 'apps/driver', capabilities: ['android'], runProfiles: [] },
      { id: 'customer', name: 'Customer', repoFolder: repo, relativePath: 'apps/customer', capabilities: ['android'], runProfiles: [] },
    ],
  });

  // Default applies when chat has no explicit moduleId.
  const defCtx = service.resolveForChat({ chat: { workspaceId: 'ws-dual', workspaceFolder: repo } });
  assert.equal(defCtx.source, 'project_default');
  assert.equal(defCtx.module.id, 'driver');
  assert.equal(defCtx.isWorktree, false);

  // Explicit chat selection overrides default.
  const chatCtx = service.resolveForChat({ chat: { workspaceId: 'ws-dual', workspaceFolder: repo, moduleId: 'customer' } });
  assert.equal(chatCtx.source, 'chat');
  assert.equal(chatCtx.module.id, 'customer');

  // Worktree executionFolder resolves module relativePath inside the worktree root.
  const wtCtx = service.resolveForChat({
    chat: { workspaceId: 'ws-dual', workspaceFolder: repo, executionFolder: worktree, moduleId: 'customer' },
  });
  assert.equal(wtCtx.ok, true);
  assert.equal(wtCtx.isWorktree, true);
  assert.equal(wtCtx.resolvedPath, path.join(fs.realpathSync(worktree), 'apps', 'customer'));

  // Without default and without chat selection, multiple modules are reported as ambiguous (never guessed).
  service.saveManifest(project.id, {
    version: 1,
    modules: [
      { id: 'driver', name: 'Driver', repoFolder: repo, relativePath: 'apps/driver', capabilities: ['android'], runProfiles: [] },
      { id: 'customer', name: 'Customer', repoFolder: repo, relativePath: 'apps/customer', capabilities: ['android'], runProfiles: [] },
    ],
  });
  const ambCtx = service.resolveForChat({ chat: { workspaceId: 'ws-dual', workspaceFolder: repo } });
  assert.equal(ambCtx.ok, true);
  assert.equal(ambCtx.source, 'ambiguous');
  assert.equal(ambCtx.module, null);
});

test('REST API: discover, dismiss persists across refresh, edit & accept, and reject outside path', async () => {
  const dataDir = mkTempDir('cretli-mod-api-');
  const repo = createMixedRepo();
  const store = createProjectStore({ dataDir });
  const project = store.create({ name: 'API Project', workspaceId: 'ws-api', workspaceFolders: [repo] });

  const app = express();
  app.use(express.json());
  registerProjectsRoutes(app, { store, isHumanSession: () => true });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = /** @type {any} */ (server.address());
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, url, body) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    const disc1 = await req('POST', `/api/projects/${project.id}/modules/discover`, {});
    assert.equal(disc1.status, 200);
    assert.equal(disc1.body.candidates.length, 4);

    // Dismiss the firmware candidate and verify it does NOT return on refresh.
    const fw = disc1.body.candidates.find((c) => c.capability === 'firmware');
    const dismissed = await req('POST', `/api/projects/${project.id}/modules/candidates/dismiss`, {
      key: fw.key,
      repoFolder: fw.repoFolder,
      relativePath: fw.relativePath,
      capability: fw.capability,
    });
    assert.equal(dismissed.status, 200);

    const disc2 = await req('POST', `/api/projects/${project.id}/modules/discover`, {});
    assert.equal(disc2.status, 200);
    assert.equal(disc2.body.candidates.some((c) => c.key === fw.key), false);

    // Edit & accept the web candidate via frontend draft helper.
    const web = disc2.body.candidates.find((c) => c.capability === 'web');
    const draft = candidateToModuleDraft(web);
    draft.id = 'shop-frontend';
    draft.name = 'Shop Frontend (Edited)';
    const accepted = await req('POST', `/api/projects/${project.id}/modules/candidates/accept`, {
      module: draftToModulePayload(draft),
      setAsDefault: true,
    });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.manifest.defaultModuleId, 'shop-frontend');
    assert.equal(accepted.body.manifest.modules[0].name, 'Shop Frontend (Edited)');

    // Reject a path escaping the repo via PUT and via PATCH /api/projects/:id.
    const badPut = await req('PUT', `/api/projects/${project.id}/modules`, {
      manifest: {
        version: 1,
        modules: [{ id: 'bad', name: 'Bad', repoFolder: repo, relativePath: '../etc', capabilities: ['web'], runProfiles: [] }],
      },
    });
    assert.equal(badPut.status, 400);
    assert.equal(badPut.body.error, 'modulePathOutsideRepo');
    assert.equal(moduleErrorKey(badPut.body), 'projects.errors.modulePathOutsideRepo');

    const badPatch = await req('PATCH', `/api/projects/${project.id}`, {
      moduleManifest: {
        version: 1,
        modules: [{ id: 'bad2', name: 'Bad2', repoFolder: '/tmp', relativePath: '.', capabilities: ['web'], runProfiles: [] }],
      },
    });
    assert.equal(badPatch.status, 400);
    assert.equal(badPatch.body.error, 'modulePathOutsideRepo');
  } finally {
    server.close();
  }
});

test('chat persistence and DTO preserve and clear explicit moduleId', () => {
  const { entry } = planAddChat(
    { total: 0, find: () => null },
    'sess-1',
    'Module Chat',
    null,
    '/tmp/repo',
    'gpt-5',
    { workspaceId: 'ws-1', moduleId: 'android-driver' },
  );
  assert.equal(entry.moduleId, 'android-driver');
  assert.equal(toChatListDto(entry)?.moduleId, 'android-driver');
  assert.equal(toChatListDto(entry)?.workspaceId, 'ws-1');

  const list = [entry];
  applyChatUpdates(list, 0, entry.id, { moduleId: 'web-admin' });
  assert.equal(list[0].moduleId, 'web-admin');

  applyChatUpdates(list, 0, entry.id, { moduleId: null });
  assert.equal(list[0].moduleId, undefined);
});

test('F1: assertManifestRepoBounds fails closed when no repo folder is configured', () => {
  const manifest = {
    version: 1,
    modules: [{ id: 'foreign', name: 'Foreign', repoFolder: '/tmp', relativePath: '.', capabilities: ['web'], runProfiles: [] }],
  };
  assert.throws(() => assertManifestRepoBounds(manifest, []), (e) => e.code === 'modulePathOutsideRepo' || e.message === 'modulePathOutsideRepo' || e.error === 'modulePathOutsideRepo');
  assert.throws(() => assertManifestRepoBounds(manifest, ['', '  ']), /modulePathOutsideRepo|outside/i);
  assert.throws(() => assertManifestRepoBounds(manifest, undefined), /modulePathOutsideRepo|outside/i);
  // Empty / missing manifests stay compatible with projects without folders.
  assert.doesNotThrow(() => assertManifestRepoBounds({ version: 1, modules: [] }, []));
  assert.doesNotThrow(() => assertManifestRepoBounds(null, []));
});

test('F1 REST: project without repo folders rejects a /tmp module on PUT and PATCH, no-manifest stays compatible', async () => {
  const dataDir = mkTempDir('cretli-mod-empty-');
  const store = createProjectStore({ dataDir });
  const project = store.create({ name: 'No Folders', workspaceId: 'ws-empty', workspaceFolders: [] });
  const app = express();
  app.use(express.json());
  registerProjectsRoutes(app, { store, isHumanSession: () => true });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const { port } = /** @type {any} */ (server.address());
  const req = async (method, url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const manifest = {
    version: 1,
    modules: [{ id: 'foreign', name: 'Foreign', repoFolder: '/tmp', relativePath: '.', capabilities: ['web'], runProfiles: [] }],
  };
  try {
    const put = await req('PUT', `/api/projects/${project.id}/modules`, { manifest });
    assert.equal(put.status, 400);
    assert.equal(put.body.error, 'modulePathOutsideRepo');
    const patch = await req('PATCH', `/api/projects/${project.id}`, { moduleManifest: manifest });
    assert.equal(patch.status, 400);
    assert.equal(patch.body.error, 'modulePathOutsideRepo');
    // No manifest and an empty manifest keep working.
    const rename = await req('PATCH', `/api/projects/${project.id}`, { name: 'Renamed' });
    assert.equal(rename.status, 200);
    const empty = await req('PUT', `/api/projects/${project.id}/modules`, { manifest: { version: 1, modules: [] } });
    assert.equal(empty.status, 200);
  } finally {
    server.close();
  }
});

test('R1A1-F2: API declarations in inactive projects protect only the matching repository', () => {
  const dataDir = mkTempDir('cretli-web-api-mod-');
  const repo = mkTempDir('cretli-web-api-repo-');
  const otherRepo = mkTempDir('cretli-web-api-other-');
  try {
    const store = createProjectStore({ dataDir });
    const project = store.create({ name: 'Inactive API consumer', workspaceId: 'ws-web-api', workspaceFolders: [repo],
      moduleManifest: { version: 1, modules: [{ id: 'admin', name: 'Admin', repoFolder: repo, relativePath: '.', capabilities: ['web'], runProfiles: [],
        web: { frontendAppId: 'admin', apiAppId: 'shop', route: '/' } }] } });
    const service = createProjectModuleService({ store, dataDir });
    assert.deepEqual(service.getWebApiAppIds(repo), ['shop']);
    assert.deepEqual(service.getWebApiAppIds(otherRepo), []);
    service.saveManifest(project.id, { version: 1, modules: [] });
    assert.deepEqual(service.getWebApiAppIds(repo), []);
  } finally {
    for (const dir of [dataDir, repo, otherRepo]) fs.rmSync(dir, { recursive: true, force: true });
  }
});
