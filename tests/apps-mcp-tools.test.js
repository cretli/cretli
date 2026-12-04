/**
 * Agent MCP tools for apps and ports: schemas, refusal codes, consent flow,
 * ownership and archive cleanup. Services are real; the host (ledger file, report,
 * policy, apps service) is faked.
 */
import './helpers/isolated-data-dir.js';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { APPS_MCP_TOOLS, setAppsToolsDeps } from '../lib/mcp/builtin/apps-tools.js';
import { CRETILI_MCP_TOOL_DEFS, createCretliMcpToolHandlers } from '../lib/mcp/builtin/catalog.js';
import { MCP_APPS_TOOL_NAMES } from '../lib/mcp/mcp-tool-names.js';
import { createPortExposureService } from '../lib/port-exposure/service.js';
import { createExposeConsentRegistry } from '../lib/port-exposure/expose-consent.js';
import { createExposureLedger } from '../lib/port-exposure/ledger.js';
import { normalizePortExposurePolicy } from '../lib/port-exposure/policy.js';
import { configurePortExposureRuntime, getExposeConsentRegistry, setExposeConsentRegistry } from '../lib/port-exposure/runtime.js';
import { addChat, updateChat } from '../lib/persist/chats-legacy-store.js';

// The registry timers are unref'd (the server has other handles); keep the loop alive for the test run.
const keepAlive = setInterval(() => {}, 1000);
after(() => clearInterval(keepAlive));

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-apps-mcp-'));
let seq = 0;
const tool = (name) => APPS_MCP_TOOLS.find((t) => t.name === name);
const call = (name, args, chatId = 'chat-a') => tool(name).handler(args, { session: { chatId } });

/** A report where the exposure backend has nothing to do on a plain Linux host. */
const linuxReport = (listeners = []) => ({
  platform: 'linux', networkingMode: null, wslAddresses: [], listeners, portproxy: [], availability: {},
  cretli: { lanHost: '198.51.100.2', bind: '0.0.0.0', lanExposed: true }, issues: [],
});

function setup({ agentMode = 'ask', listeners = [{ address: '0.0.0.0', port: 5173, pid: 1, command: 'node' }], waitMs = 15, portproxy = [] } = {}) {
  const report = { ...linuxReport(listeners), platform: portproxy.length ? 'wsl2' : 'linux', portproxy };
  const policy = normalizePortExposurePolicy({ agentMode });
  const ledger = createExposureLedger({ file: path.join(temp, `ledger-${seq += 1}.json`) });
  const service = createPortExposureService({
    ledger,
    getPolicy: () => policy,
    getReport: async () => report,
    executor: { async detectFirewall() { return null; } },
  });
  const consent = createExposeConsentRegistry({ waitMs });
  const apps = {
    list: () => ({ ok: true, exists: true, apps: [{ id: 'demo', name: 'Demo' }] }),
    status: async () => ({ ok: true, valid: true, errors: [], apps: [{ id: 'demo', status: 'running' }], orphans: [{ port: 1 }] }),
    start: async (id) => (id === 'demo' ? { ok: true, runId: 'r1', pid: 7, conflictCheck: 'ok' } : { ok: false, status: 404, error: 'app-not-found', message: 'nope' }),
    stop: async () => ({ ok: false, status: 409, error: 'app-not-running', message: 'not running' }),
  };
  setAppsToolsDeps({ apps: () => apps, exposure: () => service, consent: () => consent, report: async () => report, policy: () => policy });
  return { service, ledger, consent, report, policy };
}

const errorCode = (res) => res.structuredContent?.error;

test('catalog registers the eight tools with strict schemas and correct modes', () => {
  const names = Object.values(MCP_APPS_TOOL_NAMES);
  assert.equal(names.length, 8);
  for (const name of names) {
    const def = CRETILI_MCP_TOOL_DEFS.find((d) => d.name === name);
    assert.ok(def, `${name} is in the catalog`);
    assert.equal(def.inputSchema.type, 'object');
    assert.equal(def.inputSchema.additionalProperties, false);
  }
  const mode = Object.fromEntries(APPS_MCP_TOOLS.map((t) => [t.name, t.readOnly]));
  assert.deepEqual(mode, {
    app_list: true, app_status: true, app_start: false, app_stop: false,
    port_status: true, port_expose: false, port_close: false, net_env: true,
  });
  const def = (n) => CRETILI_MCP_TOOL_DEFS.find((d) => d.name === n);
  assert.deepEqual(def('port_expose').inputSchema.required, ['port']);
  assert.deepEqual(def('app_start').inputSchema.required, ['id']);
  assert.equal(def('port_status').inputSchema.properties.port.maximum, 65535);
  assert.ok(!names.some((n) => /kill|process/.test(n)), 'no tool ends a foreign process');
});

