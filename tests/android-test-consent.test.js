import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createAndroidTestMcpTools } from '../lib/mcp/builtin/android-test-tools.js';
import { BUILTIN_TOOLS as BUILTIN_MCP_TOOLS } from '../lib/mcp/builtin/catalog.js';
import { MCP_CRETILI_BRIDGE_PREFIX } from '../lib/mcp/mcp-tool-names.js';
import { createRunnerFixture, BASE_CONFIG } from './helpers/android-test-fixture.js';
import { getChatByIdAsync, addChatAsync } from '../lib/persist/chats-persist.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProjectModuleService } from '../lib/projects/module-service.js';

const tools = (runner, waitMs = 50) => Object.fromEntries(createAndroidTestMcpTools({ runner, waitMs }).map((tool) => [tool.name, tool]));
const call = (tool, args, f, chatId = 'chat-a') => tool.handler(args, { session: { workspaceFolder: f.workspace, chatId, mode: 'agent' } });
async function addMcpChat(id, workspace) {
  await addChatAsync(id, id, '', workspace, undefined, { id, agentTransport: 'codex' });
  return getChatByIdAsync(id);
}

test('MCP without a grant: consent-pending card, nothing built or touched; once starts the run without another MCP call', async (t) => {
  const f = createRunnerFixture({ count: 2 });
  t.after(f.cleanup);
  await addMcpChat('chat-a', f.workspace);
  const mcp = tools(f.runner);
  const result = await call(mcp.android_test_run, { suite: 'unit', devices: ['pool'] }, f);
  assert.equal(result.structuredContent.error, 'consent-pending');
  const { runId, consentId } = result.structuredContent;
  assert.ok(runId && consentId);
  assert.equal(f.builds.length, 0);
  assert.equal(f.calls.length, 0);
  assert.equal(f.runner.get(runId, f.workspace).status, 'awaiting-consent');
  const [prompt] = f.consent.list('chat-a');
  assert.equal(prompt.id, consentId);
  assert.deepEqual(prompt.commands, [BASE_CONFIG.build[0].join(' ')]);
  assert.equal(prompt.operationTarget, null, 'non-module chat retains ordinary workspace behavior');
  assert.equal(f.consent.resolve(consentId, 'once', { chatId: 'chat-a' }).ok, true);
  await new Promise((r) => setImmediate(r));
  const run = await f.runner.whenDone(runId);
  assert.equal(run.status, 'completed');
  assert.equal(f.builds.length, 1);
  // The grant now covers the same config bytes: the next call starts at once.
  const again = await call(mcp.android_test_run, { suite: 'unit', devices: ['pool'] }, f);
  assert.equal(again.structuredContent.ok, true);
  await f.runner.whenDone(again.structuredContent.runId);
});

test('MCP android_test_run resolves two chat worktrees from authoritative chat rows, ignoring view module hints', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'android-module-repo-'));
  const workA = path.join(f.root, 'work-a'), workB = path.join(f.root, 'work-b');
  for (const work of [workA, workB]) {
    fs.mkdirSync(path.join(work, 'app', '.cretli'), { recursive: true });
    fs.cpSync(path.join(f.workspace, '.cretli', 'android-test.json'), path.join(work, 'app', '.cretli', 'android-test.json'));
  }
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-module-data-'));
  t.after(() => { fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(dataDir, { recursive: true, force: true }); });
  const project = { id: 'project', name: 'Android', workspaceId: 'ws-module', workspaceFolders: [repo], moduleManifest: { version: 1, defaultModuleId: 'app', modules: [{ id: 'app', name: 'Application', repoFolder: repo, relativePath: 'app', capabilities: ['android'], runProfiles: [] }], dismissedCandidates: [] } };
  const moduleService = createProjectModuleService({ dataDir, store: { file: path.join(dataDir, 'projects.json'), list: () => [{ ...project, id: 'decoy', workspaceId: 'other-workspace' }, project], get: () => project } });
  const modules = moduleService;
  const chats = new Map([
    ['chat-work-a', { id: 'chat-work-a', workspaceId: 'ws-module', workspaceFolder: repo, executionFolder: workA, moduleId: 'app' }],
    ['chat-work-b', { id: 'chat-work-b', workspaceId: 'ws-module', workspaceFolder: repo, executionFolder: workB, moduleId: 'app' }],
  ]);
  const starts = [];
  const runner = {
    start: async (input) => {
      starts.push(input);
      return { ok: true, run: { id: `run-${input.chatId}`, status: 'building', operationTarget: input.operationTarget } };
    },
    get: () => null,
    list: () => [],
    stop: () => ({ ok: true }),
  };
  const mcp = Object.fromEntries(createAndroidTestMcpTools({ runner, waitMs: 1, moduleService: modules, getChat: async (id) => chats.get(id) }).map((tool) => [tool.name, tool]));
  for (const [chatId, work] of [['chat-work-a', workA], ['chat-work-b', workB]]) {
    const result = await mcp.android_test_run.handler({ suite: 'unit' }, { session: { chatId, workspaceFolder: f.workspace, moduleId: 'wrong-view-module' } });
    assert.equal(result.structuredContent.ok, true);
    assert.equal(starts.at(-1).operationTarget.path, path.join(work, 'app'));
    assert.equal(starts.at(-1).operationTarget.moduleId, 'app');
    assert.equal(starts.at(-1).workspace, f.workspace, 'history remains under the authorized session scope');
    assert.equal(starts.at(-1).operationTarget.path, moduleService.resolveForChat({ chat: chats.get(chatId) }).resolvedPath);
    assert.equal(starts.at(-1).chatId, chatId);
  }
  const missing = await mcp.android_test_run.handler({ suite: 'unit' }, { session: { chatId: 'deleted-chat', workspaceFolder: f.workspace } });
  assert.equal(missing.structuredContent.error, 'chat-not-found');
  assert.equal(starts.length, 2, 'missing chat cannot fall back to the session folder');
});

