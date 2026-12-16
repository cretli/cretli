import './isolated-data-dir.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import express from 'express';
import { platformProfiles, platformApps, platformTasks, mixedProject } from '../../docs/examples/project-platforms.js';
import { normalizeModuleManifest } from '../../lib/projects/modules.js';
import { validateApp } from '../../lib/apps/schema.js';
import { createProjectScenarioService } from '../../lib/projects/scenario-service.js';
import { registerProjectScenarioRoutes } from '../../lib/routes/project-scenario-routes.js';
import { createAppsService } from '../../lib/apps/service.js';
import { createAppsStateStore } from '../../lib/apps/state-store.js';
import { createTaskLauncher } from '../../lib/apps/task-launcher.js';
import { probeHealth } from '../../lib/apps/monitor.js';
import { createListenerSnapshotter } from '../../lib/apps/monitor.js';
import { createSession, setPassword, requireAuth, getCsrfTokenForSessionToken } from '../../lib/auth.js';
import { esp32Image } from './esp32-image.js';

const reservePort = () => new Promise(resolve => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)); });
});
async function fixture(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-mixed-'));
  const release = path.join(repo, 'firmware/esp32/sensor/release');
  for (const dir of ['apps/android', 'apps/web', '.cretli', 'services/dotnet', 'services/linux', 'firmware/esp32/sensor/release']) fs.mkdirSync(path.join(repo, dir), { recursive: true });
  const parts = [['bootloader.bin', 4096], ['partitions.bin', 32768], ['boot_app0.bin', 57344], ['firmware.bin', 65536]].map(([file, address]) => {
    const bytes = file === 'firmware.bin' ? esp32Image() : Buffer.alloc(8, 1);
    fs.writeFileSync(path.join(release, file), bytes);
    return { file, address, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const firmware = { schemaVersion: 1, board: 'esp32', name: 'Fictional sensor', version: '0.0.0-fixture', parts };
  const writeManifest = value => fs.writeFileSync(path.join(release, 'manifest.json'), JSON.stringify(value));
  writeManifest(firmware);
  const ports = { 'web-fixture': await reservePort(), 'android-fixture': await reservePort() };
  const definitions = Object.entries(ports).map(([id, port]) => ({ id, name: id, exposure: 'local',
    start: { command: process.execPath, args: ['-e', `setTimeout(()=>require('http').createServer((req,res)=>{res.end('fictional')}).listen(${port},'127.0.0.1'),100)`] },
    ports: [{ port, bind: '127.0.0.1', role: 'http', healthPath: '/health' }] }));
  fs.writeFileSync(path.join(repo, '.cretli/apps.json'), JSON.stringify({ apps: definitions }));
  const taskRuns = new Map(), events = [], readinessEvents = [];
  const launcher = createTaskLauncher({ taskRuns, buildInteractivePtyEnv: (env = {}) => ({ ...process.env, ...env }), randomSessionId: randomUUID,
    buildTaskRunScopeSnapshot: () => ({ workspaceFile: '', cwd: repo }) });
  const apps = createAppsService({ getWorkspaceDir: () => repo, taskRuns, launchTask: (spec, hooks) => {
      if (spec.label === 'android-fixture') assert.ok(readinessEvents.includes(ports['web-fixture']), 'Web readiness must precede Android startup');
      events.push(spec); return launcher(spec, hooks);
    },
    probe: async input => { const result = await probeHealth(input); if (result.ok) readinessEvents.push(input.port); return result; },
    snapshot: createListenerSnapshotter(), state: createAppsStateStore({ file: path.join(repo, 'apps-state.json') }) });
  let manifest = normalizeModuleManifest(mixedProject(repo));
  const modules = { getModules: id => {
    assert.equal(id, 'mixed');
    return { workspaceId: 'fixture-workspace', repoFolders: [repo], manifest };
  } };
  const service = createProjectScenarioService({ modules, apps, timeoutMs: 2000 });
  t.after(() => {
    for (const run of taskRuns.values()) { try { run.pty.kill(); } catch { /* Already ended. */ } }
    fs.rmSync(repo, { recursive: true, force: true });
  });
  return { repo, release, firmware, writeManifest, apps, service, modules, taskRuns, events, ports, definitions,
    setManifest: value => { manifest = value; } };
}

test('both example platform profiles validate and map build/test/start/logs to Tasks and Apps', async t => {
  const f = await fixture(t);
  const manifest = normalizeModuleManifest(platformProfiles(f.repo));
  assert.equal(manifest.modules.length, 2);
  for (const module of manifest.modules) {
    assert.deepEqual(module.runProfiles.map(p => p.kind), ['build', 'test', 'run', 'logs']);
    assert.ok(module.languages.length && module.platforms.length);
    for (const profile of module.runProfiles) {
      if (profile.taskLabel) assert.ok(platformTasks.tasks.some(task => task.label === profile.taskLabel));
      if (profile.appId) assert.ok(platformApps.apps.some(app => app.id === profile.appId));
    }
  }
  for (const app of platformApps.apps) { const errors = []; validateApp(app, 'app', errors); assert.deepEqual(errors, []); }
});

for (const variant of ['valid', 'missing', 'hash']) test(`production HTTP mixed scenario: ${variant}, zero device transports, ordered readiness and cleanup`, async t => {
  const f = await fixture(t);
  if (variant === 'missing') fs.unlinkSync(path.join(f.release, 'partitions.bin'));
  if (variant === 'hash') fs.writeFileSync(path.join(f.release, 'bootloader.bin'), Buffer.alloc(8, 2));
  assert.equal(setPassword('fictional-scenario-password').ok, true);
  const token = createSession();
  const app = express(); app.use(express.json()); app.use(requireAuth);
  registerProjectScenarioRoutes(app, { modules: f.modules, apps: f.apps });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/projects/mixed/scenarios/mixed-dry-run/run`;
  const response = await fetch(url, { method: 'POST', headers: { cookie: `cr_session=${encodeURIComponent(token)}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(token) } });
  const result = await response.json();
  assert.equal(result.ok, variant === 'valid', JSON.stringify(result));
  assert.equal(result.mode, 'dry-run');
  assert.equal(result.workspaceId, 'fixture-workspace');
  if (variant !== 'missing') assert.equal(result.steps[0].ready, true);
  const validation = result.steps.find(step => step.id === 'firmware');
  assert.equal(validation.plan.deviceWrites, 0);
  assert.equal(validation.validation.ok, variant === 'valid');
  assert.equal(result.cleanup.length, variant === 'valid' ? 2 : (variant === 'hash' ? 1 : 0));
  assert.ok(result.cleanup.every(row => row.ok));
  assert.equal(f.taskRuns.size, 0);
  assert.equal(f.events.length, variant === 'valid' ? 2 : (variant === 'hash' ? 1 : 0));
  if (variant === 'valid') assert.deepEqual(result.steps.map(row => row.id), ['web', 'firmware', 'android']);
  else assert.deepEqual(result.blockedSteps, variant === 'missing' ? ['web', 'android'] : ['android']);
});

