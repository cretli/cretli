/**
 * `consent` chat widget on the server: server-only type, reference-only props, the bridge between
 * the consent registries and the widget store (create + settle with `resolution`), and the
 * enrichment of `GET /api/chat-widgets/:id` that refuses another chat's prompt.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateChatWidget, isServerOnlyChatWidgetType } from '../lib/chat-widgets/registry.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { registerChatWidgetRoutes } from '../lib/chat-widgets/routes.js';
import { createConsentWidgetBridge } from '../lib/chat-widgets/types/consent.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createExposeConsentRegistry } from '../lib/port-exposure/expose-consent.js';
import { createNavigationConsentRegistry } from '../lib/browser/navigation-consent.js';
import { createRunConsentRegistry } from '../lib/devices/run-consent.js';
import { createAndroidTestConsent } from '../lib/android/test-consent.js';
import { createAndroidDeviceAccessConsent } from '../lib/android/device-access-consent.js';
import { consentWidgetPresentation, CONSENT_WIDGET_DECISIONS } from '../lib/chat-widgets/types/consent.js';
import { createAndroidDeviceRemoveConsent } from '../lib/android/device-remove-consent.js';

const dirs = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-consent-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop(), { recursive: true, force: true });
});

/** Manual timers so a test can fire the consent timeout on demand. */
function fakeTimers() {
  const timers = [];
  return {
    setTimeoutFn: (fn, ms) => { const timer = { fn, ms, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearTimeoutFn: (timer) => { if (timer) timer.cleared = true; },
    fire(ms) { for (const timer of timers.filter((row) => row.ms === ms && !row.cleared)) { timer.cleared = true; timer.fn(); } },
  };
}

function makeBridge(store) {
  const appended = [];
  const bridge = createConsentWidgetBridge({
    getStore: () => store,
    appendHistory: async (chatId, widgetId) => { appended.push({ chatId, widgetId }); return { ok: true }; },
    warn: () => {},
  });
  return { bridge, appended };
}

/** Minimal express stand-in: records GET handlers and calls them with a fake req/res. */
function fakeApp() {
  const routes = new Map();
  return {
    get: (route, handler) => routes.set(route, handler),
    async call(route, req) {
      let status = 200;
      let body;
      const res = { status(code) { status = code; return res; }, json(payload) { body = payload; return res; } };
      await routes.get(route)(req, res);
      return { status, body };
    },
  };
}

describe('consent widget type', () => {
  it('is server-only and accepts only { kind, consent_id } props', () => {
    assert.equal(isServerOnlyChatWidgetType('consent'), true);
    assert.equal(isServerOnlyChatWidgetType('todo'), false);
    assert.equal(validateChatWidget('consent', { kind: 'port_expose', consent_id: 'pe-1' }).ok, true);
    for (const extra of [{ port: 5173 }, { origin: 'https://example.com' }, { reason: 'test' }]) {
      assert.equal(validateChatWidget('consent', { kind: 'port_expose', consent_id: 'pe-1', ...extra }).code, 'invalid_widget_props');
    }
    assert.equal(validateChatWidget('consent', { kind: 'shell', consent_id: 'x' }).code, 'invalid_widget_props');
    assert.equal(validateChatWidget('consent', { kind: 'browser_nav' }).code, 'invalid_widget_props');
  });

  it('widget_show refuses the consent type with VALIDATION_ERROR and stores nothing', async () => {
    const dataDir = tempDir();
    const store = createChatWidgetStore({ dataDir });
    setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });
    await assert.rejects(
      WIDGET_MCP_TOOLS[0].handler({ type: 'consent', props: { kind: 'port_expose', consent_id: 'pe-1' } }, { session: { chatId: 'chat-1', workspaceFolder: dataDir } }),
      (error) => /** @type {any} */ (error).code === 'VALIDATION_ERROR' && /server only/.test(String(/** @type {any} */ (error).message)),
    );
    assert.equal(store.list('chat-1').length, 0);
  });

  it('the store only creates a consent instance for createdBy server', () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    for (const createdBy of ['tool', 'marker']) {
      assert.throws(() => store.create({ chatId: 'chat-1', type: 'consent', props: { kind: 'port_expose', consent_id: 'pe-1' }, createdBy }), /Only the server/);
    }
    const item = store.create({ chatId: 'chat-1', type: 'consent', props: { kind: 'port_expose', consent_id: 'pe-1' }, createdBy: 'server' });
    assert.equal(item.createdBy, 'server');
    assert.equal(item.state, 'live');
  });
});

