import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadSharp } from '../lib/load-sharp.js';
import { compareAndroidRuns } from '../lib/android/compare.js';
import { createAndroidTestHistory } from '../lib/android/test-history.js';
import { createAndroidTestMcpTools } from '../lib/mcp/builtin/android-test-tools.js';
import { createRunnerFixture } from './helpers/android-test-fixture.js';

async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-compare-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const history = createAndroidTestHistory({ root, ...options });
  const sharp = await loadSharp(); assert.ok(sharp, 'PNG decoder required for this suite');
  const image = async (changed) => {
    const pixels = Buffer.alloc(4 * 4 * 4, 255);
    if (changed) pixels[0] = 0;
    return sharp(pixels, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
  };
  const runs = [];
  for (const changed of [false, true]) {
    const run = { id: crypto.randomUUID(), workspace: '/project/worktree', suite: 'screen', status: 'completed', operationTarget: { workspaceId: 'p', moduleId: 'app', path: '/project/worktree/app' }, devices: [{ key: 'phone', status: 'passed', artifacts: { screenshots: ['screenshots/home.png'] }, screenshotMetadata: { 'screenshots/home.png': { configuration: 'config: en-rUS-sw360dp-port-night-xhdpi', fontScale: '1.0', api: 26, model: 'Pixel', package: 'com.example', appLocales: 'unsupported-api' } } }] };
    const dir = history.deviceDir(run.id, 'phone');
    fs.writeFileSync(path.join(dir, 'screenshots/home.png'), await image(changed));
    history.put(run); runs.push(run);
  }
  const runner = { get: (id, ws) => history.get(id, ws), artifactPath: (...args) => history.artifact(...args), retainArtifacts: () => history.prune(), recordComparison: (id, ws, report) => { const run = history.get(id, ws); run.comparisons = [report]; history.put(run); } };
  const input = { beforeId: runs[0].id, afterId: runs[1].id, workspace: '/project/worktree', chatId: 'chat-a', requestTarget: { workspaceId: 'p', moduleId: 'app', path: '/project/worktree/app' } };
  return { history, runner, input, runs };
}

test('known pixel regression produces retained before/after/diff and a review report; mask suppresses only the clock', async t => {
  const f = await fixture(t);
  const before = fs.readFileSync(f.runner.artifactPath(f.input.beforeId, 'phone', 'screenshots/home.png', f.input.workspace));
  const result = await compareAndroidRuns(f.runner, f.input);
  assert.equal(result.status, 'changed'); assert.equal(result.requiresReview, true); assert.equal(result.baselineUpdated, false);
  assert.equal(result.rows[0].changedPixels, 1);
  const diff = f.runner.artifactPath(f.input.afterId, 'phone', result.rows[0].diff.name, f.input.workspace);
  assert.ok(diff); assert.equal((await (await loadSharp())(diff).raw().toBuffer())[0], 255);
  assert.equal(f.history.get(f.input.afterId, f.input.workspace).comparisons[0].status, 'changed');
  const masked = await compareAndroidRuns(f.runner, { ...f.input, masks: [{ x: 0, y: 0, width: 1, height: 1 }] });
  assert.equal(masked.status, 'equal'); assert.equal(masked.rows[0].changedPixels, 0); assert.equal(masked.rows[0].maskedPixels, 1);
  assert.deepEqual(fs.readFileSync(f.runner.artifactPath(f.input.beforeId, 'phone', 'screenshots/home.png', f.input.workspace)), before);
});

test('incompatible and missing metadata are skipped, never equal', async t => {
  const f = await fixture(t);
  for (const [field, value] of [['configuration', 'config: pl-land-notnight'], ['fontScale', '1.5'], ['api', 35], ['model', 'Tablet'], ['appLocales', 'pl']]) {
    const run = structuredClone(f.runs[1]); run.devices[0].screenshotMetadata['screenshots/home.png'][field] = value; f.history.put(run);
    const result = await compareAndroidRuns(f.runner, f.input);
    assert.equal(result.status, 'skipped'); assert.equal(result.rows[0].reason, 'compare-configuration-incompatible');
  }
  const compatible = structuredClone(f.runs[1]); compatible.devices[0].screenshotMetadata['screenshots/home.png'].fontScale = '1'; f.history.put(compatible);
  assert.equal((await compareAndroidRuns(f.runner, f.input)).status, 'changed', 'equivalent effective scale spellings remain compatible');
  const run = structuredClone(f.runs[1]); delete run.devices[0].screenshotMetadata; f.history.put(run);
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-metadata-missing');
});

