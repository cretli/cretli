/**
 * "Connect" (stage 3) through the REST routes with the real task launcher and
 * a fake PTY: the launcher gets `ssh -F <generated file> -- <alias>`, the
 * finished run is scoped to the expected workspace, the Include line does not
 * change the argv, and unknown/unrendered aliases or a project without a
 * workspace are refused. The config status route reports the manual command.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-connect-'));
process.env.CURSOR_REMOTE_TEST_DATA_DIR = dataDir;
process.env.CRETLI_DATA_DIR = dataDir;
const auth = await import('../lib/auth.js');
const { createProjectStore } = await import('../lib/projects/store.js');
const { registerProjectsRoutes } = await import('../lib/routes/projects-routes.js');
const { createSshConnectService, pickConnectWorkspace } = await import('../lib/projects/connect.js');
const { createTaskLauncher } = await import('../lib/apps/task-launcher.js');
const { fakeRunner, layout } = await import('./projects-ssh-helpers.js');

const FIXTURE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'ssh-g', 'a-no-user-blocks', 'shop-prod.txt'), 'utf8');

/** Minimal node-pty stand-in: records the spawn and lets the test end the process. */
function fakePtyFactory() {
  /** @type {any[]} */
  const spawns = [];
  const spawnPty = (/** @type {string} */ command, /** @type {string[]} */ args, /** @type {any} */ opts) => {
    let exit = (/** @type {any} */ _info) => {};
    const proc = {
      pid: 4242 + spawns.length,
      onData() { return { dispose() {} }; },
      onExit(/** @type {any} */ cb) { exit = cb; return { dispose() {} }; },
      write() {},
      resize() {},
      kill() { exit({ exitCode: 0 }); },
      finish() { exit({ exitCode: 0 }); },
    };
    spawns.push({ command, args: [...args], opts, proc });
    return proc;
  };
  return { spawns, spawnPty: /** @type {any} */ (spawnPty) };
}

test('pickConnectWorkspace: current folder when it belongs to the project, else the first', () => {
  const project = { workspaceFolders: ['/w/one', '/w/two'] };
  assert.equal(pickConnectWorkspace(project, '/w/two'), '/w/two');
  assert.equal(pickConnectWorkspace(project, '/elsewhere'), '/w/one');
  assert.equal(pickConnectWorkspace(project, ''), '/w/one');
  assert.equal(pickConnectWorkspace({ workspaceFolders: [] }, '/w/one'), '');
});