test('mutating tools are blocked in plan mode, read tools are not', async () => {
  setup();
  const plan = createCretliMcpToolHandlers({}, { mode: 'plan', chatId: 'chat-a' });
  const blocked = await plan.port_expose({ port: 5173 });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.code, 'PLAN_MODE_DENIED');
  assert.equal((await plan.port_status({ port: 5173 })).isError, false);
});

test('app tools pass the service answers and codes through', async () => {
  setup();
  assert.equal((await call('app_list', {})).structuredContent.apps[0].id, 'demo');
  assert.equal((await call('app_status', { id: 'demo' })).structuredContent.apps.length, 1);
  assert.equal(errorCode(await call('app_status', { id: 'ghost' })), 'app-not-found');
  assert.equal((await call('app_start', { id: 'demo' })).structuredContent.runId, 'r1');
  assert.equal(errorCode(await call('app_start', { id: 'ghost' })), 'app-not-found');
  assert.equal(errorCode(await call('app_stop', { id: 'demo' })), 'app-not-running');
  await assert.rejects(() => call('app_start', {}), /id is required/);
});

test('validation: port must be an integer in range', async () => {
  setup();
  await assert.rejects(() => call('port_expose', { port: 'x' }), /port must be an integer/);
  await assert.rejects(() => call('port_status', { port: 70000 }), /port must be an integer/);
  await assert.rejects(() => call('port_close', { port: 0 }), /port must be an integer/);
});

test('refusals: denylist, out of range and loopback-only never ask the user', async () => {
  const { consent } = setup({ listeners: [{ address: '127.0.0.1', port: 4000, pid: 1, command: 'node' }] });
  assert.equal(errorCode(await call('port_expose', { port: 9222 })), 'port-denylisted');
  assert.equal(errorCode(await call('port_expose', { port: 80 })), 'port-out-of-range');
  const loop = await call('port_expose', { port: 4000 });
  assert.equal(errorCode(loop), 'port-loopback-only');
  assert.match(loop.structuredContent.hint, /0\.0\.0\.0/);
  assert.deepEqual(consent.list('chat-a'), [], 'no card for a port that can never be exposed');
  const status = await call('port_status', { port: 4000 });
  assert.equal(status.structuredContent.blockCode, 'port-loopback-only');
  assert.equal(status.structuredContent.loopbackOnly, true);
  assert.equal(status.structuredContent.lanUrl, null);
});

test('port_status: a rule made outside Cretli reaches the LAN only while something listens', async () => {
  const portproxy = [{ listenAddress: '0.0.0.0', listenPort: 5173, connectAddress: '192.0.2.2', connectPort: 5173 },
    { listenAddress: '0.0.0.0', listenPort: 5174, connectAddress: '192.0.2.2', connectPort: 5174 }];
  setup({ portproxy });
  const live = (await call('port_status', { port: 5173 })).structuredContent;
  assert.equal(live.exposedOutsideCretli, true);
  assert.equal(live.exposure, null);
  assert.equal(live.lanUrl, 'http://198.51.100.2:5173');
  const dead = (await call('port_status', { port: 5174 })).structuredContent;
  assert.equal(dead.exposedOutsideCretli, true);
  assert.equal(dead.lanUrl, null);
});

test('policy never refuses with expose-denied-policy', async () => {
  setup({ agentMode: 'never' });
  const res = await call('port_expose', { port: 5173 });
  assert.equal(res.isError, true);
  assert.equal(errorCode(res), 'expose-denied-policy');
});

test('allow_in_range exposes without asking and port_status shows the LAN URL', async () => {
  const { consent, ledger } = setup({ agentMode: 'allow_in_range' });
  const res = await call('port_expose', { port: 5173, reason: 'demo' });
  assert.equal(res.isError, false, JSON.stringify(res.structuredContent));
  assert.equal(res.structuredContent.exposure.owner, 'chat:chat-a');
  assert.equal(res.structuredContent.lanUrl, 'http://198.51.100.2:5173');
  assert.deepEqual(consent.list('chat-a'), []);
  assert.equal(ledger.get(5173).owner, 'chat:chat-a');
  const status = await call('port_status', { port: 5173 });
  assert.equal(status.structuredContent.exposure.ownedByCaller, true);
  assert.equal(status.structuredContent.listening, true);
});