test('no device, missing image and expired artifacts carry skipped reasons', async t => {
  const f = await fixture(t);
  const run = structuredClone(f.runs[1]); run.devices = [{ key: 'phone', status: 'rejected', reason: 'device-offline', artifacts: {} }]; f.history.put(run);
  const missing = await compareAndroidRuns(f.runner, f.input);
  assert.equal(missing.status, 'skipped'); assert.equal(missing.rows[0].reason, 'compare-screenshot-missing');
  f.history.put(f.runs[1]); fs.unlinkSync(f.runner.artifactPath(f.input.afterId, 'phone', 'screenshots/home.png', f.input.workspace));
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-artifact-unavailable');
  for (const r of f.runs) { r.devices = [{ key: 'phone', status: 'rejected', reason: 'device-offline', artifacts: {} }]; f.history.put(r); }
  const absent = await compareAndroidRuns(f.runner, f.input); assert.equal(absent.status, 'skipped'); assert.equal(absent.rows[0].reason, 'device-offline');
});

test('workspace/module boundary, traversal, symlinks, invalid PNG, masks and retention', async t => {
  const f = await fixture(t);
  await assert.rejects(compareAndroidRuns(f.runner, { ...f.input, workspace: '/foreign' }), /test-run-not-found/);
  await assert.rejects(compareAndroidRuns(f.runner, { ...f.input, masks: [{ x: -1, y: 0, width: 1, height: 1 }] }), /compare-invalid-mask/);
  await assert.rejects(compareAndroidRuns(f.runner, { ...f.input, masks: Array(33).fill({ x: 0, y: 0, width: 1, height: 1 }) }), /compare-invalid-mask/);
  assert.equal((await compareAndroidRuns(f.runner, { ...f.input, masks: [{ x: 0, y: 0, width: 4, height: 4 }] })).rows[0].reason, 'compare-no-visible-pixels');
  assert.equal((await compareAndroidRuns(f.runner, { ...f.input, masks: [{ x: 4, y: 0, width: 1, height: 1 }] })).rows[0].reason, 'compare-mask-out-of-bounds');
  const run = structuredClone(f.runs[1]); run.operationTarget.moduleId = 'foreign'; f.history.put(run);
  await assert.equal((await compareAndroidRuns(f.runner, f.input)).reason, 'compare-target-incompatible'); f.history.put(f.runs[1]);
  assert.equal(f.runner.artifactPath(f.input.afterId, 'phone', '../index.json', f.input.workspace), null);
  const file = f.runner.artifactPath(f.input.afterId, 'phone', 'screenshots/home.png', f.input.workspace);
  fs.unlinkSync(file); fs.symlinkSync(f.history.file, file);
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-artifact-unavailable');
  fs.unlinkSync(file); fs.writeFileSync(file, 'invalid png');
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-invalid-png');
  const limited = createAndroidTestHistory({ root: f.history.root, maxRuns: 1 }); limited.prune();
  assert.equal(limited.get(f.input.beforeId, f.input.workspace), null);
  assert.equal(fs.existsSync(path.join(f.history.root, f.input.beforeId)), false);
  await assert.rejects(compareAndroidRuns({ ...f.runner, get: (id, ws) => limited.get(id, ws) }, f.input), /test-run-not-found/);
});

test('real MCP compare callsite uses session workspace, never caller supplied scope', async t => {
  const f = await fixture(t);
  const tool = createAndroidTestMcpTools({ runner: f.runner, getChat: async () => ({ id: 'chat-a', workspaceFolder: f.input.workspace, workspaceId: 'p' }), moduleService: { resolveForChat: () => ({ ok: true, module: { id: 'app' }, identity: { workspaceId: 'p', moduleId: 'app' }, resolvedPath: '/project/worktree/app' }) } }).find(x => x.name === 'android_compare');
  const result = await tool.handler({ ...f.input, workspace: '/foreign' }, { session: { workspaceFolder: f.input.workspace, chatId: 'chat-a' } });
  assert.equal(result.structuredContent.status, 'changed');
  const foreign = await tool.handler(f.input, { session: { workspaceFolder: '/foreign' } });
  assert.equal(foreign.isError, true);
});

