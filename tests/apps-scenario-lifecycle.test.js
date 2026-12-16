import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createAppsService } from '../lib/apps/service.js';
import { createAppsStateStore } from '../lib/apps/state-store.js';
import { createTaskLauncher } from '../lib/apps/task-launcher.js';
import { createListenerSnapshotter } from '../lib/apps/monitor.js';
import { createWebPreviewService } from '../lib/apps/web-preview.js';
import { createProjectScenarioService } from '../lib/projects/scenario-service.js';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const definition = (id, ports = []) => ({ id, name: id, exposure: 'local', start: { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }, ports });
function registry(t, definitions) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-round2-'));
  fs.mkdirSync(path.join(dir, '.cretli'));
  fs.writeFileSync(path.join(dir, '.cretli/apps.json'), JSON.stringify({ apps: definitions }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function runtime(t, definitions, options = {}) {
  const dir = registry(t, definitions), taskRuns = new Map(), events = [];
  const snapshot = createListenerSnapshotter();
  const launcher = createTaskLauncher({ taskRuns, buildInteractivePtyEnv: overrides => ({ ...process.env, ...overrides }), randomSessionId: randomUUID });
  const apps = createAppsService({ getWorkspaceDir: () => dir, taskRuns, state: createAppsStateStore({ file: path.join(dir, 'state.json') }),
    launchTask: (spec, hooks) => { const result = launcher(spec, hooks); events.push({ ...result, label: spec.label }); options.onLaunch?.(spec, result, taskRuns); return result; },
    snapshot: () => options.snapshot ? options.snapshot(snapshot) : snapshot(), ...options.deps });
  t.after(async () => {
    for (const [id] of taskRuns) { const run = taskRuns.get(id); try { run.pty?.kill(); } catch { /* Already exited. */ } }
    await Promise.all([...taskRuns.values()].map(run => run.exitPromise));
  });
  return { dir, apps, taskRuns, events };
}
function scenario(dir, ids) {
  return { getModules: () => ({ workspaceId: 'fixture', repoFolders: [dir], manifest: { version: 1,
    modules: ids.map(id => ({ id, name: id, repoFolder: dir, relativePath: '.', capabilities: ['backend'], runProfiles: [{ id: 'run', label: id, kind: 'run', operation: 'app', executionTarget: 'host', appId: id }] })),
    scenarios: [{ id: 'trial', steps: ids.map((id, i) => ({ id, moduleId: id, profileId: 'run', dependsOn: ids.slice(0, i) })) }],
  } }) };
}

test('F1: status rejects a shared refresh built before start; no timing sleeps', async t => {
  const a = registry(t, [definition('worker')]);
  const b = registry(t, [definition('other', [{ port: 41991, bind: '127.0.0.1', role: 'http', healthPath: '/health' }])]);
  const state = createAppsStateStore({ file: path.join(a, 'state.json') });
  const taskRuns = new Map([['other-run', { pty: { pid: 91234 } }]]);
  state.patch(b, 'other', { status: 'running', runId: 'other-run', pid: 91234 });
  const entered = deferred(), release = deferred(); let block = true, snapshots = 0;
  const apps = createAppsService({ getWorkspaceDir: () => a, state, taskRuns,
    snapshot: async () => { snapshots++; return { ok: true, listeners: [{ address: '127.0.0.1', port: 41991, pid: 91234 }] }; },
    probe: async () => { if (block) { block = false; entered.resolve(); await release.promise; } return { ok: true }; },
    launchTask: () => { taskRuns.set('new-run', { pty: { pid: 92345 } }); return { runId: 'new-run', pid: 92345 }; },
  });
  const old = apps.refresh(); await entered.promise;
  const started = await apps.start('worker', { dir: a }); assert.equal(started.ok, true);
  const fresh = apps.status({ dir: a, refresh: true }); release.resolve(); await old;
  const report = await fresh;
  assert.equal(report.apps[0].runId, started.runId);
  assert.equal(report.apps[0].status, 'running');
  assert.equal(snapshots, 3, 'one new pass follows the old pass and launch conflict snapshot');
});

test('F2: reserved restart and takeover signal nothing and preserve a preexisting run', async t => {
  const dir = registry(t, [definition('worker')]); const taskRuns = new Map(); let kills = 0, signals = 0, snapshots = 0;
  const apps = createAppsService({ getWorkspaceDir: () => dir, taskRuns, state: createAppsStateStore({ file: path.join(dir, 'state.json') }),
    snapshot: async () => { snapshots++; return { ok: true, listeners: [] }; }, signal: () => { signals++; },
    launchTask: () => { taskRuns.set('owned', { pty: { pid: 99, kill: () => { kills++; } } }); return { runId: 'owned', pid: 99 }; },
  });
  await apps.start('worker'); const before = snapshots;
  assert.equal(apps.reserveScenarioApps(['worker'], { dir, runId: 'trial' }).ok, true);
  assert.equal((await apps.restart('worker')).error, 'scenario-busy');
  assert.equal((await apps.takeover('worker', { pids: [99] })).error, 'scenario-busy');
  assert.equal(kills, 0); assert.equal(signals, 0); assert.equal(snapshots, before); assert.ok(taskRuns.has('owned'));
});

test('F2: takeover locks its await boundary against a new scenario reservation', async t => {
  const dir = registry(t, [definition('worker')]), entered = deferred(), release = deferred(); let signals = 0;
  const apps = createAppsService({ getWorkspaceDir: () => dir, taskRuns: new Map(), state: createAppsStateStore({ file: path.join(dir, 'state.json') }),
    launchTask: () => { throw new Error('must not launch'); }, signal: () => { signals++; },
    snapshot: async () => { entered.resolve(); await release.promise; return { ok: false, listeners: [] }; },
  });
  const pending = apps.takeover('worker'); await entered.promise;
  assert.equal(apps.reserveScenarioApps(['worker'], { dir, runId: 'trial' }).error, 'scenario-busy');
  release.resolve(); assert.equal((await pending).error, 'listeners-unavailable'); assert.equal(signals, 0);
});

test('F3: symlink repo reuses the lexical Apps key and blocks Apps/Web borrowing', async t => {
  const entered = deferred(), release = deferred(); let pause = false;
  const f = runtime(t, [definition('worker'), definition('frontend', [{ port: 41992, bind: '127.0.0.1', role: 'http' }])], {
    snapshot: async original => { if (pause) { pause = false; entered.resolve(); await release.promise; } return original(); },
  });
  const alias = f.dir + '-alias'; fs.symlinkSync(f.dir, alias); t.after(() => fs.unlinkSync(alias));
  const before = await f.apps.start('worker', { dir: alias }); assert.equal(before.ok, true);
  const service = createProjectScenarioService({ modules: scenario(alias, ['worker']), apps: f.apps });
  pause = true; const pending = service.run('project', 'trial'); await entered.promise;
  assert.equal((await f.apps.start('worker', { dir: alias })).error, 'scenario-busy');
  const previews = createWebPreviewService({ apps: f.apps });
  const preview = previews.acquire({ dir: alias, moduleId: 'web', owner: 'human', web: { frontendAppId: 'frontend', apiAppId: 'worker', route: '/' } });
  release.resolve();
  assert.equal((await preview).error, 'scenario-busy'); previews.dispose();
  const result = await pending; assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.steps[0].reused, true); assert.deepEqual(result.cleanup, []);
  assert.equal(f.events.length, 1); assert.ok(f.taskRuns.has(before.runId));
});

test('F4: controlled portless crash during the next step fails the final health check', async t => {
  let crash;
  const f = runtime(t, [definition('worker'), definition('gate')], {
    onLaunch: (spec, _result, runs) => {
      if (spec.label === 'gate') { const worker = [...runs.values()].find(run => run.taskLabel === 'worker'); worker.pty.kill(); crash = worker.exitPromise; }
    }, snapshot: async original => { if (crash) await crash; return original(); },
  });
  const service = createProjectScenarioService({ modules: scenario(f.dir, ['worker', 'gate']), apps: f.apps });
  const result = await service.run('project', 'trial');
  assert.equal(result.ok, false); assert.equal(result.error, 'scenario-app-unhealthy');
  assert.equal(f.events.length, 2); assert.equal(f.taskRuns.size, 0);
});

for (const mode of ['abort', 'timeout']) test(`F5: ${mode} stops its own real long dependency before releasing reservations`, async t => {
  const entered = deferred();
  const tasks = [{ label: 'prep', type: 'process', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] },
    { label: 'serve', type: 'process', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], dependsOn: 'prep' }];
  const f = runtime(t, [{ ...definition('worker'), start: { taskLabel: 'serve' } }, definition('shared')], {
    // Neither task binds a port. A host-wide socket scan can outlast the synthetic deadline.
    snapshot: async () => ({ ok: true, listeners: [] }),
    deps: { loadTasksForWorkspace: () => ({ tasks }) }, onLaunch: (spec, result, runs) => { if (spec.label === 'prep') entered.resolve({ ...result, run: runs.get(result.runId) }); },
  });
  const shared = await f.apps.start('shared', { dir: f.dir });
  const controller = new AbortController();
  const service = createProjectScenarioService({ modules: scenario(f.dir, ['worker']), apps: f.apps, timeoutMs: mode === 'timeout' ? 250 : 5000 });
  const pending = service.run('project', 'trial', { signal: controller.signal });
  const dependency = await Promise.race([entered.promise, pending.then((result) => {
    throw new Error(`Scenario ended before the dependency launched: ${result.error}`);
  })]);
  if (mode === 'abort') controller.abort();
  const result = await pending;
  assert.equal(result.ok, false); assert.equal(result.error, mode === 'abort' ? 'app-start-cancelled' : 'app-start-timeout');
  assert.equal(dependency.run.exited, true); assert.equal(f.taskRuns.has(dependency.runId), false);
  assert.ok(f.taskRuns.has(shared.runId), 'shared task remains alive');
  assert.equal(f.events.filter(event => event.label === 'serve').length, 0);
  assert.equal(f.apps.reserveScenarioApps(['worker'], { dir: f.dir, runId: 'retry' }).ok, true);
  f.apps.releaseScenarioApps(['worker'], { dir: f.dir, runId: 'retry' });
});