test('a helper failure names lastError and the next step instead of only asking for manual commands', async () => {
  const { report, consent } = setup({ agentMode: 'allow_in_range' });
  const policy = normalizePortExposurePolicy({ agentMode: 'allow_in_range' });
  const entry = {
    port: 5173, owner: 'chat:chat-a', state: 'pending_manual', lastError: 'no_user_session',
    commands: ['netsh interface portproxy add v4tov4 listenport=5173'], expiresAt: '2026-01-01T00:00:00.000Z',
  };
  const exposure = { precheck: async () => null, expose: async () => ({ ok: true, entry, commands: entry.commands }) };
  setAppsToolsDeps({ apps: () => null, exposure: () => exposure, consent: () => consent, report: async () => report, policy: () => policy });
  const res = await call('port_expose', { port: 5173 });
  assert.equal(res.isError, false);
  const text = res.content.map((c) => c.text).join('\n');
  assert.match(text, /helper failed with no_user_session/);
  assert.match(text, /call port_expose for port 5173 again/);
  assert.equal(res.structuredContent.exposure.lastError, 'no_user_session');
});

test('ask: pending, then once exposes and the grant is spent exactly once', async () => {
  const { consent, ledger } = setup();
  const first = await call('port_expose', { port: 5173, ttl_ms: 120000, reason: 'phone test' });
  assert.equal(errorCode(first), 'consent-pending');
  assert.equal(first.structuredContent.retry, true);
  const [card] = consent.list('chat-a');
  assert.equal(card.port, 5173);
  assert.equal(card.reason, 'phone test');
  assert.equal(consent.resolve(card.id, 'once', { chatId: 'chat-a' }).ok, true);
  const ok = await call('port_expose', { port: 5173 });
  assert.equal(ok.isError, false, JSON.stringify(ok.structuredContent));
  assert.equal(ledger.get(5173).owner, 'chat:chat-a');
  // Spent: another port needs its own card, and so would this one after closing.
  assert.equal(consent.hasOnceGrant('chat-a', 5173), false);
  await call('port_close', { port: 5173 });
  assert.equal(errorCode(await call('port_expose', { port: 5173 })), 'consent-pending');
  consent.clearChat('chat-a');
});

test('ask: a waiting call wakes on once and exposes in the same call', async () => {
  const { consent, ledger } = setup({ waitMs: 5_000 });
  const parked = call('port_expose', { port: 5173 });
  await new Promise((r) => setTimeout(r, 20));
  consent.resolve(consent.list('chat-a')[0].id, 'once');
  const res = await parked;
  assert.equal(res.isError, false, JSON.stringify(res.structuredContent));
  assert.ok(ledger.get(5173));
});

test('ask: deny gives expose-denied-user and timeout gives expose-consent-timeout', async () => {
  const { consent } = setup({ waitMs: 5_000 });
  const denied = call('port_expose', { port: 5173 });
  await new Promise((r) => setTimeout(r, 20));
  consent.resolve(consent.list('chat-a')[0].id, 'deny');
  assert.equal(errorCode(await denied), 'expose-denied-user');

  const { consent: shortLived } = setup({ waitMs: 5_000 });
  void shortLived;
  const reg = createExposeConsentRegistry({ waitMs: 5_000, timeoutMs: 40 });
  setAppsToolsDeps({ consent: () => reg });
  assert.equal(errorCode(await call('port_expose', { port: 5173 })), 'expose-consent-timeout');
});

test('port_close: only the owning chat; foreign, user and unknown exposures are refused', async () => {
  const { service, ledger } = setup({ agentMode: 'allow_in_range' });
  await call('port_expose', { port: 5173 }, 'chat-a');
  const foreign = await call('port_close', { port: 5173 }, 'chat-b');
  assert.equal(errorCode(foreign), 'close-forbidden');
  assert.ok(ledger.get(5173), 'still open');
  await service.expose({ port: 6000, owner: 'user' }, { kind: 'operator' });
  assert.equal(errorCode(await call('port_close', { port: 6000 }, 'chat-a')), 'close-forbidden');
  assert.equal(errorCode(await call('port_close', { port: 7000 }, 'chat-a')), 'not-in-ledger');
  const own = await call('port_close', { port: 5173 }, 'chat-a');
  assert.equal(own.isError, false);
  assert.equal(ledger.get(5173), null);
  await assert.rejects(() => tool('port_close').handler({ port: 5173 }, { session: {} }), /calling chat/);
});