test('runner captures observed metadata on the real screenshot callsite and keeps absent device rejected', async t => {
  const f = createRunnerFixture({ count: 1, hook: (_serial, args) => {
    if (args.join(' ') === 'shell cmd activity get-config') return Buffer.from('config: en-rUS-sw360dp-land-night-xhdpi\nabi: x86_64');
    if (args.join(' ') === 'shell settings get system font_scale') return Buffer.from('1.0');
    if (args.join(' ') === 'shell getprop ro.product.model') return Buffer.from('Pixel');
    if (args.join(' ').includes('get-app-locales')) return Buffer.from('Locales for com.example.app: []');
  } }); t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'flow' });
  const metadata = run.devices[0].screenshotMetadata['screenshots/after-start.png'];
  assert.equal(metadata.configuration, 'config: en-rUS-sw360dp-land-night-xhdpi'); assert.equal(metadata.fontScale, '1');
  const absent = await f.grantAndStart({ suite: 'smoke', devices: ['missing'] });
  assert.ok(absent.run.devices.every(d => d.status !== 'passed')); assert.ok(absent.run.devices.some(d => d.reason));
});

test('explicit bounds and accessible-label assertions report verifiable failures, without claiming a complete audit', async () => {
  const { runFlow, validateFlowSteps } = await import('../lib/android/test-flow.js');
  const xml = '<hierarchy><node resource-id="app:id/button" text="" content-desc="" clickable="true" bounds="[0,0][120,60]" /></hierarchy>';
  const ctx = { shell: async () => '', execOut: async () => Buffer.from(xml), launch: async () => {}, screenshot: async () => '', setOrientation: async () => {}, sleep: async () => {} };
  const bounds = await runFlow(validateFlowSteps([{ action: 'assertBounds', id: 'button', width: 100, height: 100 }]), ctx);
  assert.equal(bounds.status, 'failed'); assert.equal(bounds.steps[0].detail.error, 'node-outside-viewport');
  const label = await runFlow(validateFlowSteps([{ action: 'assertAccessible', id: 'button' }]), ctx);
  assert.equal(label.status, 'failed'); assert.equal(label.steps[0].detail.error, 'accessible-label-missing');
  const labelled = { ...ctx, execOut: async () => Buffer.from(xml.replace('content-desc=""', 'content-desc="Save"')) };
  assert.equal((await runFlow([{ action: 'assertAccessible', id: 'button' }, { action: 'assertBounds', id: 'button', width: 120, height: 60 }], labelled)).status, 'passed');
});

test('REST compare requires owner auth/CSRF, scopes artifact downloads and rejects foreign workspace', async t => {
  const { default: express } = await import('express');
  const auth = await import('../lib/auth.js');
  const { registerAndroidRoutes } = await import('../lib/android/routes.js');
  const f = await fixture(t);
  auth.setPassword('compare-route-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const app = express(); app.use(express.json());
  registerAndroidRoutes(app, { testRunner: f.runner, emulatorService: {}, pool: {}, readSettings: () => ({}), getChat: async id => ({ id, workspaceFolder: f.input.workspace, workspaceId: id.endsWith('b') ? 'other' : 'p' }), moduleService: { resolveForChat: ({ chat }) => chat.id.startsWith('no-module') ? { source: 'none' } : ({ ok: true, module: { id: 'app' }, identity: { workspaceId: chat.workspaceId, moduleId: 'app' }, resolvedPath: '/project/worktree/app' }) } });
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const url = `${base}/compare?workspaceFolder=${encodeURIComponent(f.input.workspace)}`;
  assert.equal((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(f.input) })).status, 401);
  assert.equal((await fetch(url, { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: JSON.stringify(f.input) })).status, 403);
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...f.input, workspace: '/foreign' }) });
  assert.equal(response.status, 200); const result = await response.json(); assert.equal(result.status, 'changed');
  const forbidden = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...f.input, chatId: 'chat-b', requestTarget: f.input.requestTarget }) });
  assert.equal(forbidden.status, 403);
  const artifact = `${base}/test-runs/${f.input.afterId}/artifacts/phone/${result.rows[0].diff.name}`;
  assert.equal((await fetch(`${artifact}?workspaceFolder=${encodeURIComponent(f.input.workspace)}`, { headers })).status, 200);
  assert.equal((await fetch(`${artifact}?workspaceFolder=/foreign`, { headers })).status, 404);
  assert.equal((await fetch(`${base}/compare?workspaceFolder=/foreign`, { method: 'POST', headers, body: JSON.stringify(f.input) })).status, 403);
  for (const run of f.runs) { run.operationTarget = null; run.comparisonTarget = { workspaceId: 'p', moduleId: '', path: f.input.workspace }; f.history.put(run); }
  const noModule = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...f.input, chatId: 'no-module-a' }) });
  assert.equal(noModule.status, 200); assert.equal((await noModule.json()).status, 'changed');
  const savedReports = f.history.get(f.input.afterId, f.input.workspace).comparisons;
  const noModuleForeign = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...f.input, chatId: 'no-module-b', requestTarget: f.runs[0].comparisonTarget }) });
  assert.equal(noModuleForeign.status, 403);
  assert.deepEqual(f.history.get(f.input.afterId, f.input.workspace).comparisons, savedReports);

});