test('connect + config status routes with the real task launcher', async (t) => {
  const dirs = layout();
  t.after(() => { dirs.cleanup(); fs.rmSync(dataDir, { recursive: true, force: true }); });
  auth.setPassword('projects-connect-password-123');
  const session = auth.createSession();
  const headers = {
    cookie: `cr_session=${session}`,
    [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(session),
    'Content-Type': 'application/json',
  };

  const wsOne = path.join(dirs.root, 'ws-one');
  const wsTwo = path.join(dirs.root, 'ws-two');
  for (const dir of [wsOne, wsTwo]) fs.mkdirSync(dir);
  const store = createProjectStore({ dataDir });
  store.create({
    name: 'Shop',
    workspaceFolders: [wsOne, wsTwo],
    environments: [{ kind: 'production', label: 'Prod', hosts: [
      { id: 'bastion', alias: 'shop-bastion', hostname: 'bastion.example.com', user: 'ops' },
      { id: 'web', alias: 'shop-prod', hostname: 'web.example.com', user: 'deploy', jumpHostId: 'bastion' },
    ] }],
  });
  store.create({ name: 'Lonely', environments: [{ kind: 'staging', label: 'Stage', hosts: [{ id: 'lonely', alias: 'lonely-box', hostname: 'lonely.example.com' }] }] });
  // The same alias in two projects is left out of the generated file (aliasDuplicate).
  store.create({ name: 'Dup A', workspaceFolders: [wsOne], environments: [{ kind: 'staging', label: 'A', hosts: [{ id: 'dupa', alias: 'twin', hostname: 'a.example.com' }] }] });
  store.create({ name: 'Dup B', workspaceFolders: [wsOne], environments: [{ kind: 'staging', label: 'B', hosts: [{ id: 'dupb', alias: 'twin', hostname: 'b.example.com' }] }] });

  const fake = fakeRunner((cmd, args) => {
    if (cmd === 'ssh' && args[0] === '-G') return { stdout: FIXTURE.replaceAll('shop-prod', args.at(-1)) };
    return {};
  });
  const pty = fakePtyFactory();
  const taskRuns = new Map();
  let nextRun = 0;
  const launchTask = createTaskLauncher({
    taskRuns,
    buildInteractivePtyEnv: (overrides = {}) => ({ ...overrides }),
    randomSessionId: () => `run-${++nextRun}`,
    // The server snapshot is a different workspace: the connect scope must win over it.
    buildTaskRunScopeSnapshot: () => ({ workspaceFile: '/other/other.code-workspace', cwd: '/other' }),
    spawnPty: pty.spawnPty,
  });
  const connect = createSshConnectService({
    projectStore: store, homeDir: dirs.homeDir, dataDir, tmpRoot: dirs.tmpRoot, runner: fake.runner, launchTask,
  });

  const app = express();
  app.use(express.json());
  app.use(auth.requireAuth);
  app.use((req, _res, next) => { if (req.headers['x-test-limited']) req.mcpIntegration = {}; next(); });
  registerProjectsRoutes(app, { store, connect });
  const server = await new Promise((resolve) => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function call(url, method = 'GET', body, customHeaders = headers) {
    const res = await fetch(base + url, { method, headers: customHeaders, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  for (const url of ['/api/projects/ssh/config/refresh', '/api/projects/ssh/connect']) {
    assert.equal((await call(url, 'POST', {}, { 'Content-Type': 'application/json' })).status, 401, url);
    assert.equal((await call(url, 'POST', {}, { ...headers, 'x-test-limited': '1' })).status, 403, `${url} integration`);
  }

  const instanceId = store.ensureInstanceId();
  const file = path.join(dirs.sshDir, 'config.d', `cretli-${instanceId}`);
  const displayFile = `~/.ssh/config.d/cretli-${instanceId}`;

  // No Include in ~/.ssh/config: the manual command uses -F, no conflict check runs.
  const statusNoInclude = await call('/api/projects/ssh/config/refresh', 'POST', {});
  assert.equal(statusNoInclude.status, 200);
  assert.equal(statusNoInclude.body.file, file);
  assert.equal(statusNoInclude.body.includeLine, `Include ${displayFile}`);
  assert.equal(statusNoInclude.body.include.present, false);
  assert.equal(statusNoInclude.body.conflictCheck, 'skipped');
  const webNoInclude = statusNoInclude.body.hosts.find((h) => h.alias === 'shop-prod');
  assert.equal(webNoInclude.manualCommand, `ssh -F ${displayFile} shop-prod`);
  assert.equal(webNoInclude.inFile, true);
  assert.deepEqual(statusNoInclude.body.hosts.filter((h) => h.alias === 'twin').map((h) => [h.inFile, h.skippedReason]), [[false, 'aliasDuplicate'], [false, 'aliasDuplicate']]);
  assert.equal(fake.calls.filter((c) => c.args[0] === '-G').length, 0);

  // Connect from the second workspace of the project, without the Include line.
  const workspaceFile = path.join(wsTwo, 'two.code-workspace');
  const first = await call('/api/projects/ssh/connect', 'POST', { alias: 'shop-prod', workspaceFolder: wsTwo, workspaceFile });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.workspaceDir, wsTwo);
  assert.equal(pty.spawns.length, 1);
  assert.equal(pty.spawns[0].command, 'ssh');
  assert.deepEqual(pty.spawns[0].args, ['-F', file, '--', 'shop-prod']);
  assert.equal(pty.spawns[0].opts.cwd, wsTwo);
  const run = taskRuns.get(first.body.runId);
  assert.ok(run, 'the run is registered');
  assert.equal(run.cwd, wsTwo);
  assert.equal(run.workspaceFile, workspaceFile);
  assert.equal(run.taskLabel, 'ssh shop-prod');
  assert.match(fs.readFileSync(file, 'utf8'), /^Host shop-prod$/m);

  // A current view outside the project: first workspace folder, no workspace file.
  const second = await call('/api/projects/ssh/connect', 'POST', { alias: 'shop-bastion', workspaceFolder: '/not/in/project', workspaceFile: '/not/in/project/x.code-workspace' });
  assert.equal(second.status, 200);
  const secondRun = taskRuns.get(second.body.runId);
  assert.equal(secondRun.cwd, wsOne);
  assert.equal(secondRun.workspaceFile, '');
  assert.deepEqual(pty.spawns[1].args, ['-F', file, '--', 'shop-bastion']);

  // Add the Include line: the status switches to `ssh <alias>`, Connect keeps the same -F path.
  fs.writeFileSync(path.join(dirs.sshDir, 'config'), `Include ${displayFile}\n\nHost *\n  ServerAliveInterval 30\n`, { mode: 0o600 });
  const userConfigBefore = fs.readFileSync(path.join(dirs.sshDir, 'config'), 'utf8');
  const statusInclude = await call('/api/projects/ssh/config/refresh', 'POST', {});
  assert.equal(statusInclude.status, 200);
  assert.deepEqual(statusInclude.body.include, { present: true, beforeFirstHost: true, line: 1 });
  assert.equal(statusInclude.body.conflictCheck, 'ok');
  assert.equal(statusInclude.body.hosts.find((h) => h.alias === 'shop-prod').manualCommand, 'ssh shop-prod');
  assert.ok(fake.calls.some((c) => c.args[0] === '-G'));
  const third = await call('/api/projects/ssh/connect', 'POST', { alias: 'shop-prod', workspaceFolder: wsOne });
  assert.equal(third.status, 200);
  assert.deepEqual(pty.spawns[2].args, ['-F', file, '--', 'shop-prod']);
  assert.equal(taskRuns.get(third.body.runId).cwd, wsOne);
  assert.equal(fs.readFileSync(path.join(dirs.sshDir, 'config'), 'utf8'), userConfigBefore, '~/.ssh/config is never written');

  // A finished run leaves the map.
  pty.spawns[0].proc.finish();
  assert.equal(taskRuns.has(first.body.runId), false);

  // Refusals: unknown alias 400, alias not in the generated file 409, project without workspace 400.
  const spawnsBefore = pty.spawns.length;
  assert.deepEqual((await call('/api/projects/ssh/connect', 'POST', { alias: 'nope' })).body, { ok: false, error: 'sshAliasUnknown', field: 'alias' });
  assert.equal((await call('/api/projects/ssh/connect', 'POST', { alias: 'nope' })).status, 400);
  assert.equal((await call('/api/projects/ssh/connect', 'POST', {})).status, 400);
  const twin = await call('/api/projects/ssh/connect', 'POST', { alias: 'twin', workspaceFolder: wsOne });
  assert.equal(twin.status, 409);
  assert.equal(twin.body.error, 'sshAliasNotInFile');
  const lonely = await call('/api/projects/ssh/connect', 'POST', { alias: 'lonely-box', workspaceFolder: wsOne });
  assert.equal(lonely.status, 400);
  assert.equal(lonely.body.error, 'projectNoWorkspace');
  assert.equal(pty.spawns.length, spawnsBefore, 'refused requests start no process');
});

test('connect without a launcher is unavailable (503), not a silent no-op', (t) => {
  const dirs = layout();
  t.after(dirs.cleanup);
  const store = createProjectStore({ dataDir: dirs.dataDir });
  store.create({ name: 'P', workspaceFolders: [dirs.root], environments: [{ kind: 'staging', label: 'S', hosts: [{ id: 'h', alias: 'h1', hostname: 'h.example.com' }] }] });
  const service = createSshConnectService({ projectStore: store, homeDir: dirs.homeDir, dataDir: dirs.dataDir, tmpRoot: dirs.tmpRoot, runner: fakeRunner().runner });
  assert.throws(() => service.connect({ alias: 'h1' }), (err) => err.code === 'connectUnavailable' && err.status === 503);
});

test('UI helpers: Include state, per-host map, conflicts, error keys', async () => {
  const { conflictAliases, hostStatusMap, includeState, sshConfigErrorKey } = await import('../app_front/features/projects/sshConfig.js');
  assert.equal(includeState(null), 'missing');
  assert.equal(includeState({ include: { present: false } }), 'missing');
  assert.equal(includeState({ include: { present: true, beforeFirstHost: false } }), 'inside-block');
  assert.equal(includeState({ include: { present: true, beforeFirstHost: true } }), 'present');
  const status = { hosts: [{ hostId: 'a', alias: 'web', conflict: true }, { hostId: 'b', alias: 'db', conflict: false }, { hostId: 'c', alias: 'api', conflict: true }] };
  assert.equal(hostStatusMap(status).get('b').alias, 'db');
  assert.equal(hostStatusMap(null).size, 0);
  assert.deepEqual(conflictAliases(status), ['api', 'web']);
  assert.equal(sshConfigErrorKey({ error: 'sshAliasNotInFile' }), 'projects.ssh.errors.sshAliasNotInFile');
  assert.equal(sshConfigErrorKey({ error: 'somethingElse' }), 'projects.ssh.errors.sshConfigUnavailable');
  assert.equal(sshConfigErrorKey(null), 'projects.ssh.errors.sshConfigUnavailable');
});