describe('store resolution', () => {
  it('records the resolution once on live -> done and keeps it', () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const changes = [];
    store.setOnChanged((change) => changes.push(change));
    const item = store.create({ chatId: 'chat-1', type: 'todo', props: { todo_ids: ['t1'] } });
    assert.throws(() => store.updateState(item.id, 'live', { decision: 'once' }), /live widget/);
    assert.throws(() => store.resolve(item.id, 'done', { decision: 'NOT VALID' }), /Invalid widget resolution/);
    const done = store.resolve(item.id, 'done', { decision: 'once', summary: 'port 5173', decidedAt: '2026-11-28T10:00:00.000Z' });
    assert.deepEqual(done.resolution, { decision: 'once', summary: 'port 5173', decidedAt: '2026-11-28T10:00:00.000Z' });
    const again = store.updateState(item.id, 'expired', { decision: 'timeout' });
    assert.equal(again.state, 'done', 'a settled instance keeps its first outcome');
    assert.equal(store.get(item.id, 'chat-1').resolution.decision, 'once');
    assert.equal(changes.length, 2, 'create + one settle frame');
  });
});

describe('consent registries -> consent widget', () => {
  it('port_expose: create stores a server instance + history record; once settles it done', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge, appended } = makeBridge(store);
    const timers = fakeTimers();
    const registry = createExposeConsentRegistry({ ...timers, waitMs: 1, timeoutMs: 1000 });
    bridge.attach('port_expose', registry);
    const outcome = registry.request({ chatId: 'chat-1', port: 5173, reason: 'Phone test', ttlMs: 60_000 });
    const [item] = store.list('chat-1');
    assert.deepEqual({ type: item.type, createdBy: item.createdBy, state: item.state }, { type: 'consent', createdBy: 'server', state: 'live' });
    assert.deepEqual(Object.keys(item.props).sort(), ['consent_id', 'kind']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(appended, [{ chatId: 'chat-1', widgetId: item.id }]);
    assert.equal(registry.resolve(item.props.consent_id, 'once', { chatId: 'chat-1' }).ok, true);
    assert.equal(await outcome, 'once');
    const settled = store.get(item.id, 'chat-1');
    assert.equal(settled.state, 'done');
    assert.equal(settled.resolution.decision, 'once');
    assert.equal(settled.resolution.summary, 'port 5173');
  });

  it('port_expose: operator prompts never create a chat widget', () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const registry = createExposeConsentRegistry({ ...fakeTimers(), waitMs: 1 });
    bridge.attach('port_expose', registry);
    void registry.request({ chatId: 'operator:client-1', port: 3000 });
    assert.equal(store.list('operator:client-1').length, 0);
  });

  it('browser_nav: a timeout settles the instance as expired', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge, appended } = makeBridge(store);
    const timers = fakeTimers();
    const registry = createNavigationConsentRegistry({ ...timers, waitMs: 5, timeoutMs: 999 });
    bridge.attach('browser_nav', registry);
    void registry.request({ chatId: 'chat-2', workspaceKey: 'ws', origin: 'https://example.com' });
    const [item] = store.list('chat-2');
    assert.equal(item.props.kind, 'browser_nav');
    timers.fire(999);
    const settled = store.get(item.id, 'chat-2');
    assert.equal(settled.state, 'expired');
    assert.equal(settled.resolution.decision, 'timeout');
    assert.equal(settled.resolution.summary, 'https://example.com');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(appended.length, 1);
  });

  it('device_run: deny settles done; chat-less runs are skipped', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const registry = createRunConsentRegistry(fakeTimers());
    bridge.attach('device_run', registry);
    registry.request({ deviceId: 'd1', deviceName: 'Pixel', hash: 'h', scriptPath: 'bench.js', chatId: '' });
    const card = registry.request({ deviceId: 'd1', deviceName: 'Pixel', hash: 'h2', scriptPath: 'bench.js', chatId: 'chat-3' });
    const [item] = store.list('chat-3');
    assert.equal(store.list('chat-3').length, 1);
    assert.equal(registry.resolve(card.id, 'deny', { chatId: 'chat-3' }).ok, true);
    assert.equal(await card.outcome, 'deny');
    const settled = store.get(item.id, 'chat-3');
    assert.deepEqual([settled.state, settled.resolution.decision, settled.resolution.summary], ['done', 'deny', 'bench.js — Pixel']);
  });

  it('android_test_run: card per chat prompt, once grants [workspace, hash], presentation lists build commands', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const registry = createAndroidTestConsent(fakeTimers());
    bridge.attach('android_test_run', registry);
    const operationTarget = { workspaceId: 'ws', moduleId: 'android', path: '/w/app', deviceId: 'pool', deviceIds: ['pool'] };
    const input = { workspace: '/w', configPath: '.cretli/android-test.json', hash: 'abc', commands: ['./gradlew :app:assembleDebug'], suite: 'smoke', devices: ['pool'], runId: 'r1', operationTarget };
    const card = registry.request({ ...input, chatId: 'chat-5' });
    const [item] = store.list('chat-5');
    assert.deepEqual(item.props, { kind: 'android_test_run', consent_id: card.id });
    const view = consentWidgetPresentation('android_test_run', registry.get(card.id));
    assert.deepEqual([view.workspace, view.configPath, view.hash, view.commands, view.devices, view.suite], ['/w', '.cretli/android-test.json', 'abc', ['./gradlew :app:assembleDebug'], ['pool'], 'smoke']);
    assert.deepEqual(view.operationTarget, operationTarget);
    assert.equal(registry.has(input), false);
    assert.equal(registry.resolve(card.id, 'once', { chatId: 'chat-5' }).ok, true);
    assert.equal(await card.outcome, 'once');
    assert.equal(registry.has(input), true);
    assert.equal(registry.has({ ...input, hash: 'changed' }), false, 'new config bytes need a new consent');
    const settled = store.get(item.id, 'chat-5');
    assert.deepEqual([settled.state, settled.resolution.decision, settled.resolution.summary], ['done', 'once', 'smoke — abc']);
  });

  it('android_device_access: card per chat prompt, once/session open release and settle with device + foreground summary', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const opened = [];
    const fleet = { openRelease: (id, minutes, opts) => { opened.push({ id, minutes, opts }); return { id }; } };
    const registry = createAndroidDeviceAccessConsent({ ...fakeTimers(), fleet, waitMs: 100 });
    bridge.attach('android_device_access', registry);
    const pending = registry.request({ chatId: 'chat-6', deviceId: 'dev-1', deviceName: 'Pixel', serial: '192.168.1.20:5555', workspace: '/w', reason: 'device-in-human-use', foreground: 'com.android.chrome', toolName: 'android_logcat' });
    const [item] = store.list('chat-6');
    assert.deepEqual(item.props, { kind: 'android_device_access', consent_id: registry.list('chat-6')[0].id });
    const view = consentWidgetPresentation('android_device_access', registry.get(item.props.consent_id));
    assert.deepEqual([view.deviceId, view.deviceLabel, view.serial, view.foreground, view.toolName], ['dev-1', 'Pixel', '192.168.1.20:5555', 'com.android.chrome', 'android_logcat']);
    assert.equal(registry.resolve(item.props.consent_id, 'once', { chatId: 'chat-6' }).ok, true);
    assert.equal(await pending, 'once');
    assert.deepEqual(opened, [{ id: 'dev-1', minutes: 15, opts: { workspace: '/w' } }]);
    const settled = store.get(item.id, 'chat-6');
    assert.deepEqual([settled.state, settled.resolution.decision, settled.resolution.summary], ['done', 'once', 'Pixel — com.android.chrome — 15 min']);
  });

  it('android_device_remove: approve/deny only, card settles with the device summary, approve deletes the entry', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const removed = [];
    const fleet = { remove: (id, opts) => { removed.push({ id, opts }); return { id }; } };
    const registry = createAndroidDeviceRemoveConsent({ ...fakeTimers(), fleet, waitMs: 100 });
    bridge.attach('android_device_remove', registry);
    const pending = registry.request({ chatId: 'chat-7', deviceId: 'dev-9', deviceName: 'Old phone', address: '192.168.1.21:5555', serial: '192.168.1.21:5555', workspace: '/w', toolName: 'android_fleet_del' });
    const [item] = store.list('chat-7');
    assert.deepEqual(item.props, { kind: 'android_device_remove', consent_id: registry.list('chat-7')[0].id });
    const view = consentWidgetPresentation('android_device_remove', registry.get(item.props.consent_id));
    assert.deepEqual([view.deviceId, view.deviceLabel, view.address, view.toolName], ['dev-9', 'Old phone', '192.168.1.21:5555', 'android_fleet_del']);
    assert.deepEqual(CONSENT_WIDGET_DECISIONS.android_device_remove, ['approve', 'deny']);
    assert.equal(registry.resolve(item.props.consent_id, 'once', { chatId: 'chat-7' }).status, 400);
    assert.equal(registry.resolve(item.props.consent_id, 'approve', { chatId: 'chat-7' }).ok, true);
    assert.deepEqual(await pending, { outcome: 'removed' });
    assert.deepEqual(removed, [{ id: 'dev-9', opts: { workspace: '/w' } }]);
    const settled = store.get(item.id, 'chat-7');
    assert.deepEqual([settled.state, settled.resolution.decision, settled.resolution.summary], ['done', 'approve', 'Old phone — 192.168.1.21:5555']);
    assert.equal(validateChatWidget('consent', { kind: 'android_device_remove', consent_id: 'c1' }).ok, true);
  });

  it('the registry still refuses an unknown consent kind', () => {
    assert.equal(validateChatWidget('consent', { kind: 'android_test_run', consent_id: 'c1' }).ok, true);
    assert.equal(validateChatWidget('consent', { kind: 'android_device_access', consent_id: 'c1' }).ok, true);
    assert.equal(validateChatWidget('consent', { kind: 'android_test_rerun', consent_id: 'c1' }).ok, false);
  });

  it('attaching the same registry twice observes it once', () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const registry = createExposeConsentRegistry({ ...fakeTimers(), waitMs: 1 });
    bridge.attach('port_expose', registry);
    bridge.attach('port_expose', registry);
    void registry.request({ chatId: 'chat-4', port: 4000 });
    assert.equal(store.list('chat-4').length, 1);
  });
});