test('configuration profiles apply font scale and rotation and restore after a scenario failure', async t => {
  const { BASE_CONFIG } = await import('./helpers/android-test-fixture.js');
  const f = createRunnerFixture({ count: 1, config: { ...BASE_CONFIG, profiles: { large: { fontScale: '1.5', orientation: 'landscape' } } } });
  t.after(f.cleanup);
  for (const settings of f.settings.values()) settings['system/font_scale'] = '1.0';
  const { run } = await f.grantAndStart({ suite: 'broken', profile: 'large' });
  assert.equal(run.devices[0].status, 'failed');
  for (const settings of f.settings.values()) {
    assert.equal(settings['system/font_scale'], '1.0');
    assert.equal(settings['system/user_rotation'], '0');
    assert.equal(settings['system/accelerometer_rotation'], '1');
  }
  assert.ok(f.calls.some(c => c.args.join(' ') === 'shell settings put system font_scale 1.5'));
  assert.ok(f.calls.some(c => c.args.join(' ') === 'shell settings put system font_scale 1.0'));
  assert.ok(f.calls.some(c => c.args.join(' ') === 'shell settings put system user_rotation 1'));
});

test('a regression outside the clock mask remains visible, and PNG limits reject unsafe inputs', async t => {
  const f = await fixture(t), sharp = await loadSharp();
  const file = f.runner.artifactPath(f.input.afterId, 'phone', 'screenshots/home.png', f.input.workspace);
  const data = Buffer.alloc(4 * 4 * 4, 255); data[0] = 0; data[4 * 15] = 0;
  fs.writeFileSync(file, await sharp(data, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer());
  const result = await compareAndroidRuns(f.runner, { ...f.input, masks: [{ x: 0, y: 0, width: 1, height: 1 }] });
  assert.equal(result.status, 'changed'); assert.equal(result.rows[0].changedPixels, 1);
  fs.writeFileSync(file, await sharp({ create: { width: 3000, height: 3000, channels: 4, background: '#ffffff' } }).png().toBuffer());
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-decode-failed');
  fs.writeFileSync(file, Buffer.alloc(12 * 1024 * 1024 + 1));
  assert.equal((await compareAndroidRuns(f.runner, f.input)).rows[0].reason, 'compare-image-too-large');
});

test('retention evicts the after-run diff with its run, including authorised download references', async t => {
  const f = await fixture(t);
  const report = await compareAndroidRuns(f.runner, f.input);
  const diffName = report.rows[0].diff.name;
  const diff = f.runner.artifactPath(f.input.afterId, 'phone', diffName, f.input.workspace);
  assert.ok(fs.existsSync(diff));
  const limited = createAndroidTestHistory({ root: f.history.root, maxBytes: 1 }); limited.prune();
  assert.equal(limited.artifact(f.input.afterId, 'phone', diffName, f.input.workspace), null);
  assert.equal(fs.existsSync(diff), false);
});

test('metadata capture cannot swallow a fresh-state verification failure', async t => {
  const { BASE_CONFIG } = await import('./helpers/android-test-fixture.js');
  const f = createRunnerFixture({ count: 1, config: { ...BASE_CONFIG, suites: { capture: { type: 'smoke', monkeyEvents: 0 } } }, hook: (_serial, args) => {
    if (args.join(' ') === 'shell cmd activity get-config') throw Object.assign(new Error('state-verification-required'), { code: 'state-verification-required' });
  } }); t.after(f.cleanup);
  const { run } = await f.grantAndStart({ suite: 'capture' });
  assert.equal(run.devices[0].status, 'failed');
  assert.equal(run.devices[0].steps.find(s => s.name === 'screenshot').detail.error, 'state-verification-required');
});

test('F2/F5: default-null font scale and no-module runner identity produce a visible real PNG regression', async t => {
  const sharp = await loadSharp(); let captures = 0, failScaleRead = false;
  const f = createRunnerFixture({ count: 1, hook: async (_serial, args) => {
    const command = args.join(' ');
    if (command === 'shell settings get system font_scale' && failScaleRead) throw Object.assign(new Error('adb-read-failed'), { code: 'adb-read-failed' });
    if (command === 'shell cmd activity get-config') return Buffer.from('config: en-rUS-sw360dp-land-xhdpi');
    if (command === 'shell getprop ro.product.model') return Buffer.from('Pixel');
    if (command === 'exec-out screencap -p') {
      const data = Buffer.alloc(64, 255); if (captures++) data[0] = 0;
      return sharp(data, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
    }
  } }); t.after(f.cleanup);
  const requestTarget = { workspaceId: 'project-a', moduleId: '', path: f.workspace };
  const first = await f.grantAndStart({ suite: 'flow', comparisonTarget: requestTarget });
  const second = await f.grantAndStart({ suite: 'flow', comparisonTarget: requestTarget });
  assert.equal(first.run.devices[0].screenshotMetadata['screenshots/after-start.png'].fontScale, '1');
  assert.equal(first.run.operationTarget, null);
  const report = await compareAndroidRuns(f.runner, { beforeId: first.run.id, afterId: second.run.id, workspace: f.workspace, requestTarget });
  assert.equal(report.status, 'changed'); assert.equal(report.rows[0].changedPixels, 1);
  failScaleRead = true;
  const unknown = await f.grantAndStart({ suite: 'flow', comparisonTarget: requestTarget });
  const skipped = await compareAndroidRuns(f.runner, { beforeId: second.run.id, afterId: unknown.run.id, workspace: f.workspace, requestTarget });
  assert.equal(skipped.status, 'skipped'); assert.equal(skipped.rows[0].reason, 'compare-metadata-missing');
});

test('F5/F9: MCP no-module scope is derived from chat; same-folder foreign project and request hints cannot write reports', async t => {
  const f = await fixture(t);
  for (const run of f.runs) { run.operationTarget = null; run.comparisonTarget = { workspaceId: 'p', moduleId: '', path: f.input.workspace }; f.history.put(run); }
  const tools = createAndroidTestMcpTools({ runner: f.runner, getChat: async id => ({ id, workspaceFolder: f.input.workspace, workspaceId: id === 'chat-b' ? 'b' : 'p' }), moduleService: { resolveForChat: () => ({ source: 'none' }) } });
  const compare = tools.find(tool => tool.name === 'android_compare');
  const permitted = await compare.handler(f.input, { session: { chatId: 'chat-a', workspaceFolder: f.input.workspace } });
  assert.equal(permitted.structuredContent.status, 'changed');
  const report = f.history.get(f.input.afterId, f.input.workspace).comparisons;
  const forbidden = await compare.handler({ ...f.input, requestTarget: f.runs[0].comparisonTarget }, { session: { chatId: 'chat-b', workspaceFolder: f.input.workspace } });
  assert.equal(forbidden.structuredContent.error, 'compare-project-forbidden');
  assert.deepEqual(f.history.get(f.input.afterId, f.input.workspace).comparisons, report);
  const legacy = f.runs[0]; legacy.comparisonTarget = null; f.history.put(legacy);
  const missing = await compare.handler(f.input, { session: { chatId: 'chat-a', workspaceFolder: f.input.workspace } });
  assert.equal(missing.structuredContent.status, 'skipped'); assert.equal(missing.structuredContent.reason, 'compare-target-metadata-missing');
});

test('F7: pixel work yields during processing and concurrent comparisons are rejected', async t => {
  const { comparePixels } = await import('../lib/android/compare.js');
  const width = 1024, height = 1024, before = Buffer.alloc(width * height * 4), after = Buffer.from(before); after[after.length - 1] = 1;
  let done = false, interleaves = 0;
  const tick = () => { if (!done) { interleaves++; setImmediate(tick); } };
  setImmediate(tick);
  const result = await comparePixels(before, after, width, height, [{ x: 0, y: 0, width: 1, height: 1 }]); done = true;
  assert.equal(result.changedPixels, 1); assert.ok(interleaves >= 32, 'I/O callbacks run between bounded pixel chunks');
  const f = await fixture(t);
  const first = compareAndroidRuns(f.runner, f.input);
  await assert.rejects(compareAndroidRuns(f.runner, f.input), /compare-busy/); await first;
});

test('N1: multi-folder no-module MCP runtime starts android_test_run, compares, keeps foreign 403 and legacy skipped without writes', async t => {
  const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
  const { buildMcpRuntimeContext } = await import('../lib/mcp/mcp-session.js');
  const prevSettings = loadSettings();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-n1-multi-'));
  const homeDir = path.join(root, 'home');
  const secondaryDir = path.join(root, 'secondary');
  const historyRoot = path.join(root, 'history');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(secondaryDir, { recursive: true });
  t.after(() => {
    saveSettings(prevSettings);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const wsId = 'cretli:ws:n1-multi';
  saveSettings({
    ...prevSettings,
    workspaces: [{ id: wsId, kind: 'folders' }],
    workspaceSidebarConfig: {
      ...(prevSettings.workspaceSidebarConfig || {}),
      [wsId]: {
        folder: homeDir,
        folders: { [homeDir]: { enabled: true }, [secondaryDir]: { enabled: true } },
      },
    },
  });
  const chat = { id: 'chat-n1-multi', workspaceId: wsId, workspaceFolder: secondaryDir, workspaceFile: '' };
  const foreignChat = { id: 'chat-n1-foreign', workspaceId: 'cretli:ws:n1-other', workspaceFolder: homeDir, workspaceFile: '' };
  const session = buildMcpRuntimeContext({ chat, room: { chatId: chat.id, cwd: secondaryDir } });
  const foreignSession = buildMcpRuntimeContext({ chat: foreignChat, room: { chatId: foreignChat.id, cwd: homeDir } });
  assert.equal(session.workspaceFolder, homeDir);
  assert.notEqual(session.workspaceFolder, chat.workspaceFolder);

  const sharp = await loadSharp();
  const history = createAndroidTestHistory({ root: historyRoot });
  const makePng = async (changed) => {
    const pixels = Buffer.alloc(4 * 4 * 4, 255);
    if (changed) pixels[0] = 0;
    return sharp(pixels, { raw: { width: 4, height: 4, channels: 4 } }).png().toBuffer();
  };
  const startedCalls = [];
  const runnerStub = {
    start: async (input) => {
      startedCalls.push(input);
      const run = {
        id: crypto.randomUUID(), workspace: input.workspace, suite: input.suite, status: 'completed',
        operationTarget: null, comparisonTarget: input.comparisonTarget ? structuredClone(input.comparisonTarget) : null,
        devices: [{ key: 'phone', status: 'passed', artifacts: { screenshots: ['screenshots/home.png'] }, screenshotMetadata: { 'screenshots/home.png': { configuration: 'config: en-rUS-sw360dp-port-night-xhdpi', fontScale: '1.0', api: 26, model: 'Pixel', package: 'com.example', appLocales: 'unsupported-api' } } }],
      };
      const dir = history.deviceDir(run.id, 'phone');
      fs.writeFileSync(path.join(dir, 'screenshots/home.png'), await makePng(startedCalls.length > 1));
      history.put(run);
      return { ok: true, consentPending: false, run };
    },
    get: (id, ws) => history.get(id, ws),
    artifactPath: (...args) => history.artifact(...args),
    retainArtifacts: () => history.prune(),
    recordComparison: (id, ws, report) => { const run = history.get(id, ws); run.comparisons = [...(run.comparisons || []), report]; history.put(run); },
  };
  const tools = createAndroidTestMcpTools({
    runner: runnerStub,
    getChat: async (id) => (id === chat.id ? chat : id === foreignChat.id ? foreignChat : null),
    moduleService: { resolveForChat: () => ({ source: 'none' }) },
  });
  const runTool = tools.find((tool) => tool.name === 'android_test_run');
  const compareTool = tools.find((tool) => tool.name === 'android_compare');

  const first = await runTool.handler({ suite: 'smoke', devices: ['pool'] }, { session });
  const second = await runTool.handler({ suite: 'smoke', devices: ['pool'] }, { session });
  assert.equal(first.isError, false);
  assert.equal(second.isError, false);
  assert.equal(startedCalls[0].workspace, homeDir);
  assert.deepEqual(startedCalls[0].comparisonTarget, { workspaceId: wsId, moduleId: '', path: homeDir });

  const compared = await compareTool.handler({ beforeId: first.structuredContent.runId, afterId: second.structuredContent.runId }, { session });
  assert.equal(compared.isError, false);
  assert.equal(compared.structuredContent.status, 'changed');
  const savedAfter = history.get(second.structuredContent.runId, homeDir).comparisons;
  assert.equal(savedAfter.length, 1);

  // Two foreign workspaceIds sharing the same home folder must still be denied without mutating reports.
  const denied = await compareTool.handler({ beforeId: first.structuredContent.runId, afterId: second.structuredContent.runId }, { session: foreignSession });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.error, 'compare-project-forbidden');
  assert.deepEqual(history.get(second.structuredContent.runId, homeDir).comparisons, savedAfter);

  // Legacy run without comparison identity stays explicit skipped without writing comparisons.
  const legacyRun = history.get(first.structuredContent.runId, homeDir);
  legacyRun.comparisonTarget = null;
  history.put(legacyRun);
  const legacyCompare = await compareTool.handler({ beforeId: first.structuredContent.runId, afterId: second.structuredContent.runId }, { session });
  assert.equal(legacyCompare.isError, false);
  assert.equal(legacyCompare.structuredContent.status, 'skipped');
  assert.equal(legacyCompare.structuredContent.reason, 'compare-target-metadata-missing');
  assert.deepEqual(history.get(second.structuredContent.runId, homeDir).comparisons, savedAfter);

  // Unverifiable comparison scope must not block android_test_run start in no-module mode.
  const unverifiedStart = await runTool.handler({ suite: 'smoke', devices: ['pool'] }, { session: { chatId: chat.id, workspaceFolder: homeDir } });
  assert.equal(unverifiedStart.isError, false);
  assert.equal(startedCalls[2].comparisonTarget, undefined);
});

test('N1: empty chat.workspaceFolder with room.cwd fallback starts and compares, while denying foreign workspaceId', async t => {
  const { buildMcpRuntimeContext } = await import('../lib/mcp/mcp-session.js');
  const f = await fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-n1-cwd-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const chat = { id: 'chat-room-cwd', workspaceId: '', workspaceFolder: '', workspaceFile: '' };
  const session = buildMcpRuntimeContext({ chat, room: { chatId: chat.id, cwd: root } });
  assert.equal(session.workspaceFolder, root);

  for (const run of f.runs) {
    run.workspace = root;
    run.operationTarget = null;
    run.comparisonTarget = { workspaceId: `folder:${root}`, moduleId: '', path: root };
    f.history.put(run);
  }
  const startedCalls = [];
  const runner = {
    ...f.runner,
    start: async (input) => {
      startedCalls.push(input);
      return { ok: true, consentPending: false, run: { id: crypto.randomUUID(), status: 'building', operationTarget: null, comparisonTarget: input.comparisonTarget } };
    },
  };
  const tools = createAndroidTestMcpTools({
    runner,
    getChat: async (id) => (id === chat.id ? chat : null),
    moduleService: { resolveForChat: () => ({ source: 'none' }) },
  });
  const started = await tools.find((tool) => tool.name === 'android_test_run').handler({ suite: 'screen', devices: ['pool'] }, { session });
  assert.equal(started.isError, false);
  assert.equal(startedCalls[0].workspace, root);
  assert.deepEqual(startedCalls[0].comparisonTarget, { workspaceId: `folder:${root}`, moduleId: '', path: root });

  const compared = await tools.find((tool) => tool.name === 'android_compare').handler({ beforeId: f.runs[0].id, afterId: f.runs[1].id }, { session });
  assert.equal(compared.isError, false);
  assert.equal(compared.structuredContent.status, 'changed');

  // A run owned by a registered workspaceId on the same folder remains protected (403).
  const owned = structuredClone(f.runs[1]);
  owned.comparisonTarget = { workspaceId: 'registered-project', moduleId: '', path: root };
  f.history.put(owned);
  const saved = f.history.get(owned.id, root).comparisons;
  const blocked = await tools.find((tool) => tool.name === 'android_compare').handler({ beforeId: f.runs[0].id, afterId: owned.id }, { session });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error, 'compare-project-forbidden');
  assert.deepEqual(f.history.get(owned.id, root).comparisons, saved);
});

test('N1: REST compare accepts samePath symlink/trailing-slash and workspaceFile membership while rejecting foreign workspaceId', async t => {
  const { default: express } = await import('express');
  const auth = await import('../lib/auth.js');
  const { registerAndroidRoutes } = await import('../lib/android/routes.js');
  const f = await fixture(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-n1-rest-'));
  const homeDir = path.join(root, 'home');
  const secondaryDir = path.join(root, 'secondary');
  const aliasDir = path.join(root, 'home-alias');
  const wsFile = path.join(root, 'app.code-workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(secondaryDir, { recursive: true });
  fs.symlinkSync(homeDir, aliasDir, 'dir');
  fs.writeFileSync(wsFile, JSON.stringify({ folders: [{ path: homeDir }, { path: secondaryDir }] }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const run of f.runs) {
    run.workspace = homeDir;
    run.operationTarget = null;
    run.comparisonTarget = { workspaceId: wsFile, moduleId: '', path: homeDir };
    f.history.put(run);
  }
  const settings = {
    workspaces: [{ id: wsFile, kind: 'file', workspaceFile: wsFile }],
    workspaceSidebarConfig: { [wsFile]: { folder: homeDir, folders: { [homeDir]: { enabled: true }, [secondaryDir]: { enabled: true } } } },
  };
  const chats = {
    'chat-alias': { id: 'chat-alias', workspaceId: wsFile, workspaceFolder: `${aliasDir}${path.sep}`, workspaceFile: '' },
    'chat-wsfile': { id: 'chat-wsfile', workspaceId: wsFile, workspaceFolder: secondaryDir, workspaceFile: wsFile },
    'chat-foreign': { id: 'chat-foreign', workspaceId: 'cretli:ws:foreign', workspaceFolder: homeDir, workspaceFile: '' },
  };
  auth.setPassword('compare-n1-rest');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  const app = express(); app.use(express.json());
  registerAndroidRoutes(app, {
    testRunner: f.runner, emulatorService: {}, pool: {},
    readSettings: () => settings,
    getChat: async (id) => chats[id] || null,
    moduleService: { resolveForChat: () => ({ source: 'none' }) },
  });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const payload = { beforeId: f.runs[0].id, afterId: f.runs[1].id };

  // samePath: symlink + trailing separator on chat.workspaceFolder
  const byAlias = await fetch(`${base}/compare?workspaceFolder=${encodeURIComponent(homeDir)}`, {
    method: 'POST', headers, body: JSON.stringify({ ...payload, chatId: 'chat-alias' }),
  });
  assert.equal(byAlias.status, 200);
  assert.equal((await byAlias.json()).status, 'changed');

  // workspaceFile: chat in secondaryDir belonging to the same .code-workspace
  const byWsFile = await fetch(`${base}/compare?workspaceFile=${encodeURIComponent(wsFile)}&workspaceFolder=${encodeURIComponent(homeDir)}`, {
    method: 'POST', headers, body: JSON.stringify({ ...payload, chatId: 'chat-wsfile' }),
  });
  assert.equal(byWsFile.status, 200);
  assert.equal((await byWsFile.json()).status, 'changed');

  const savedReports = f.history.get(f.runs[1].id, homeDir).comparisons;
  // Foreign workspaceId on the same folder still receives 403 and cannot append reports.
  const byForeign = await fetch(`${base}/compare?workspaceFolder=${encodeURIComponent(homeDir)}`, {
    method: 'POST', headers, body: JSON.stringify({ ...payload, chatId: 'chat-foreign' }),
  });
  assert.equal(byForeign.status, 403);
  assert.deepEqual(f.history.get(f.runs[1].id, homeDir).comparisons, savedReports);
});