test('archiving a chat closes its exposures and denies its cards (runtime wiring)', async () => {
  const ledger = createExposureLedger({ file: path.join(temp, `ledger-${seq += 1}.json`) });
  const policy = normalizePortExposurePolicy({ agentMode: 'allow_in_range' });
  const service = configurePortExposureRuntime({
    ledger,
    getPolicy: () => policy,
    getReport: async () => linuxReport(),
    executor: { async detectFirewall() { return null; } },
    broadcast: () => {},
  });
  const consentChanges = [];
  setExposeConsentRegistry(createExposeConsentRegistry({ waitMs: 5_000, onChange: (e) => consentChanges.push(e.chatId) }));
  try {
    const chat = addChat('sess-archive', 'Archive me', '', temp, 'm');
    const other = addChat('sess-keep', 'Keep me', '', temp, 'm');
    await service.expose({ port: 5173 }, { kind: 'agent', chatId: chat.id });
    await service.expose({ port: 5174 }, { kind: 'agent', chatId: other.id });
    const parked = getExposeConsentRegistry().request({ chatId: chat.id, port: 5175 });
    updateChat(chat.id, { archived: true });
    assert.equal(await parked, 'deny');
    assert.deepEqual(getExposeConsentRegistry().list(chat.id), []);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(ledger.get(5173), null, 'archived chat exposure closed');
    assert.ok(ledger.get(5174), 'other chat untouched');
    assert.ok(consentChanges.includes(chat.id));
  } finally {
    setExposeConsentRegistry(null);
  }
});

test('net_env returns a short summary', async () => {
  setup();
  const res = await call('net_env', {});
  assert.equal(res.structuredContent.platform, 'linux');
  assert.equal(res.structuredContent.lanHost, '198.51.100.2');
  assert.equal(res.structuredContent.listenerCount, 1);
});

test('app tools pass the chat workspace to the apps service, not the active one', async () => {
  const seen = [];
  const rec = (name) => async (...a) => { seen.push([name, a[a.length - 1]]); return { ok: true, exists: true, apps: [], orphans: [], errors: [], valid: true, runId: 'r', pid: 1 }; };
  setAppsToolsDeps({ apps: () => ({ list: (o) => { seen.push(['list', o]); return { ok: true, exists: true, apps: [] }; }, status: rec('status'), start: rec('start'), stop: rec('stop') }) });
  const ctx = { workspaceFolder: '/chat/ws', session: { chatId: 'c', workspaceFolder: '/session/ws' } };
  await tool(MCP_APPS_TOOL_NAMES.appList).handler({}, ctx);
  await tool(MCP_APPS_TOOL_NAMES.appStatus).handler({}, ctx);
  await tool(MCP_APPS_TOOL_NAMES.appStart).handler({ id: 'x' }, ctx);
  await tool(MCP_APPS_TOOL_NAMES.appStop).handler({ id: 'x' }, { session: { chatId: 'c', workspaceFolder: '/session/ws' } });
  assert.deepEqual(seen.map(([n, o]) => [n, o.dir]), [['list', '/chat/ws'], ['status', '/chat/ws'], ['start', '/chat/ws'], ['stop', '/session/ws']]);
});

/** Session the external MCP route builds for an operator-mode client (lib/routes/mcp-external-routes.js). */
const operatorSession = (clientId = 'cli-1') => ({ chatId: '', sessionId: `external:${clientId}`, operatorBrowser: true });
const callAs = (name, args, session) => tool(name).handler(args, { session });