test('unsafe firmware metadata, oversize artifacts and symlink escapes never read outside the release', async t => {
  const f = await fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const outsideFile = path.join(outside, 'private.txt');
  fs.writeFileSync(outsideFile, 'fictional outside data');
  const originalRead = fs.readSync;
  const reads = [];
  const readSpy = mock.method(fs, 'readSync', function(fd, ...args) {
    const target = fs.realpathSync(`/proc/self/fd/${fd}`);
    reads.push(target);
    assert.ok(!target.startsWith(outside + path.sep), 'outside content must never be read');
    return originalRead.call(this, fd, ...args);
  });
  t.after(() => readSpy.mock.restore());
  const bad = [
    { ...f.firmware, schemaVersion: 2 },
    { ...f.firmware, parts: f.firmware.parts.slice(1) },
    { ...f.firmware, parts: [...f.firmware.parts, f.firmware.parts[0]] },
    { ...f.firmware, parts: [null, ...f.firmware.parts.slice(1)] },
    { ...f.firmware, parts: [{ ...f.firmware.parts[0], file: outsideFile }, ...f.firmware.parts.slice(1)] },
    { ...f.firmware, parts: [{ ...f.firmware.parts[0], file: '../private.txt' }, ...f.firmware.parts.slice(1)] },
    { ...f.firmware, parts: [{ ...f.firmware.parts[0], size: 2 ** 32 }, ...f.firmware.parts.slice(1)] },
    { ...f.firmware, parts: [{ ...f.firmware.parts[0], size: -1 }, ...f.firmware.parts.slice(1)] },
    { ...f.firmware, parts: [{ ...f.firmware.parts[0], address: 0 }, ...f.firmware.parts.slice(1)] },
  ];
  for (const manifest of bad) {
    f.writeManifest(manifest);
    const result = await f.service.run('mixed', 'mixed-dry-run');
    assert.equal(result.ok, false);
    assert.equal(result.steps.at(-1).validation.ok, false);
    assert.deepEqual(result.blockedSteps, ['web', 'android']);
    assert.equal(f.taskRuns.size, 0);
  }
  f.writeManifest(f.firmware);
  const manifestPath = path.join(f.release, 'manifest.json');
  fs.writeFileSync(manifestPath, Buffer.alloc(32769));
  assert.equal((await f.service.run('mixed', 'mixed-dry-run')).ok, false);
  f.writeManifest(f.firmware);
  fs.unlinkSync(manifestPath); fs.symlinkSync(outsideFile, manifestPath);
  assert.equal((await f.service.run('mixed', 'mixed-dry-run')).ok, false);
  fs.unlinkSync(manifestPath); f.writeManifest(f.firmware);
  const partPath = path.join(f.release, 'bootloader.bin');
  fs.unlinkSync(partPath); fs.symlinkSync(outsideFile, partPath);
  assert.equal((await f.service.run('mixed', 'mixed-dry-run')).ok, false);
  fs.unlinkSync(partPath); fs.writeFileSync(partPath, Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal((await f.service.run('mixed', 'mixed-dry-run')).ok, false);
  fs.rmSync(f.release, { recursive: true }); fs.symlinkSync(outside, f.release);
  assert.equal((await f.service.run('mixed', 'mixed-dry-run')).ok, false);
  assert.equal(f.events.length, 0, 'unsafe layouts must not start any process');
  assert.ok(reads.length);
  assert.equal(f.taskRuns.size, 0);
});

test('preexisting Apps runs survive a failed trial and reservations reject concurrent Web borrowing', async t => {
  const f = await fixture(t);
  const preexisting = await f.apps.start('web-fixture', { dir: f.repo });
  assert.equal(preexisting.ok, true);
  fs.writeFileSync(path.join(f.release, 'bootloader.bin'), Buffer.alloc(8, 2));
  const result = await f.service.run('mixed', 'mixed-dry-run');
  assert.equal(result.ok, false);
  assert.deepEqual(result.cleanup, []);
  assert.equal(f.taskRuns.has(preexisting.runId), true);
  const ids = ['web-fixture'];
  assert.equal(f.apps.reserveScenarioApps(ids, { dir: f.repo, runId: 'owner' }).ok, true);
  assert.equal((await f.apps.start('web-fixture', { dir: f.repo })).error, 'scenario-busy');
  const { createWebPreviewService } = await import('../../lib/apps/web-preview.js');
  const preview = createWebPreviewService({ apps: f.apps });
  try {
    assert.equal((await preview.acquire({ dir: f.repo, moduleId: 'web', web: mixedProject(f.repo).modules[1].web, owner: 'human' })).error, 'scenario-busy');
  } finally { preview.dispose(); }
  f.apps.releaseScenarioApps(ids, { dir: f.repo, runId: 'stranger' });
  assert.equal((await f.apps.start('web-fixture', { dir: f.repo })).error, 'scenario-busy');
  f.apps.releaseScenarioApps(ids, { dir: f.repo, runId: 'owner' });
  await f.apps.stop('web-fixture', { dir: f.repo, expectedRunId: preexisting.runId });
});

test('readiness failure blocks dependencies and stops the exact owned run', async t => {
  const f = await fixture(t);
  let time = 0;
  const service = createProjectScenarioService({ modules: f.modules, apps: f.apps, timeoutMs: 2000, now: () => time, sleep: async () => { time += 2001; } });
  const result = await service.run('mixed', 'mixed-dry-run');
  assert.equal(result.ok, false);
  assert.equal(result.error, 'scenario-readiness-timeout');
  assert.deepEqual(result.blockedSteps, ['web', 'firmware', 'android']);
  assert.equal(result.cleanup.length, 1);
  assert.equal(result.cleanup[0].ok, true);
  assert.equal(f.taskRuns.size, 0);
});

test('Apps expectedRunId rejects stale cleanup without stopping a replacement', async t => {
  const f = await fixture(t);
  const initial = await f.apps.start('web-fixture', { dir: f.repo });
  assert.equal(initial.ok, true);
  await f.apps.stop('web-fixture', { dir: f.repo, expectedRunId: initial.runId });
  const replacement = await f.apps.start('web-fixture', { dir: f.repo });
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.runId, initial.runId);
  assert.equal((await f.apps.stop('web-fixture', { dir: f.repo, expectedRunId: initial.runId })).error, 'app-run-changed');
  assert.equal(f.taskRuns.has(replacement.runId), true);
  await f.apps.stop('web-fixture', { dir: f.repo, expectedRunId: replacement.runId });
});

