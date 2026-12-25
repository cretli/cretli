import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRunnerFixture } from './helpers/android-test-fixture.js';
import { buildMcpRuntimeContext } from '../lib/mcp/mcp-session.js';
import { createModuleToolCatalog } from '../app_front/features/projects/moduleToolCatalog.js';

// Exercise the real runner: execution and history authorization have different roots.
test('R1A1-F1/F2/F4: runner snapshots worktree config and consent without broadening history scope', async (t) => {
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const modulePath = path.join(f.root, 'worktree', 'app');
  fs.cpSync(f.workspace, modulePath, { recursive: true });
  const target = { ok: true, workspaceId: 'ws', moduleId: 'app', path: modulePath, deviceId: f.serials[0], deviceIds: [f.serials[0]] };
  const pending = f.runner.start({ workspace: f.workspace, chatId: 'worktree-chat', source: 'mcp', suite: 'unit', devices: [f.serials[0]], operationTarget: target });
  target.path = '/changed-view';
  target.deviceIds.push('wrong-device');
  const started = await pending;
  assert.equal(started.consentPending, true);
  const [card] = f.consent.list('worktree-chat');
  assert.equal(card.workspace, fs.realpathSync(modulePath));
  assert.equal(card.operationTarget.path, modulePath);
  assert.deepEqual(card.operationTarget.deviceIds, [f.serials[0]]);
  f.consent.resolve(card.id, 'once', { chatId: 'worktree-chat' });
  await started.consentOutcome;
  const run = await f.runner.whenDone(started.run.id);
  assert.equal(run.status, 'completed');
  assert.equal(run.executionWorkspace, modulePath);
  assert.equal(f.runner.get(run.id, f.workspace).id, run.id);
  assert.equal(f.runner.get(run.id, modulePath), null);
});

test('R1A1-F3: omitted devices fail before consent/build on ambiguous fleet; explicit pool remains explicit', async (t) => {
  const f = createRunnerFixture({ count: 2 });
  t.after(f.cleanup);
  await assert.rejects(() => f.runner.start({ workspace: f.workspace, chatId: 'pick', source: 'mcp', suite: 'unit' }), { code: 'device-selection-required' });
  assert.equal(f.consent.list('pick').length, 0);
  assert.equal(f.builds.length, 0);
  const started = await f.runner.start({ workspace: f.workspace, chatId: 'pick', source: 'mcp', suite: 'unit', devices: 'pool' });
  assert.deepEqual(f.consent.list('pick')[0].devices, ['pool']);
  f.runner.stop(started.run.id, f.workspace);
});

test('R1A1-F4: runtime contexts preserve authoritative module/worktree across harnesses and chats', () => {
  for (const harness of ['codex', 'claude', 'opencode', 'openrouter', 'deepseek']) {
    const a = buildMcpRuntimeContext({ chat: { id: 'a', workspaceId: 'ws-a', moduleId: 'app', workspaceFolder: '/repo', executionFolder: '/work-a' }, harness });
    const b = buildMcpRuntimeContext({ chat: { id: 'b', workspaceId: 'ws-b', moduleId: 'web', workspaceFolder: '/repo', executionFolder: '/work-b' }, harness });
    assert.equal(a.moduleId, 'app');
    assert.equal(a.executionFolder, '/work-a');
    assert.equal(b.moduleId, 'web');
    assert.equal(b.executionFolder, '/work-b');
    assert.equal(b.workspaceId, 'ws-b');
  }
});