test('MCP: consent arriving within the wait returns the started runId', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  await addMcpChat('chat-a', f.workspace);
  const mcp = tools(f.runner, 2000);
  const pending = call(mcp.android_test_run, { suite: 'unit', devices: ['pool'] }, f);
  for (let i = 0; i < 100 && !f.consent.list('chat-a').length; i++) await new Promise((r) => setTimeout(r, 5));
  const [prompt] = f.consent.list('chat-a');
  f.consent.resolve(prompt.id, 'once', { chatId: 'chat-a' });
  const result = await pending;
  assert.equal(result.structuredContent.ok, true);
  await f.runner.whenDone(result.structuredContent.runId);
});

test('deny → consent-denied, timeout → consent-timeout, nothing runs', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  await addMcpChat('chat-a', f.workspace); await addMcpChat('chat-b', f.workspace);
  const mcp = tools(f.runner);
  const first = (await call(mcp.android_test_run, { suite: 'unit' }, f)).structuredContent;
  f.consent.resolve(first.consentId, 'deny', { chatId: 'chat-a' });
  await new Promise((r) => setImmediate(r));
  assert.equal(f.runner.get(first.runId, f.workspace).status, 'consent-denied');
  const second = (await call(mcp.android_test_run, { suite: 'unit' }, f, 'chat-b')).structuredContent;
  f.fireConsentTimeout();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.runner.get(second.runId, f.workspace).status, 'consent-timeout');
  assert.equal(f.builds.length, 0);
  assert.equal(f.calls.length, 0);
});

test('changing the config bytes needs a new consent', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  await addMcpChat('chat-a', f.workspace);
  await f.grantAndStart({ suite: 'unit' });
  const mcp = tools(f.runner);
  f.writeConfig({ ...BASE_CONFIG, build: [['./gradlew', ':app:assembleRelease']] });
  const result = (await call(mcp.android_test_run, { suite: 'unit' }, f)).structuredContent;
  assert.equal(result.error, 'consent-pending');
  assert.equal(f.builds.length, 1, 'only the first, consented build ran');
  f.runner.stop(result.runId, f.workspace);
});

test('consent cannot come from MCP: a consent argument and an agent-side hash are refused', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const mcp = tools(f.runner);
  const refused = await call(mcp.android_test_run, { suite: 'unit', consent: { hash: await f.hash() } }, f);
  assert.equal(refused.structuredContent.error, 'consent-not-allowed');
  await assert.rejects(() => f.runner.start({ workspace: f.workspace, chatId: 'chat-a', suite: 'unit', source: 'mcp', consentHash: 'x' }), { code: 'consent-not-allowed' });
  assert.equal(f.consent.list('chat-a').length, 0);
  assert.equal(f.builds.length, 0);
});

test('MCP tool names fit the bridge budget, mutating flags and catalog membership', () => {
  for (const name of ['android_test_run', 'android_test_runs', 'android_test_stop']) {
    assert.ok(name.length <= 18, name);
    assert.ok((MCP_CRETILI_BRIDGE_PREFIX + name).length <= 64);
    assert.ok(BUILTIN_MCP_TOOLS.some((tool) => tool.name === name), `${name} in catalog`);
  }
  const byName = Object.fromEntries(BUILTIN_MCP_TOOLS.map((tool) => [tool.name, tool]));
  assert.equal(byName.android_test_run.readOnly, false);
  assert.equal(byName.android_test_stop.readOnly, false);
  assert.equal(byName.android_test_runs.readOnly, true);
  assert.equal(byName.android_test_run.inputSchema.additionalProperties, false);
});