test('invalid scenario references, dependency order, firmware execution and module scopes fail closed', async t => {
  const f = await fixture(t);
  for (const mutate of [
    value => { value.scenarios[0].steps[0].dependsOn = ['android']; },
    value => { value.scenarios[0].steps[1].profileId = 'build'; },
    value => { value.scenarios[0].steps[0].moduleId = 'foreign'; },
    value => { value.modules[2].runProfiles[0].executionTarget = 'esp32-device'; },
    value => { value.modules[2].runProfiles[0].command = 'pio run'; },
    value => { value.modules[2].runProfiles[0].firmwareProject = '../other'; },
  ]) {
    const manifest = mixedProject(f.repo); mutate(manifest);
    assert.throws(() => normalizeModuleManifest(manifest));
  }
  const foreign = mixedProject(f.repo); foreign.modules[0].repoFolder = os.tmpdir(); f.setManifest(foreign);
  await assert.rejects(f.service.run('mixed', 'mixed-dry-run'), /modulePathOutsideRepo/);
  const mismatch = mixedProject(f.repo); mismatch.modules[2].relativePath = 'apps/android'; f.setManifest(mismatch);
  await assert.rejects(f.service.run('mixed', 'mixed-dry-run'), /firmware-module-mismatch/);
  assert.equal(f.events.length, 0);
});