describe('GET /api/chat-widgets enrichment', () => {
  it('adds presentation data for the own chat and refuses a foreign consent_id', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    const registry = createExposeConsentRegistry({ ...fakeTimers(), waitMs: 1 });
    bridge.attach('port_expose', registry);
    void registry.request({ chatId: 'chat-a', port: 5173, reason: 'Phone test', ttlMs: 60_000 });
    const [own] = store.list('chat-a');
    // A forged instance in chat-b that points at chat-a's prompt.
    const forged = store.create({ chatId: 'chat-b', type: 'consent', props: { kind: 'port_expose', consent_id: own.props.consent_id }, createdBy: 'server' });
    const app = fakeApp();
    registerChatWidgetRoutes(app, { store, consent: bridge });

    const ownRead = await app.call('/api/chat-widgets/:id', { params: { id: own.id }, query: { chatId: 'chat-a' } });
    assert.equal(ownRead.status, 200);
    assert.deepEqual({ port: ownRead.body.item.consent.port, reason: ownRead.body.item.consent.reason, ttlMs: ownRead.body.item.consent.ttlMs },
      { port: 5173, reason: 'Phone test', ttlMs: 60_000 });

    const foreign = await app.call('/api/chat-widgets/:id', { params: { id: forged.id }, query: { chatId: 'chat-b' } });
    assert.equal(foreign.status, 200);
    assert.equal(foreign.body.item.consent, null);
    assert.equal(foreign.body.item.consentError, 'forbidden_chat');
    assert.equal(JSON.stringify(foreign.body).includes('Phone test'), false, 'no data of the other chat leaks');
    assert.equal(store.get(forged.id, 'chat-b').state, 'live', 'a foreign prompt never settles this instance');

    const list = await app.call('/api/chat-widgets', { query: { chatId: 'chat-a' } });
    assert.equal(list.body.items[0].consent.port, 5173);
  });

  it('settles a live instance whose prompt is gone (server restart) as expired/unavailable', async () => {
    const store = createChatWidgetStore({ dataDir: tempDir() });
    const { bridge } = makeBridge(store);
    bridge.attach('browser_nav', createNavigationConsentRegistry({ ...fakeTimers(), waitMs: 1 }));
    const stale = store.create({ chatId: 'chat-c', type: 'consent', props: { kind: 'browser_nav', consent_id: 'nc-gone' }, createdBy: 'server' });
    const app = fakeApp();
    registerChatWidgetRoutes(app, { store, consent: bridge });
    const read = await app.call('/api/chat-widgets/:id', { params: { id: stale.id }, query: { chatId: 'chat-c' } });
    assert.equal(read.body.item.state, 'expired');
    assert.equal(read.body.item.resolution.decision, 'unavailable');
  });
});
