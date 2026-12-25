import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import express from 'express';
import * as auth from '../lib/auth.js';
import { createAndroidAvdAssignConsent } from '../lib/android/avd-assign-consent.js';
import { createAndroidEmulatorService } from '../lib/android/emulator.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { createConsentWidgetBridge, consentWidgetPresentation, consentWidgetSummary, CONSENT_WIDGET_DECISIONS } from '../lib/chat-widgets/types/consent.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { createAndroidMcpTools } from '../lib/mcp/builtin/android-tools.js';
import { CONSENT_DECISIONS, consentAnswerRequest, resolutionLabelKey } from '../app_front/features/chat/widgets/consent/consentWidgetModel.js';

const WS = '/projects/app';
const session = { workspaceFolder: WS, chatId: 'chat-1' };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ waitMs = 2000, timeoutMs = 10_000 } = {}) {
  const emulator = createAndroidEmulatorService({
    env: { ANDROID_HOME: '/sdk' }, platform: 'linux', getAdbPath: () => 'adb',
    fsModule: { existsSync: () => true, accessSync: () => {} },
    runner: async () => 'Pixel\nOther\n', adbRunner: async () => 'List of devices attached\n',
    findProcesses: () => [], inspectProcess: () => null,
    spawn: () => ({ pid: 4343, stdout: null, stderr: null, once() {}, unref() {} }),
  });
  const wakes = [];
  const avdConsent = createAndroidAvdAssignConsent({ emulator, waitMs, timeoutMs, wake: (entry, result) => wakes.push([entry.avd, entry.toolName, result.outcome]) });
  const acquired = [];
  const pool = {
    acquire: async (input) => {
      acquired.push(input);
      const access = emulator.isAvdAllowedForProject('Pixel', input.workspace, { cleanProfile: input.cleanProfile });
      if (!access.allowed) throw Object.assign(new Error('avd-unassigned'), { code: 'avd-unassigned', avd: 'Pixel' });
      return { allocated: true, serial: 'emulator-5554' };
    },
  };
  // hasChatClients is false: this card must not depend on an open UI.
  const list = createAndroidMcpTools({ service: { list: async () => [] }, policy: {}, fleet: {}, leases: {}, emulator, pool, avdConsent, hasChatClients: () => false });
  const tools = Object.fromEntries(list.map((tool) => [tool.name, tool]));
  return { emulator, avdConsent, tools, wakes, acquired, start: (who = session) => tools.android_emu_start.handler({ avd: 'Pixel' }, { session: who }) };
}
async function cardOf(f) {
  for (let i = 0; i < 50 && !f.avdConsent.list('chat-1').length; i++) await tick();
  return f.avdConsent.list('chat-1')[0];
}

test('approve assigns the AVD to the card workspace and the same start call continues', async () => {
  const f = fixture();
  const pending = f.start();
  const card = await cardOf(f);
  assert.deepEqual([card.avd, card.workspace, card.toolName], ['Pixel', WS, 'android_emu_start']);
  assert.equal((await f.avdConsent.resolve(card.id, 'once', { chatId: 'chat-1' })).status, 400);
  assert.equal((await f.avdConsent.resolve(card.id, 'approve', { chatId: 'other' })).status, 403);
  assert.equal(f.emulator.getAvdBinding('Pixel'), null);
  const first = f.avdConsent.resolve(card.id, 'approve', { chatId: 'chat-1' });
  assert.equal((await f.avdConsent.resolve(card.id, 'deny', { chatId: 'chat-1' })).error, 'consent-resolving');
  assert.deepEqual(await first, { ok: true, assigned: true });
  assert.equal((await pending).structuredContent.avd, 'Pixel');
  assert.equal(f.emulator.getAvdBinding('Pixel').project, WS);
  assert.deepEqual(f.wakes, [], 'a waiting call needs no wake');
});

test('a late answer resumes the chat; repeated calls join one card', async () => {
  const f = fixture({ waitMs: 10 });
  await assert.rejects(f.start(), { code: 'consent-pending' });
  await assert.rejects(f.start(), { code: 'consent-pending' });
  assert.equal(f.avdConsent.list('chat-1').length, 1);
  await f.avdConsent.resolve((await cardOf(f)).id, 'approve', { chatId: 'chat-1' });
  assert.deepEqual(f.wakes, [['Pixel', 'android_emu_start', 'assigned']]);
  assert.equal((await f.start()).structuredContent.avd, 'Pixel');
});

test('deny, timeout and a failed assignment never bind the AVD', async () => {
  const denied = fixture();
  const run = denied.start();
  await denied.avdConsent.resolve((await cardOf(denied)).id, 'deny', { chatId: 'chat-1' });
  await assert.rejects(run, { code: 'avd-assign-denied' });
  assert.equal(denied.emulator.getAvdBinding('Pixel'), null);

  const expired = fixture({ timeoutMs: 30 });
  await assert.rejects(expired.start(), { code: 'avd-assign-denied', message: /expired/ });
  assert.equal(expired.emulator.getAvdBinding('Pixel'), null);

  const raced = fixture();
  const late = raced.start();
  const card = await cardOf(raced);
  await raced.emulator.approveAvd('Pixel', { mode: 'project', project: '/projects/b' });
  assert.equal((await raced.avdConsent.resolve(card.id, 'approve', { chatId: 'chat-1' })).error, 'avd-already-assigned');
  await assert.rejects(late, { code: 'avd-already-assigned' });
  assert.equal(raced.emulator.getAvdBinding('Pixel').project, '/projects/b');
});