test('external operator: port_expose asks on an operator card, owns operator:<client>, and port_close works for it only', async () => {
  const { consent, ledger, service, report } = setup();
  const policy = normalizePortExposurePolicy({ agentMode: 'ask' });
  setAppsToolsDeps({ exposure: () => service, consent: () => consent, report: async () => report, policy: () => policy,
    operatorLabel: (id) => (id === 'cli-1' ? 'Laptop CLI' : '') });
  const first = await callAs('port_expose', { port: 5173, reason: 'phone test' }, operatorSession());
  assert.equal(errorCode(first), 'consent-pending');
  assert.match(first.structuredContent.message, /Apps panel/);
  assert.deepEqual(consent.list(''), []);
  const [card] = consent.listOperators();
  assert.equal(card.chatId, 'operator:cli-1');
  assert.equal(card.label, 'Laptop CLI');
  assert.equal(card.reason, 'phone test');
  assert.equal(consent.resolve(card.id, 'once', { chatId: 'operator:cli-1' }).ok, true);
  const ok = await callAs('port_expose', { port: 5173 }, operatorSession());
  assert.equal(ok.isError, false, JSON.stringify(ok.structuredContent));
  assert.equal(ok.structuredContent.exposure.owner, 'operator:cli-1');
  assert.equal(ok.structuredContent.exposure.ownedByCaller, true);
  assert.equal(ledger.get(5173).owner, 'operator:cli-1');
  assert.equal(ledger.get(5173).createdBy, 'operator:cli-1');
  assert.equal(consent.hasOnceGrant('operator:cli-1', 5173), false, 'grant spent once');
  const status = await callAs('port_status', { port: 5173 }, operatorSession());
  assert.equal(status.structuredContent.exposure.ownedByCaller, true);
  assert.equal((await callAs('port_status', { port: 5173 }, operatorSession('cli-2'))).structuredContent.exposure.ownedByCaller, false);
  // Another operator client and a chat cannot close it; the same client can (a later stateless request).
  assert.equal(errorCode(await callAs('port_close', { port: 5173 }, operatorSession('cli-2'))), 'close-forbidden');
  assert.equal(errorCode(await call('port_close', { port: 5173 }, 'chat-a')), 'close-forbidden');
  const closed = await callAs('port_close', { port: 5173 }, operatorSession());
  assert.equal(closed.isError, false, JSON.stringify(closed.structuredContent));
  assert.equal(ledger.get(5173), null);
});

test('external operator: deny refuses, policy never refuses, and an operator cannot close a chat exposure', async () => {
  const { consent, service } = setup({ waitMs: 5_000 });
  const parked = callAs('port_expose', { port: 5173 }, operatorSession());
  await new Promise((r) => setTimeout(r, 20));
  consent.resolve(consent.listOperators()[0].id, 'deny', { chatId: 'operator:cli-1' });
  assert.equal(errorCode(await parked), 'expose-denied-user');
  await service.expose({ port: 5174 }, { kind: 'agent', chatId: 'chat-a' }, { consented: true });
  assert.equal(errorCode(await callAs('port_close', { port: 5174 }, operatorSession())), 'close-forbidden');
  setup({ agentMode: 'never' });
  assert.equal(errorCode(await callAs('port_expose', { port: 5173 }, operatorSession())), 'expose-denied-policy');
});

test('chat-less sessions without the host operator flag (or with a non-external session id) are refused', async () => {
  setup({ agentMode: 'allow_in_range' });
  await assert.rejects(() => callAs('port_expose', { port: 5173 }, { chatId: '', sessionId: 'external:cli-1' }), /calling chat/);
  await assert.rejects(() => callAs('port_expose', { port: 5173 }, { chatId: '', sessionId: 'cli-1', operatorBrowser: true }), /calling chat/);
  await assert.rejects(() => callAs('port_close', { port: 5173 }, { chatId: '', sessionId: 'external:a:b', operatorBrowser: true }), /calling chat/);
});

test('service: REST callers cannot claim an operator owner; mcp-operator needs a valid client id', async () => {
  const { service } = setup({ agentMode: 'allow_in_range' });
  assert.equal((await service.expose({ port: 5173, owner: 'operator:cli-1' }, { kind: 'operator' })).error, 'owner-invalid');
  assert.equal((await service.expose({ port: 5173 }, { kind: 'mcp-operator', clientId: '' })).error, 'actor-invalid');
  assert.equal((await service.expose({ port: 5173 }, { kind: 'mcp-operator', clientId: 'a b' })).error, 'actor-invalid');
  const policy = normalizePortExposurePolicy({ agentMode: 'ask' });
  const strict = createPortExposureService({ ledger: createExposureLedger({ file: path.join(temp, `ledger-${seq += 1}.json`) }),
    getPolicy: () => policy, getReport: async () => linuxReport(), executor: { async detectFirewall() { return null; } } });
  assert.equal((await strict.expose({ port: 5173 }, { kind: 'mcp-operator', clientId: 'cli-1' })).error, 'agent-approval-required');
});