test('generic editor roundtrip preserves language/platform/execution bindings and logs kind', async t => {
  const f = await fixture(t);
  const { moduleToDraft, draftToModulePayload } = await import('../../app_front/features/projects/projectModules.js');
  for (const module of [...platformProfiles(f.repo).modules, ...mixedProject(f.repo).modules]) {
    const normalized = normalizeModuleManifest({ version: 1, modules: [module] }).modules[0];
    assert.deepEqual(draftToModulePayload(moduleToDraft(normalized)), normalized);
  }
});

test('scenario HTTP retains auth, CSRF, widget restrictions and forbids scope or mode overrides', async t => {
  const f = await fixture(t);
  assert.equal(setPassword('fictional-scenario-password').ok, true);
  const token = createSession();
  const { installWidgetApiGate } = await import('../../lib/widget/widget-http.ts');
  const { createWidgetInstallation, createWidgetAccessToken } = await import('../../lib/widget/widget-installations.ts');
  const installation = createWidgetInstallation({ name: 'Fictional scenario', workspaceFile: '/fictional/test.code-workspace', workspaceFolder: f.repo,
    allowedOrigins: ['https://fixture.invalid'], permissions: ['context'], enabled: true });
  const bearer = createWidgetAccessToken({ installationId: installation.id, origin: 'https://fixture.invalid', pageSessionId: 'fixture' });
  const app = express(); app.use(express.json()); app.use(requireAuth); installWidgetApiGate(app);
  registerProjectScenarioRoutes(app, { modules: f.modules, apps: f.apps });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/projects/mixed/scenarios/mixed-dry-run/run`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const headers = { cookie: `cr_session=${encodeURIComponent(token)}`, 'content-type': 'application/json' };
  assert.equal((await fetch(url, { method: 'POST', headers })).status, 403);
  headers['x-cretli-csrf'] = getCsrfTokenForSessionToken(token);
  assert.equal((await fetch(url, { method: 'POST', headers: { ...headers, authorization: `Bearer ${bearer}` } })).status, 403);
  assert.equal((await fetch(url, { method: 'POST', headers, body: JSON.stringify({ mode: 'flash', workspaceFolder: '/foreign', executionFolder: '/foreign' }) })).status, 400);
  assert.equal((await fetch(url + '?workspaceFolder=/foreign', { method: 'POST', headers })).status, 400);
  assert.equal(f.events.length, 0);
});

test('cancellation during readiness cleans owned Apps and releases reservations', async t => {
  const f = await fixture(t);
  const controller = new AbortController();
  const service = createProjectScenarioService({ modules: f.modules, apps: f.apps, sleep: async () => { controller.abort(); } });
  const result = await service.run('mixed', 'mixed-dry-run', { signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'scenario-cancelled');
  assert.equal(result.cleanup[0].ok, true);
  assert.equal(f.taskRuns.size, 0);
  assert.equal(f.apps.reserveScenarioApps(['web-fixture'], { dir: f.repo, runId: 'after-cancel' }).ok, true);
  f.apps.releaseScenarioApps(['web-fixture'], { dir: f.repo, runId: 'after-cancel' });
});

test('Apps launch rechecks local guard after a registry definition changes during a trial', async t => {
  const f = await fixture(t);
  assert.equal(f.apps.reserveScenarioApps(['web-fixture'], { dir: f.repo, runId: 'owner' }).ok, true);
  f.definitions[0].exposure = 'lan';
  fs.writeFileSync(path.join(f.repo, '.cretli/apps.json'), JSON.stringify({ apps: f.definitions }));
  const result = await f.apps.start('web-fixture', { dir: f.repo, scenarioRunId: 'owner' });
  assert.equal(result.error, 'scenario-local-app-required');
  assert.equal(f.events.length, 0);
  f.apps.releaseScenarioApps(['web-fixture'], { dir: f.repo, runId: 'owner' });
});

test('persisted mixed project retains scenario and bindings across registry reload and candidate updates', async t => {
  const f = await fixture(t);
  const { createProjectStore } = await import('../../lib/projects/store.js');
  const { createProjectModuleService } = await import('../../lib/projects/module-service.js');
  const registryDir = path.join(f.repo, 'fixture-registry');
  const store = createProjectStore({ dataDir: registryDir });
  const project = store.create({ name: 'Fictional mixed project', workspaceId: 'fixture-workspace', workspaceFolders: [f.repo] });
  const modules = createProjectModuleService({ store, dataDir: registryDir });
  modules.saveManifest(project.id, mixedProject(f.repo));
  const reloaded = createProjectModuleService({ store: createProjectStore({ dataDir: registryDir }), dataDir: registryDir });
  assert.deepEqual(reloaded.getModules(project.id).manifest.scenarios, mixedProject(f.repo).scenarios);
  modules.dismissCandidate(project.id, { repoFolder: f.repo, relativePath: '.', capability: 'other' });
  const dismissed = modules.getModules(project.id).manifest.dismissedCandidates[0];
  modules.restoreCandidate(project.id, dismissed.key);
  modules.acceptCandidate(project.id, { id: 'library', name: 'Fictional library', repoFolder: f.repo, relativePath: '.', capabilities: ['library'], runProfiles: [] });
  assert.deepEqual(modules.getModules(project.id).manifest.scenarios, mixedProject(f.repo).scenarios);
  const service = createProjectScenarioService({ modules, apps: f.apps, timeoutMs: 2000 });
  const result = await service.run(project.id, 'mixed-dry-run');
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.projectId, project.id);
  assert.equal(f.taskRuns.size, 0);
});
