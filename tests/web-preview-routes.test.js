import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import express from 'express';
import { createSession, setPassword } from '../lib/auth.js';
import { registerWebPreviewRoutes } from '../lib/routes/web-preview-routes.js';
import { createAppsService } from '../lib/apps/service.js';
import { createAppsStateStore } from '../lib/apps/state-store.js';
import { createTaskLauncher } from '../lib/apps/task-launcher.js';
import { createListenerSnapshotter } from '../lib/apps/monitor.js';

const reservePort = () => new Promise((resolve) => {
  const server = createServer();
  server.listen(0, '127.0.0.1', () => {
    const port = server.address().port;
    server.close(() => resolve(port));
  });
});

test('real Apps task run serves the Web route and is stopped only after its final lease', async () => {
  assert.equal(setPassword('test-password-for-web-preview').ok, true);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-web-apps-'));
  const port = await reservePort();
  fs.mkdirSync(path.join(repo, '.cretli'));
  fs.writeFileSync(path.join(repo, '.cretli', 'apps.json'), JSON.stringify({ apps: [{
    id: 'frontend', name: 'Frontend', exposure: 'local',
    start: { taskLabel: 'Web: dev' },
    ports: [{ port, bind: '127.0.0.1', role: 'http', healthPath: '/health' }],
  }] }));
  const taskRuns = new Map();
  const apps = createAppsService({
    getWorkspaceDir: () => repo, taskRuns,
    loadTasksForWorkspace: () => ({ tasks: [{ label: 'Web: dev', type: 'process', command: process.execPath, args: ['-e', `require('http').createServer((req,res)=>{res.writeHead(200);res.end('web-fixture')}).listen(${port},'127.0.0.1')`], cwd: repo }] }),
    launchTask: createTaskLauncher({ taskRuns, buildInteractivePtyEnv: (env = {}) => ({ ...process.env, ...env }), randomSessionId: () => crypto.randomUUID(), buildTaskRunScopeSnapshot: () => ({ workspaceFile: '', cwd: repo }) }),
    snapshot: createListenerSnapshotter(), state: createAppsStateStore({ file: path.join(repo, 'state.json') }),
  });
  const app = express();
  app.use(express.json());
  const previews = registerWebPreviewRoutes(app, { apps, modules: { getModules: () => ({ manifest: { modules: [{ id: 'web', repoFolder: repo, web: { frontendAppId: 'frontend', serviceAppIds: [], route: '/product', tasks: { dev: 'Web: dev' } } }] } }) } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const token = createSession();
  const call = async (method, url) => {
    const response = await fetch(base + url, { method, headers: { cookie: `cr_session=${encodeURIComponent(token)}` } });
    return { status: response.status, body: await response.json() };
  };
  try {
    const route = '/api/projects/project/modules/web/web/previews';
    const first = await call('POST', route);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const second = await call('POST', route);
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(taskRuns.size, 1);
    assert.equal([...taskRuns.values()][0].taskLabel, 'Web: dev');
    let page = null;
    for (let i = 0; i < 50; i += 1) {
      try { page = await fetch(first.body.url); if (page.ok) break; } catch { /* Wait for the Apps task run. */ }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(await page?.text(), 'web-fixture');
    assert.equal((await call('GET', `/api/web/previews/${first.body.leaseId}`)).body.ready, true);
    assert.equal((await call('DELETE', `/api/web/previews/${first.body.leaseId}`)).body.stopped, false);
    assert.equal(taskRuns.size, 1);
    assert.equal((await call('DELETE', `/api/web/previews/${second.body.leaseId}`)).body.stopped, true);
    assert.equal(taskRuns.size, 0);
  } finally {
    previews.dispose();
    for (const run of taskRuns.values()) { try { run.pty.kill(); } catch { /* The fixture already exited. */ } }
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('HTTP Web previews share one frontend and Android API, isolate leases and preserve foreign listeners', async () => {
  assert.equal(setPassword('test-password-for-web-preview').ok, true);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-web-preview-'));
  const ports = { api: await reservePort(), shop: await reservePort(), admin: await reservePort(), search: await reservePort(), broken: await reservePort(), conflict: await reservePort() };
  const children = new Map();
  const foreign = spawn(process.execPath, ['-e', `require('http').createServer((req,res)=>{res.writeHead(200);res.end('foreign')}).listen(${ports.conflict},'127.0.0.1')`], { stdio: 'ignore' });
  const starts = new Map();
  const definitions = Object.entries(ports).map(([id, port]) => ({ id, start: id === 'conflict' ? { external: true } : { command: 'node' }, ports: [{ port, bind: '127.0.0.1', role: id === 'api' ? 'api' : 'http', healthPath: '/health' }] }));
  const apps = {
    list: () => ({ ok: true, apps: definitions }),
    async start(id) {
      starts.set(id, (starts.get(id) || 0) + 1);
      if (id === 'broken') return { ok: false, status: 503, error: 'start-failed' };
      const child = spawn(process.execPath, ['-e', `require('http').createServer((req,res)=>{res.writeHead(200);res.end('${id}')}).listen(${ports[id]},'127.0.0.1')`], { stdio: 'ignore' });
      children.set(id, child);
      for (let i = 0; i < 50; i += 1) {
        try { const response = await fetch(`http://127.0.0.1:${ports[id]}/health`); if (response.ok) break; } catch { /* Wait for the owned fixture process. */ }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      return { ok: true, runId: `run-${id}` };
    },
    async stop(id, opts) {
      if (!children.has(id)) return { ok: false, error: 'app-not-running' };
      assert.equal(opts.expectedRunId, `run-${id}`);
      children.get(id).kill(); children.delete(id); return { ok: true };
    },
    async status() {
      return { ok: true, apps: definitions.map((entry) => {
        const owned = children.has(entry.id);
        const foreign = entry.id === 'conflict';
        return { id: entry.id, status: owned ? 'running' : 'stopped', external: Boolean(entry.start.external), runId: owned ? `run-${entry.id}` : null,
          ports: entry.ports.map((port) => ({ ...port, listening: owned || foreign, ownedBy: owned ? 'app' : (foreign ? 'foreign' : 'none'), health: { ok: owned } })) };
      }) };
    },
  };
  const profiles = {
    shop: { id: 'shop', repoFolder: repo, web: { frontendAppId: 'shop', apiAppId: 'api', serviceAppIds: [], route: '/cart', tasks: {} } },
    admin: { id: 'admin', repoFolder: repo, web: { frontendAppId: 'admin', apiAppId: 'api', serviceAppIds: [], route: '/dashboard', tasks: {} } },
    broken: { id: 'broken', repoFolder: repo, web: { frontendAppId: 'broken', apiAppId: 'api', serviceAppIds: ['search'], route: '/', tasks: {} } },
    conflict: { id: 'conflict', repoFolder: repo, web: { frontendAppId: 'conflict', apiAppId: 'api', serviceAppIds: [], route: '/', tasks: {} } },
  };
  const app = express();
  app.use(express.json());
  const previews = registerWebPreviewRoutes(app, { apps, modules: { getModules: () => ({ manifest: { modules: Object.values(profiles) } }) } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const owner = createSession();
  const other = createSession();
  const call = async (method, url, body, token = owner) => {
    const response = await fetch(base + url, { method, headers: { cookie: `cr_session=${encodeURIComponent(token)}`, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  try {
    for (let i = 0; i < 50; i += 1) {
      try { if ((await fetch(`http://127.0.0.1:${ports.conflict}/`)).ok) break; } catch { /* Wait for the foreign fixture. */ }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const route = (id) => `/api/projects/project/modules/${id}/web/previews`;
    assert.equal((await fetch(base + route('shop'), { method: 'POST' })).status, 403);
    const [first, second] = await Promise.all([call('POST', route('shop')), call('POST', route('shop'))]);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(starts.get('shop'), 1);
    assert.equal(starts.get('api'), 1);
    assert.equal(first.body.url, `http://127.0.0.1:${ports.shop}/cart`);
    assert.equal((await call('GET', `/api/web/previews/${first.body.leaseId}`)).body.ready, true);
    assert.equal((await call('GET', `/api/web/previews/${first.body.leaseId}`, null, other)).status, 404);
    assert.equal((await call('DELETE', `/api/web/previews/${first.body.leaseId}`)).body.stopped, false);
    assert.equal((await call('DELETE', `/api/web/previews/${second.body.leaseId}`)).body.stopped, true);
    assert.equal(children.has('api'), true);
    assert.equal(await (await fetch(`http://127.0.0.1:${ports.api}/android/sync`)).text(), 'api');
    const admin = await call('POST', route('admin'));
    assert.equal(admin.status, 200);
    assert.equal(starts.get('api'), 1);
    assert.equal((await call('POST', route('broken'))).body.error, 'start-failed');
    assert.equal(children.has('search'), false);
    assert.equal((await call('POST', route('conflict'))).body.error, 'port-in-use');
    assert.equal(await (await fetch(`http://127.0.0.1:${ports.conflict}/`)).text(), 'foreign');
    assert.equal((await call('POST', route('admin'), { route: '//evil.example' })).body.error, 'invalid-route');
    children.get('admin').kill();
    children.delete('admin');
    const failedStatus = await call('GET', `/api/web/previews/${admin.body.leaseId}`);
    assert.equal(failedStatus.body.ready, false);
    assert.equal(failedStatus.body.services.find((service) => service.appId === 'admin').status, 'stopped');
    assert.equal((await call('DELETE', `/api/web/previews/${admin.body.leaseId}`)).body.stopped, false);
    assert.equal(children.has('api'), true);
    assert.equal(await (await fetch(`http://127.0.0.1:${ports.api}/android/sync`)).text(), 'api');
    assert.equal(foreign.exitCode, null);
  } finally {
    previews.dispose();
    foreign.kill();
    for (const child of children.values()) child.kill();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('R1A1-F2/F4/F8: real auth/CSRF/widget gate and Browser binding protect preview lifecycle', async () => {
  const { requireAuth, getCsrfTokenForSessionToken } = await import('../lib/auth.js');
  const { installWidgetApiGate } = await import('../lib/widget/widget-http.ts');
  const { createWidgetInstallation, createWidgetAccessToken } = await import('../lib/widget/widget-installations.ts');
  assert.equal(setPassword('test-password-for-web-preview').ok, true);
  const owner = createSession(); const other = createSession();
  const browserManager = { sessions: new Map([['browser', { ownerSessionId: owner.split('.')[0], tabs: new Map([['tab', {}]]) }],
    ['foreign-browser', { ownerSessionId: other.split('.')[0], tabs: new Map([['tab', {}]]) }]]) };
  const installation = createWidgetInstallation({ name: 'Web preview test', workspaceFile: '/repo/test.code-workspace',
    workspaceFolder: '/repo', allowedOrigins: ['https://widget.example.com'], permissions: ['context'], enabled: true });
  const widget = createWidgetAccessToken({ installationId: installation.id, origin: 'https://widget.example.com', pageSessionId: 'page' });
  const definitions = [{ id: 'web', start: { command: 'fixture' }, ports: [{ port: 4000, role: 'http' }] }];
  const runs = new Map(); let stops = 0;
  const apps = {
    list: () => ({ ok: true, apps: definitions }),
    status: async () => ({ ok: true, apps: definitions.map(app => ({ ...app, runId: runs.get(app.id), status: runs.has(app.id) ? 'running' : 'stopped' })) }),
    start: async id => { runs.set(id, 'owned'); return { ok: true, runId: 'owned' }; },
    stop: async (id, opts) => { assert.equal(opts.expectedRunId, runs.get(id)); runs.delete(id); stops += 1; return { ok: true }; },
  };
  const modules = [{ id: 'shop', repoFolder: '/repo', web: { frontendAppId: 'web', route: '/' } },
    { id: 'inactive-api-consumer', repoFolder: '/repo', web: { frontendAppId: 'other', apiAppId: 'web', route: '/' } }];
  const app = express(); app.use(express.json()); app.use(requireAuth); installWidgetApiGate(app);
  const previews = registerWebPreviewRoutes(app, { apps, browserManager, modules: { getModules: () => ({ manifest: { modules } }) } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const route = '/api/projects/project/modules/shop/web/previews';
  const call = async (method, url, { token = owner, csrf = true, bearer, body } = {}) => {
    const response = await fetch(base + url, { method, headers: {
      cookie: `cr_session=${encodeURIComponent(token)}`, 'content-type': 'application/json',
      ...(csrf ? { 'x-cretli-csrf': getCsrfTokenForSessionToken(token) } : {}),
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  };
  try {
    assert.equal((await fetch(base + route, { method: 'POST' })).status, 401);
    assert.equal((await call('POST', route, { csrf: false })).body.csrfRequired, true);
    assert.equal((await call('POST', route, { bearer: widget })).status, 403);
    assert.equal(runs.size, 0);
    const first = await call('POST', route);
    assert.equal(first.status, 200);
    const leaseRoute = `/api/web/previews/${first.body.leaseId}`;
    for (const [method, suffix] of [['GET', ''], ['DELETE', ''], ['POST', '/binding']]) {
      assert.equal((await call(method, leaseRoute + suffix, { bearer: widget })).status, 403);
    }
    assert.equal((await call('DELETE', leaseRoute, { csrf: false })).status, 403);
    assert.equal((await call('POST', leaseRoute + '/binding', { csrf: false, body: { sessionId: 'browser', tabId: 'tab' } })).status, 403);
    assert.equal((await call('GET', leaseRoute, { token: other })).status, 404);
    assert.equal((await call('POST', leaseRoute + '/binding', { body: { sessionId: 'foreign-browser', tabId: 'tab' } })).status, 404);
    assert.equal((await call('POST', leaseRoute + '/binding', { body: { sessionId: 'browser', tabId: 'tab' } })).status, 200);
    browserManager.sessions.get('browser').tabs.delete('tab');
    await previews.sweep();
    assert.equal((await call('GET', leaseRoute)).status, 404);
    assert.equal(runs.has('web'), true);
    assert.equal(stops, 0);
    // Removing the inactive API declaration makes final cleanup eligible again.
    modules.pop(); await previews.sweep();
    assert.equal(runs.has('web'), false);
    assert.equal(stops, 1);
  } finally {
    previews.dispose();
    await new Promise(resolve => server.close(resolve));
  }
});