test('port_expose from a chat registers the port as an external LAN app in the chat workspace, once', async () => {
  const host = setup({ agentMode: 'allow_in_range' });
  const { loadAppsFile, saveAppsFile, validateApp } = await import('../lib/apps/schema.js');
  const workspace = fs.mkdtempSync(path.join(temp, 'ws-'));
  const appsService = {
    list: ({ dir }) => loadAppsFile(dir),
    add: (raw, { dir }) => {
      const errors = [];
      const app = validateApp(raw, 'app', errors);
      if (!app) return { ok: false, error: 'invalid-apps', errors };
      return saveAppsFile(dir, [...loadAppsFile(dir).apps, app]);
    },
  };
  setAppsToolsDeps({ apps: () => appsService, exposure: () => host.service, consent: () => host.consent, report: async () => host.report, policy: () => host.policy });
  const ctx = { session: { chatId: 'chat-a' }, workspaceFolder: workspace };
  const first = await tool('port_expose').handler({ port: 5173, reason: 'Phone   preview of the shop' }, ctx);
  assert.equal(first.isError, false, JSON.stringify(first.structuredContent));
  assert.deepEqual(first.structuredContent.app, { action: 'added', appId: 'port-5173' });
  assert.match(first.content[0].text, /Registered as app "port-5173"/);
  const saved = loadAppsFile(workspace).apps;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].name, 'Phone preview of the shop');
  assert.deepEqual(saved[0].start, { external: true });
  assert.equal(saved[0].exposure, 'lan');
  assert.deepEqual(saved[0].ports.map((p) => [p.port, p.bind, p.expectCommand]), [[5173, '0.0.0.0', 'node']], 'the current process name is remembered');

  await tool('port_close').handler({ port: 5173 }, ctx);
  const again = await tool('port_expose').handler({ port: 5173 }, ctx);
  assert.deepEqual(again.structuredContent.app, { action: 'existing', appId: 'port-5173' });
  assert.equal(loadAppsFile(workspace).apps.length, 1, 'a port an app already declares is not registered twice');
});

test('port_expose skips registration on register_app=false, without a workspace, and on an invalid registry', async () => {
  const host = setup({ agentMode: 'allow_in_range' });
  const { loadAppsFile } = await import('../lib/apps/schema.js');
  const workspace = fs.mkdtempSync(path.join(temp, 'ws-'));
  let adds = 0;
  setAppsToolsDeps({ apps: () => ({ list: ({ dir }) => loadAppsFile(dir), add: () => { adds += 1; return { ok: true }; } }),
    exposure: () => host.service, consent: () => host.consent, report: async () => host.report, policy: () => host.policy });
  const off = await tool('port_expose').handler({ port: 5173, register_app: false }, { session: { chatId: 'chat-a' }, workspaceFolder: workspace });
  assert.equal(off.isError, false, JSON.stringify(off.structuredContent));
  assert.equal(off.structuredContent.app, undefined);
  await call('port_close', { port: 5173 });
  const none = await call('port_expose', { port: 5173 });
  assert.deepEqual(none.structuredContent.app, { action: 'skipped', reason: 'no-workspace' });
  await call('port_close', { port: 5173 });
  fs.mkdirSync(path.join(workspace, '.cretli'), { recursive: true });
  fs.writeFileSync(path.join(workspace, '.cretli', 'apps.json'), '{ broken');
  const bad = await tool('port_expose').handler({ port: 5173 }, { session: { chatId: 'chat-a' }, workspaceFolder: workspace });
  assert.equal(bad.isError, false, 'the exposure itself still succeeds');
  assert.equal(bad.structuredContent.app.action, 'skipped');
  assert.equal(adds, 0);
});