test('F5: abort during a blocked start snapshot prevents any delayed launch', async t => {
  const entered = deferred(), release = deferred();
  const f = runtime(t, [definition('worker')], { snapshot: async () => { entered.resolve(); return release.promise; } });
  const controller = new AbortController();
  const pending = f.apps.start('worker', { dir: f.dir, signal: controller.signal, deadline: Date.now() + 5000 });
  await entered.promise; controller.abort();
  assert.equal((await pending).error, 'app-start-cancelled');
  release.resolve({ ok: true, listeners: [] }); await Promise.resolve();
  assert.equal(f.events.length, 0);
});

test('F6: cleanup waits for actual exit and port release, so immediate retries work', async t => {
  // The actual port is allocated by the fixture process and then recorded before Apps starts it.
  const net = await import('node:net');
  const server = net.createServer(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port; await new Promise(resolve => server.close(resolve));
  const app = definition('web', [{ port, bind: '127.0.0.1', role: 'http', healthPath: '/health' }]);
  app.start.args = ['-e', `require('http').createServer((req,res)=>res.end('fixture')).listen(${port},'127.0.0.1')`];
  const f = runtime(t, [app]); const service = createProjectScenarioService({ modules: scenario(f.dir, ['web']), apps: f.apps });
  for (let i = 0; i < 3; i++) {
    const result = await service.run('project', 'trial'); assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.cleanup[0].ok, true); assert.equal(f.taskRuns.size, 0);
    assert.equal((await createListenerSnapshotter()()).listeners.some(listener => listener.port === port), false);
  }
});