test('android_test_runs lists and details runs with artifact paths; android_test_stop cancels', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'flow' });
  const mcp = tools(f.runner);
  const list = (await call(mcp.android_test_runs, {}, f)).structuredContent;
  assert.equal(list.runs[0].runId, run.id);
  const detail = (await call(mcp.android_test_runs, { runId: run.id }, f)).structuredContent;
  assert.equal(detail.devices[0].status, 'passed');
  assert.ok(detail.devices[0].screenshots[0].endsWith('/screenshots/after-start.png'));
  assert.ok(detail.devices[0].artifacts.logcat.endsWith('/logcat.txt'));
  assert.equal((await call(mcp.android_test_runs, { runId: run.id }, { workspace: '/elsewhere' })).structuredContent.error, 'test-run-not-found');
  const stop = (await call(mcp.android_test_stop, { runId: run.id }, f)).structuredContent;
  assert.equal(stop.alreadyFinished, true);
});

test('REST: consent-required without a hash, owner + CSRF grant starts, widget/MCP callers refused, card answer route', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  assert.equal(auth.setPassword('android-test-consent').ok, true);
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  const runChat = { id: 'chat-rest', workspaceFolder: f.workspace, workspaceId: 'ws', moduleId: '' };
  const project = { id: 'rest-project', name: 'Android', workspaceId: 'ws', workspaceFolders: [f.workspace], moduleManifest: { version: 1, defaultModuleId: 'android', modules: [{ id: 'android', name: 'Android', repoFolder: f.workspace, relativePath: '.', capabilities: ['android'], runProfiles: [] }], dismissedCandidates: [] } };
  const routeModules = createProjectModuleService({ dataDir: f.root, store: { file: path.join(f.root, 'projects.json'), list: () => [project], get: () => project } });
  registerAndroidRoutes(app, { readSettings: () => ({}), testRunner: f.runner, testConsent: f.consent, getChat: async (id) => id === runChat.id ? runChat : null, moduleService: routeModules, scopeDeps: { getChat: async (id) => id === runChat.id ? runChat : null } });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/`;
  const q = `?workspaceFolder=${encodeURIComponent(f.workspace)}`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const post = (url, body, extra = {}) => fetch(base + url + q + (body.chatId ? `&chatId=${encodeURIComponent(body.chatId)}` : ''), { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const moduleTarget = { workspaceId: 'ws', moduleId: 'android', path: f.workspace, deviceId: f.serials[0], deviceIds: [f.serials[0]] };
  assert.equal((await post('test-runs', { suite: 'unit' })).status, 400, 'chatId is required');
  const required = await post('test-runs', { suite: 'unit', chatId: runChat.id, devices: [f.serials[0]] });
  assert.equal(required.status, 409);
  const body = await required.json();
  assert.equal(body.error, 'consent-required');
  assert.equal(body.consent.configPath, '.cretli/android-test.json');
  assert.deepEqual(body.consent.commands, [BASE_CONFIG.build[0].join(' ')]);
  assert.deepEqual(body.consent.operationTarget, { ok: true, ...moduleTarget });
  assert.equal(f.builds.length, 0);
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) assert.equal((await post('test-runs', { suite: 'unit', chatId: runChat.id, devices: [f.serials[0]], consent: { hash: body.consent.hash } }, { [field]: '1' })).status, 403);
  assert.equal((await fetch(base + 'test-runs' + q, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify({ suite: 'unit', chatId: runChat.id, devices: [f.serials[0]], consent: { hash: body.consent.hash } }) })).status, 403, 'CSRF required');
  assert.equal(f.builds.length, 0);
  assert.equal((await post('test-runs', { suite: 'unit', chatId: runChat.id, devices: [f.serials[0]], consent: { hash: 'stale' } })).status, 409);

  const started = await post('test-runs', { suite: 'unit', chatId: runChat.id, devices: [f.serials[0]], consent: { hash: body.consent.hash } });
  assert.equal(started.status, 202);
  const { run } = await started.json();
  await f.runner.whenDone(run.id);
  const detail = await (await fetch(base + `test-runs/${run.id}` + q + `&chatId=${runChat.id}`, { headers })).json();
  assert.equal(detail.run.status, 'completed');
  assert.equal(detail.run.operationTarget.moduleId, 'android');
  assert.equal(detail.run.operationTarget.path, f.workspace);
  assert.deepEqual(detail.run.operationTarget.deviceIds, [f.serials[0]]);
  const listed = await fetch(base + 'test-runs' + q + `&chatId=${runChat.id}`, { headers });
  assert.equal(listed.headers.get('cache-control'), 'no-store');

  const originalManifest = project.moduleManifest;
  project.moduleManifest = { ...originalManifest, defaultModuleId: '', modules: [originalManifest.modules[0], { ...originalManifest.modules[0], id: 'other' }] };
  const ambiguous = await post('test-runs', { suite: 'unit', chatId: runChat.id, devices: [f.serials[0]], moduleId: 'android', path: f.workspace });
  assert.equal(ambiguous.status, 409);
  assert.equal((await ambiguous.json()).error, 'module-selection-required');
  project.moduleManifest = originalManifest;

  // Chat card answer route: owner + CSRF only; the answer starts the pending run.
  const pending = await f.runner.start({ workspace: f.workspace, chatId: 'chat-z', suite: 'unit', source: 'mcp' });
  assert.equal(pending.consentPending, undefined, 'the REST grant already covers this config');
  await f.runner.whenDone(pending.run.id);
  f.writeConfig({ ...BASE_CONFIG, record: true });
  const card = await f.runner.start({ workspace: f.workspace, chatId: 'chat-z', suite: 'unit', source: 'mcp' });
  assert.ok(card.consentId, JSON.stringify(card.run.status));
  assert.equal((await post(`test-consents/${card.consentId}`, { chatId: 'chat-z', decision: 'once' }, { 'X-Test-Widget': '1' })).status, 403);
  { const r = await post(`test-consents/${card.consentId}`, { chatId: 'chat-other', decision: 'once' }); assert.equal(r.status, 403, await r.text()); }
  assert.equal((await post(`test-consents/${card.consentId}`, { chatId: 'chat-z', decision: 'once' })).status, 200);
  await card.consentOutcome;
  const done = await f.runner.whenDone(card.run.id);
  assert.equal(done.status, 'completed');
  assert.ok(done.devices[0].steps.some((s) => s.name === 'video' && s.status === 'skipped'), 'screenrecord missing → skipped with reason');
});

test('R1A1-F1/F4: REST snapshots authoritative worktree under shared project folder, ignores client target', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  auth.setPassword('module-rest');
  const token = auth.createSession();
  const chat = { id: 'rest-worktree', workspaceId: 'ws-b', workspaceFolder: f.workspace, executionFolder: path.join(f.root, 'worktree'), moduleId: 'app' };
  fs.mkdirSync(path.join(chat.executionFolder, 'app'), { recursive: true });
  const manifest = { version: 1, defaultModuleId: 'app', modules: [{ id: 'app', name: 'App', repoFolder: f.workspace, relativePath: 'app', capabilities: ['android'], runProfiles: [] }], dismissedCandidates: [] };
  const projects = ['a', 'b'].map(id => ({ id, name: id, workspaceId: `ws-${id}`, workspaceFolders: [f.workspace], moduleManifest: manifest }));
  const moduleService = createProjectModuleService({ dataDir: f.root, store: { file: path.join(f.root, 'projects.json'), list: () => projects, get: id => projects.find(project => project.id === id) } });
  const starts = [];
  const testRunner = { start: async input => { starts.push(input); return { ok: false, error: 'consent-required', consent: { operationTarget: input.operationTarget } }; } };
  const app = express(); app.use(express.json());
  registerAndroidRoutes(app, { readSettings: () => ({}), moduleService, testRunner, getChat: async id => id === chat.id ? chat : null });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/devices/android/test-runs?chatId=${chat.id}&workspaceFolder=${encodeURIComponent(f.workspace)}`;
  const response = await fetch(url, { method: 'POST', headers: { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' }, body: JSON.stringify({ chatId: chat.id, suite: 'unit', devices: [f.serials[0]], moduleId: 'wrong', path: '/wrong' }) });
  assert.equal(response.status, 409);
  const target = (await response.json()).consent.operationTarget;
  assert.equal(target.workspaceId, 'ws-b');
  assert.equal(target.path, path.join(chat.executionFolder, 'app'));
  assert.equal(target.path, moduleService.resolveForChat({ chat }).resolvedPath);
  assert.equal(starts[0].workspace, f.workspace);
  assert.equal(moduleService.resolveForChat({ chat: { workspaceFolder: f.workspace } }).source, 'ambiguous');
});

for (const worktree of [false, true]) {
  test(`R1A1-F4: REST artifacts and history enforce workspace scope (${worktree ? 'worktree execution' : 'ordinary workspace'})`, async (t) => {
    const f = createRunnerFixture({ count: 1 });
    t.after(f.cleanup);
    const executionFolder = worktree ? path.join(f.root, 'artifact-worktree') : f.workspace;
    if (worktree) fs.cpSync(f.workspace, executionFolder, { recursive: true });
    const foreignFolder = path.join(f.root, 'foreign-workspace');
    fs.mkdirSync(foreignFolder);
    const chat = { id: `artifact-owner-${worktree}`, workspaceId: 'ws-artifacts', workspaceFolder: f.workspace, executionFolder, moduleId: 'android' };
    const foreignChat = { id: `artifact-foreign-${worktree}`, workspaceFolder: foreignFolder };
    const executionChat = { id: `artifact-execution-${worktree}`, workspaceFolder: executionFolder };
    const chats = new Map([chat, foreignChat, executionChat].map(row => [row.id, row]));
    const project = { id: 'artifact-project', name: 'Android artifacts', workspaceId: chat.workspaceId, workspaceFolders: [f.workspace], moduleManifest: { version: 1, defaultModuleId: 'android', modules: [{ id: 'android', name: 'Android', repoFolder: f.workspace, relativePath: '.', capabilities: ['android'], runProfiles: [] }], dismissedCandidates: [] } };
    const moduleService = createProjectModuleService({ dataDir: f.root, store: { file: path.join(f.root, 'projects.json'), list: () => [project], get: () => project } });
    assert.equal(auth.setPassword('artifact-scope-test').ok, true);
    const token = auth.createSession();
    const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(token), 'content-type': 'application/json' };
    const app = express(); app.use(express.json());
    registerAndroidRoutes(app, { readSettings: () => ({}), testRunner: f.runner, testConsent: f.consent, moduleService, getChat: async id => chats.get(id) || null });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const base = `http://127.0.0.1:${server.address().port}/api/devices/android/test-runs`;
    const scope = row => `?workspaceFolder=${encodeURIComponent(row.workspaceFolder)}&chatId=${encodeURIComponent(row.id)}`;
    const request = { chatId: chat.id, suite: 'flow', devices: [f.serials[0]] };
    const required = await fetch(base + scope(chat), { method: 'POST', headers, body: JSON.stringify(request) });
    assert.equal(required.status, 409);
    const consent = (await required.json()).consent;
    assert.equal(consent.operationTarget.path, executionFolder);
    const started = await fetch(base + scope(chat), { method: 'POST', headers, body: JSON.stringify({ ...request, consent: { hash: consent.hash } }) });
    assert.equal(started.status, 202);
    const { run } = await started.json();
    const finished = await f.runner.whenDone(run.id);
    assert.equal(finished.workspace, f.workspace);
    assert.equal(finished.executionWorkspace, executionFolder);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.devices[0].serial, f.serials[0]);
    assert.equal(finished.devices[0].status, 'passed');
    assert.equal(finished.devices[0].artifacts.result, 'result.json');
    const detailUrl = `${base}/${run.id}`;
    const artifactUrl = `${detailUrl}/artifacts/${finished.devices[0].key}/`;
    const artifact = await fetch(artifactUrl + 'result.json' + scope(chat), { headers });
    assert.equal(artifact.status, 200);
    assert.equal(artifact.headers.get('x-content-type-options'), 'nosniff');
    const result = await artifact.json();
    assert.equal(result.serial, f.serials[0]);
    assert.equal(result.status, 'passed');
    const traversal = await fetch(artifactUrl + '..%2F..%2Findex.json' + scope(chat), { headers });
    assert.equal(traversal.status, 404);
    assert.equal((await traversal.json()).error, 'artifact-not-found');
    const detail = await fetch(detailUrl + scope(chat), { headers });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).run.id, run.id);
    // A valid foreign chat scope reaches the history boundary instead of failing chat membership first.
    for (const other of worktree ? [foreignChat, executionChat] : [foreignChat]) {
      const deniedArtifact = await fetch(artifactUrl + 'result.json' + scope(other), { headers });
      assert.equal(deniedArtifact.status, 404);
      assert.equal((await deniedArtifact.json()).error, 'artifact-not-found');
      const deniedHistory = await fetch(detailUrl + scope(other), { headers });
      assert.equal(deniedHistory.status, 404);
      assert.equal((await deniedHistory.json()).error, 'test-run-not-found');
      const history = await fetch(base + scope(other), { headers });
      assert.equal(history.status, 200);
      assert.deepEqual((await history.json()).runs, []);
    }
  });
}