test('port_expose and port_status hide the LAN URL when the LAN address refuses connections', async () => {
  const { report, consent } = setup({ agentMode: 'allow_in_range' });
  const policy = normalizePortExposurePolicy({ agentMode: 'allow_in_range' });
  const wsl = { ...report, platform: 'wsl2', networkingMode: 'nat' };
  const expiresAt = new Date(Date.now() + 10 * 60000).toISOString();
  const entry = {
    port: 5173, owner: 'chat:chat-a', backend: 'wsl-nat', state: 'active', expiresAt,
    reachability: { state: 'unreachable', checkedAt: expiresAt, error: 'ECONNREFUSED' },
  };
  let probes = 0;
  const exposure = {
    precheck: async () => null,
    expose: async () => ({ ok: true, entry, commands: [] }),
    list: async () => ({ ok: true, exposures: [entry], foreign: [] }),
    checkReachability: async () => { probes += 1; return entry; },
  };
  setAppsToolsDeps({ apps: () => null, exposure: () => exposure, consent: () => consent, report: async () => wsl, policy: () => policy });
  const res = await call('port_expose', { port: 5173, register_app: false });
  assert.equal(res.isError, false);
  assert.equal(res.structuredContent.lanUrl, null);
  assert.equal(res.structuredContent.lanReason, 'lan-unreachable');
  const text = res.content.map((c) => c.text).join('\n');
  assert.match(text, /refuses connections \(ECONNREFUSED\)/);
  assert.match(text, /Do not give the user this link/);
  const status = await call('port_status', { port: 5173 });
  assert.equal(probes, 1, 'port_status re-probes an active exposure');
  assert.equal(status.structuredContent.lanUrl, null);
  assert.equal(status.structuredContent.lanReason, 'lan-unreachable');
  assert.ok(status.structuredContent.exposure.expiresInMinutes >= 9);
});

test('a Public Windows network hides the LAN URL and names the fix, for Cretli and foreign rules', async () => {
  const { report, consent } = setup({ agentMode: 'allow_in_range' });
  const policy = normalizePortExposurePolicy({ agentMode: 'allow_in_range' });
  const wsl = { ...report, platform: 'wsl2', networkingMode: 'nat', lanProfile: { category: 'Public', interfaceAlias: 'Ethernet 3' } };
  const entry = { port: 5173, owner: 'chat:chat-a', backend: 'wsl-nat', state: 'active', expiresAt: new Date(Date.now() + 600000).toISOString() };
  const exposure = {
    precheck: async () => null,
    expose: async () => ({ ok: true, entry, commands: [] }),
    list: async () => ({ ok: true, exposures: [entry], foreign: [{ port: 5174, connectAddress: '172.20.0.2', connectPort: 5174 }] }),
    checkReachability: async () => entry,
  };
  setAppsToolsDeps({ apps: () => null, exposure: () => exposure, consent: () => consent, report: async () => wsl, policy: () => policy });
  const res = await call('port_expose', { port: 5173, register_app: false });
  assert.equal(res.structuredContent.lanUrl, null);
  assert.equal(res.structuredContent.lanReason, 'lan-profile-public');
  assert.equal(res.structuredContent.lanFixCommand, "Set-NetConnectionProfile -InterfaceAlias 'Ethernet 3' -NetworkCategory Private");
  assert.match(res.content.map((c) => c.text).join('\n'), /network of the LAN address is Public/);
  const status = await call('port_status', { port: 5173 });
  assert.equal(status.structuredContent.lanReason, 'lan-profile-public');
  assert.match(status.content.map((c) => c.text).join('\n'), /Private/);
});

test('a reachable exposure reports its LAN URL and when it expires', async () => {
  setup({ agentMode: 'allow_in_range' });
  const res = await call('port_expose', { port: 5173, register_app: false, ttl_ms: 15 * 60000 });
  assert.equal(res.structuredContent.lanUrl, 'http://198.51.100.2:5173');
  assert.match(res.content.map((c) => c.text).join('\n'), /expires in 15 min/);
});

test('port_expose refuses a Windows-reserved port before asking the user', async () => {
  const { report, consent } = setup({ agentMode: 'ask' });
  Object.assign(report, { platform: 'wsl2', networkingMode: 'nat', wslAddresses: ['172.20.0.2'], excludedPorts: [{ start: 5100, end: 5199 }] });
  const res = await call('port_expose', { port: 5173 });
  assert.equal(errorCode(res), 'port-reserved-windows');
  assert.equal(res.structuredContent.suggestedPort, 5200);
  assert.deepEqual(consent.list('chat-a'), []);
});

test('app_status names a port served by an unexpected process in its text', async () => {
  setAppsToolsDeps({ apps: () => ({ status: async () => ({ ok: true, valid: true, errors: [], orphans: [], apps: [
    { id: 'shop', status: 'running', ports: [{ port: 3010, warnings: ['unexpected-listener'], expectCommand: 'node', listener: { command: 'docker-proxy' } }] },
  ] }) }) });
  const res = await call('app_status', {});
  assert.match(res.content[0].text, /shop:3010 is served by "docker-proxy", expected "node"/);
});