test('android_acquire raises the same card, and clean satisfies a clean_profile request', async () => {
  const f = fixture();
  const run = f.tools.android_acquire.handler({ clean_profile: true, request_id: 'r1' }, { session });
  const card = await cardOf(f);
  assert.equal(card.toolName, 'android_acquire');
  await f.avdConsent.resolve(card.id, 'clean', { chatId: 'chat-1' });
  assert.equal((await run).structuredContent.allocated, true);
  assert.deepEqual(f.acquired.map((input) => input.requestId), ['r1', 'r1']);
  assert.equal(f.emulator.getAvdBinding('Pixel').cleanVerified, true);
});

test('a pending card survives a restart: it still renders, resolves once and resumes the chat', async () => {
  const file = path.join(ISOLATED_DATA_DIR, 'avd-consents.json');
  const store = createChatWidgetStore({ dataDir: path.join(ISOLATED_DATA_DIR, 'widgets') });
  const boot = () => {
    const calls = [], wakes = [];
    const registry = createAndroidAvdAssignConsent({ file, waitMs: 5, emulator: { approveAvd: async (avd, opts) => { calls.push([avd, opts]); } }, wake: (entry, result) => wakes.push([entry.avd, entry.toolName, result.outcome]) });
    const bridge = createConsentWidgetBridge({ getStore: () => store, appendHistory: async () => {} });
    bridge.attach('android_avd_assign', registry);
    return { registry, bridge, calls, wakes };
  };
  const ask = { chatId: 'chat-1', avd: 'Pixel', workspace: WS, toolName: 'android_emu_start' };
  const before = boot();
  assert.deepEqual(await before.registry.request(ask), { outcome: 'pending' });
  const [item] = store.list('chat-1');

  const after = boot();
  assert.equal(after.bridge.enrich(item, store).consent.avd, 'Pixel');
  assert.deepEqual(await after.registry.request(ask), { outcome: 'pending' });
  assert.equal(after.registry.list('chat-1').length, 1, 'a retried call joins the restored card');
  assert.deepEqual(await after.registry.resolve(item.props.consent_id, 'approve', { chatId: 'chat-1' }), { ok: true, assigned: true });
  assert.deepEqual(after.calls, [['Pixel', { mode: 'project', project: WS }]]);
  assert.deepEqual(after.wakes, [['Pixel', 'android_emu_start', 'assigned']]);
  assert.equal(store.get(item.id, 'chat-1').resolution.decision, 'approve');
  assert.equal((await boot().registry.resolve(item.props.consent_id, 'approve', { chatId: 'chat-1' })).status, 404);
});

test('expired, malformed and corrupt stored cards are not restored', () => {
  const file = path.join(ISOLATED_DATA_DIR, 'avd-consents-bad.json');
  const row = { id: 'av-1', chatId: 'chat-1', avd: 'Pixel', workspace: WS, toolName: '', createdAt: 1 };
  fs.writeFileSync(file, JSON.stringify({ pending: [{ ...row, expiresAt: 5 }, { ...row, expiresAt: 1e15 }, { ...row, avd: '', expiresAt: Date.now() + 1000 }, null] }));
  assert.deepEqual(createAndroidAvdAssignConsent({ file }).list('chat-1'), []);
  fs.writeFileSync(file, '{');
  assert.deepEqual(createAndroidAvdAssignConsent({ file }).list('chat-1'), []);
});

test('no card without a chat or a workspace', async () => {
  const f = fixture();
  await assert.rejects(f.start({ workspaceFolder: WS }), { code: 'avd-unassigned' });
  assert.equal(f.avdConsent.list('chat-1').length, 0);
});

test('the answer route is owner-only', async (t) => {
  auth.setPassword('android-avd-consent-test');
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  // Long wait: the HTTP round trips below may be slow on a loaded machine.
  const f = fixture({ waitMs: 60_000, timeoutMs: 120_000 });
  const run = f.start();
  const card = await cardOf(f);
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), emulatorService: f.emulator, avdConsent: f.avdConsent });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  const { url, body } = consentAnswerRequest('android_avd_assign', card.id, 'chat-1', 'approve');
  const post = (custom) => fetch(`http://127.0.0.1:${server.address().port}${url}`, { method: 'POST', headers: custom, body: JSON.stringify(body) });
  assert.equal((await post({ 'content-type': 'application/json' })).status, 401);
  assert.equal((await post({ cookie: headers.cookie, 'content-type': 'application/json' })).status, 403);
  assert.equal((await post({ ...headers, 'X-Test-Mcp': '1' })).status, 403);
  const agent = auth.createSession({ agentSession: true });
  assert.equal((await post({ ...headers, cookie: `cr_session=${agent}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agent) })).status, 403);
  assert.equal(f.emulator.getAvdBinding('Pixel'), null);
  const ok = await post(headers);
  assert.deepEqual([ok.status, await ok.json()], [200, { ok: true, assigned: true }]);
  assert.equal((await run).structuredContent.avd, 'Pixel');
});

test('widget contract: kind, decisions and labels agree on both sides', () => {
  const kind = 'android_avd_assign';
  assert.equal(validateChatWidget('consent', { kind, consent_id: 'av-1' }).ok, true);
  assert.deepEqual(CONSENT_WIDGET_DECISIONS[kind], CONSENT_DECISIONS[kind]);
  const entry = { avd: 'Pixel', workspace: WS, toolName: 'android_emu_start', expiresAt: 5 };
  assert.deepEqual(consentWidgetPresentation(kind, entry), entry);
  assert.equal(consentWidgetSummary(kind, entry), 'Pixel — app');
  assert.equal(resolutionLabelKey('approve', kind), 'chatWidgets.resolution.avd_approve');
  assert.equal(resolutionLabelKey('deny', kind), 'chatWidgets.resolution.deny');
});