test('R1A1-F7: metadata requests deduplicate while availability follows each chat and refresh', async () => {
  const calls = [];
  let available = true;
  const fetchApi = async (url) => {
    calls.push(url);
    const body = url === '/api/mcp/servers' ? { servers: [{ id: 'builtin', kind: 'builtin-cretli' }, { id: 'other', kind: 'external' }] }
      : url.includes('/chat-availability') ? { serverIds: available && url.endsWith('chatId=a') ? ['builtin'] : [] }
      : { tools: [{ name: 'android_test_run' }] };
    return { ok: true, json: async () => body };
  };
  const catalog = createModuleToolCatalog(fetchApi);
  const [a, b] = await Promise.all([catalog('a'), catalog('b')]);
  assert.equal(a.length, 1);
  assert.equal(b.length, 0);
  assert.equal(calls.filter((url) => url === '/api/mcp/servers').length, 1);
  assert.equal(calls.filter((url) => url.endsWith('/tools')).length, 1);
  assert.equal(calls.filter((url) => url.includes('availability')).length, 2, 'one availability request per chat, not per server');
  available = false;
  assert.deepEqual(await catalog('a'), []);
  assert.equal(calls.filter((url) => url.endsWith('chatId=a')).length, 2);
});

test('R1A1-F3: deploy and preview reject omitted ambiguous devices before build or dispatch', async (t) => {
  const { createAndroidTestMcpTools } = await import('../lib/mcp/builtin/android-test-tools.js');
  const f = createRunnerFixture({ count: 2 });
  t.after(f.cleanup);
  await assert.rejects(() => f.runner.deploy({ workspace: f.workspace, chatId: 'deploy', source: 'mcp' }), { code: 'device-selection-required' });
  let dispatched = 0;
  const tool = createAndroidTestMcpTools({ runner: f.runner, fleet: f.fleet, getChat: async () => ({ id: 'preview', workspaceFolder: f.workspace }), preview: { preview: async () => { dispatched++; return { ok: true }; } } }).find(tool => tool.name === 'android_preview');
  const result = await tool.handler({}, { session: { chatId: 'preview', workspaceFolder: f.workspace } });
  assert.equal(result.structuredContent.error, 'device-selection-required');
  assert.equal(dispatched, 0);
  assert.equal(f.builds.length, 0);
});

test('R1A1-F3: actual install dispatch uses the chat worktree APK and explicit serial across await', async (t) => {
  const { createAndroidMcpTools } = await import('../lib/mcp/builtin/android-tools.js');
  const { createProjectModuleService } = await import('../lib/projects/module-service.js');
  const f = createRunnerFixture({ count: 1 });
  t.after(f.cleanup);
  const work = path.join(f.root, 'install-worktree');
  fs.cpSync(f.workspace, work, { recursive: true });
  const chat = { id: 'install', workspaceId: 'ws', workspaceFolder: f.workspace, executionFolder: work, moduleId: 'app' };
  const project = { id: 'p', workspaceId: 'ws', workspaceFolders: [f.workspace], moduleManifest: { version: 1, modules: [{ id: 'app', name: 'App', repoFolder: f.workspace, relativePath: '.', capabilities: ['android'] }], defaultModuleId: 'app', dismissedCandidates: [] } };
  const moduleService = createProjectModuleService({ dataDir: f.root, store: { file: path.join(f.root, 'projects.json'), list: () => [project], get: () => project } });
  f.leases.acquire(f.serials[0], 'mcp:install', { ttlMs: 60_000 });
  const calls = [];
  const tools = createAndroidMcpTools({ moduleService, getChat: async () => chat, service: { list: async () => f.serials.map(serial => ({ serial })) }, emulator: { getManagedRecord: () => null }, leases: f.leases, policy: { check: async () => { chat.executionFolder = '/changed-view'; } }, runner: async (_file, args) => { calls.push(args); return Buffer.from('Success'); }, getAdbPath: () => 'adb' });
  const install = tools.find(tool => tool.name === 'android_install');
  const result = await install.handler({ serial: f.serials[0], apk: 'app/app-debug.apk' }, { session: { chatId: chat.id, workspaceFolder: f.workspace } });
  assert.equal(result.structuredContent.installed, true);
  assert.equal(calls[0][1], f.serials[0]);
  assert.ok(calls[0].includes(path.join(work, 'app/app-debug.apk')));
});