test('F6: cleanup timeout reports failure and retains the owned task for manual recovery', async t => {
  const dir = registry(t, [definition('worker')]), taskRuns = new Map(); let killed = 0;
  const apps = createAppsService({ getWorkspaceDir: () => dir, taskRuns, state: createAppsStateStore({ file: path.join(dir, 'state.json') }),
    snapshot: async () => ({ ok: true, listeners: [] }), isAlive: () => true, cleanupTimeoutMs: 20,
    launchTask: () => { taskRuns.set('stubborn', { pty: { pid: 999, kill: () => { killed++; } }, exitPromise: new Promise(() => {}), exited: false }); return { runId: 'stubborn', pid: 999 }; },
  });
  const service = createProjectScenarioService({ modules: scenario(dir, ['worker']), apps });
  const result = await service.run('project', 'trial');
  assert.equal(result.ok, false); assert.equal(result.error, 'scenario-cleanup-failed');
  assert.equal(result.cleanup[0].error, 'app-cleanup-timeout'); assert.equal(killed, 1); assert.ok(taskRuns.has('stubborn'));
});

test('F5: HTTP disconnect aborts the production scenario and awaits dependency cleanup', async t => {
  const express = (await import('express')).default;
  const { setPassword, createSession, requireAuth, getCsrfTokenForSessionToken } = await import('../lib/auth.js');
  const { registerProjectScenarioRoutes } = await import('../lib/routes/project-scenario-routes.js');
  const entered = deferred(), finished = deferred();
  const f = runtime(t, [{ ...definition('worker'), start: { taskLabel: 'serve' } }], {
    deps: { loadTasksForWorkspace: () => ({ tasks: [
      { label: 'prep', type: 'process', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] },
      { label: 'serve', type: 'process', command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], dependsOn: 'prep' },
    ] }) }, onLaunch: (_spec, result, runs) => entered.resolve(runs.get(result.runId)),
  });
  assert.equal(setPassword('fictional-round2-password').ok, true); const token = createSession();
  const app = express(); app.use(express.json()); app.use(requireAuth);
  const service = registerProjectScenarioRoutes(app, { modules: scenario(f.dir, ['worker']), apps: f.apps });
  const run = service.run; service.run = async (...args) => { const result = await run(...args); finished.resolve(result); return result; };
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const controller = new AbortController();
  const response = fetch(`http://127.0.0.1:${server.address().port}/api/projects/project/scenarios/trial/run`, { method: 'POST', signal: controller.signal,
    headers: { cookie: `cr_session=${encodeURIComponent(token)}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(token) } });
  const rejected = assert.rejects(response, { name: 'AbortError' });
  const dependency = await entered.promise; controller.abort(); await rejected;
  const result = await finished.promise;
  assert.equal(result.ok, false); assert.equal(result.error, 'app-start-cancelled');
  assert.equal(dependency.exited, true); assert.equal(f.taskRuns.size, 0);
  assert.equal(f.apps.reserveScenarioApps(['worker'], { dir: f.dir, runId: 'retry' }).ok, true);
  f.apps.releaseScenarioApps(['worker'], { dir: f.dir, runId: 'retry' });
});

test('F6: a real process ignoring PTY stop yields cleanup timeout with its run retained', async t => {
  const net = await import('node:net'); const listener = net.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve)); const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const app = definition('stubborn', [{ port, bind: '127.0.0.1', role: 'http', healthPath: '/health' }]);
  app.start.args = ['-e', `process.on('SIGHUP',()=>{});require('http').createServer((req,res)=>res.end('fixture')).listen(${port},'127.0.0.1')`];
  const f = runtime(t, [app], { deps: { cleanupTimeoutMs: 50 } });
  try {
    const service = createProjectScenarioService({ modules: scenario(f.dir, ['stubborn']), apps: f.apps });
    const result = await service.run('project', 'trial');
    assert.equal(result.ok, false); assert.equal(result.error, 'scenario-cleanup-failed');
    assert.equal(result.cleanup[0].error, 'app-cleanup-timeout');
    const retained = f.taskRuns.get(result.cleanup[0].runId); assert.ok(retained); assert.equal(retained.exited, false);
    assert.equal((await createListenerSnapshotter()()).listeners.some(entry => entry.port === port), true);
  } finally {
    const runs = [...f.taskRuns.values()];
    for (const run of runs) run.pty.kill('SIGTERM');
    await Promise.all(runs.map(run => run.exitPromise));
  }
});

test('F6: delayed exit callback cannot remove a replacement task mapping', () => {
  const taskRuns = new Map(); let exited;
  const launcher = createTaskLauncher({ taskRuns, buildInteractivePtyEnv: () => ({}), randomSessionId: () => 'same-id',
    spawnPty: () => ({ pid: 123, onData() {}, onExit: callback => { exited = callback; } }),
  });
  launcher({ label: 'fixture', command: 'fixture', type: 'process', cwd: '/', workspaceDir: '/' });
  const replacement = { marker: 'replacement' }; taskRuns.set('same-id', replacement);
  exited({ exitCode: 0 }); assert.equal(taskRuns.get('same-id'), replacement);
});

test('F5: an exhausted startup deadline never launches the next dependency', async t => {
  const dir = registry(t, [{ ...definition('worker'), start: { taskLabel: 'serve' } }]);
  const taskRuns = new Map(), launched = []; let time = 0;
  const apps = createAppsService({ getWorkspaceDir: () => dir, taskRuns, state: createAppsStateStore({ file: path.join(dir, 'state.json') }),
    now: () => time, snapshot: async () => ({ ok: true, listeners: [] }),
    loadTasksForWorkspace: () => ({ tasks: [
      { label: 'first', command: 'fictional' }, { label: 'second', command: 'fictional' },
      { label: 'serve', command: 'fictional', dependsOn: ['first', 'second'] },
    ] }),
    launchTask: (spec, hooks) => {
      launched.push(spec.label);
      queueMicrotask(() => { time = 101; hooks.onExit({ runId: 'dependency', exitCode: 0 }); });
      return { runId: 'dependency', pid: 1 };
    },
  });
  assert.equal((await apps.start('worker', { deadline: 100 })).error, 'app-start-timeout');
  assert.deepEqual(launched, ['first']);
});
