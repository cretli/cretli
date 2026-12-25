import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { requireAuth, setPassword, createSession, getCsrfTokenForSessionToken, getSessionIdFromRequest } from '../lib/auth.js';
import { createChromeExtDomainConsent } from '../lib/browser/chrome-ext-domain-consent.js';
import { createNavigationConsentRegistry } from '../lib/browser/navigation-consent.js';
import { registerBrowserRoutes } from '../lib/browser/routes.js';
import { createFixture, EXT_ID, OWNER } from './helpers/chrome-ext-fixture.js';

async function start(fx, { human = true, loopbackWsPort = null, navigationConsent = null } = {}) {
  const app = express();
  app.use(express.json());
  registerBrowserRoutes(app, {
    browserManager: { getRuntimeStatus: () => ({}), targetsSelfOrigin: (origin) => origin === 'https://localhost:3011' }, dataDir: fx.root,
    getOwnerSessionId: (req) => String(req.headers['x-owner'] || ''),
    isOwnerSessionActive: () => human, navigationConsent,
    chromeExtDomainConsent: fx.registry, chromeExtBridge: fx.bridge, chromeExtStore: fx.store,
    ...(loopbackWsPort !== null ? { getChromeExtLoopbackPort: () => loopbackWsPort } : {}),
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/browser/chrome-ext`;
  const call = async (method, route, body, owner = OWNER) => {
    const res = await fetch(`${base}${route}`, {
      method, headers: { 'content-type': 'application/json', ...(owner ? { 'x-owner': owner } : {}), 'x-cretli-csrf': 'test-csrf' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('routes need a login; mutations need an interactive login', async () => {
  const fx = await createFixture();
  const anon = await start(fx);
  const agent = await start(fx, { human: false });
  try {
    assert.equal((await anon.call('GET', '/status', undefined, '')).status, 401);
    assert.equal((await anon.call('POST', '/pairing', {}, '')).status, 401);
    assert.equal((await agent.call('POST', '/pairing', {})).status, 403);
    assert.equal((await agent.call('POST', '/domains', { domain: 'example.com' })).status, 403);
    assert.equal((await agent.call('PUT', '/kill', { killed: true })).status, 403);
    assert.equal((await agent.call('GET', '/status')).status, 200);
  } finally { await anon.close(); await agent.close(); await fx.close(); }
});

test('pairing, status, unpair', async () => {
  const fx = await createFixture();
  const api = await start(fx, { loopbackWsPort: 3012 });
  try {
    const pairing = await api.call('POST', '/pairing', {});
    assert.equal(pairing.status, 200);
    assert.match(pairing.body.code, /^[A-Z2-9]{8}$/);
    assert.equal(pairing.body.ttlMs, 120000);
    const client = fx.client();
    await client.open();
    client.json({ type: 'pair', code: pairing.body.code, extensionId: EXT_ID });
    await client.next('paired');
    const status = (await api.call('GET', '/status')).body;
    assert.equal(status.paired, true);
    assert.equal(status.connected, true);
    assert.equal(status.loopbackWsPort, 3012);
    assert.ok(!JSON.stringify(status).match(/token/i));
    const removed = await api.call('DELETE', '/install');
    assert.equal(removed.body.removed, true);
    assert.equal((await client.closed).code, 4403);
    assert.equal((await api.call('GET', '/status')).body.paired, false);
  } finally { await api.close(); await fx.close(); }
});

test('domain opt-in: human approval, removal, validation', async () => {
  const fx = await createFixture();
  const api = await start(fx);
  try {
    fx.store.requestDomain(OWNER, 'billing.acme.test', 'chat-1');
    const listed = await api.call('GET', '/domains');
    assert.deepEqual(listed.body.pending.map((p) => p.domain), ['billing.acme.test']);
    assert.deepEqual(listed.body.allowed, []);
    assert.equal((await api.call('POST', '/domains', { domain: 'not a domain' })).status, 400);
    assert.equal((await api.call('POST', '/domains', { domain: '10.0.0.1' })).status, 400);
    const approved = await api.call('POST', '/domains', { domain: 'billing.acme.test' });
    assert.deepEqual(approved.body.allowed, ['billing.acme.test']);
    assert.deepEqual(approved.body.pending, []);
        const removed = await api.call('DELETE', '/domains?domain=billing.acme.test');
    assert.equal(removed.body.removed, true);
    assert.deepEqual(removed.body.allowed, []);
  } finally { await api.close(); await fx.close(); }
});

test('audit read returns the owner entries newest first; kill switch on and off', async () => {
  const fx = await createFixture();
  const api = await start(fx);
  try {
    fx.store.appendAudit({ owner: OWNER, chatId: 'c1', domain: 'a.test', file: 'one.pdf', size: 1, sha256: 'x', result: 'ok' });
    fx.store.appendAudit({ owner: OWNER, chatId: 'c1', domain: 'a.test', file: 'two.pdf', size: 2, sha256: 'y', result: 'E_TYPE' });
    fx.store.appendAudit({ owner: 'other', chatId: 'c9', domain: 'b.test', file: 'secret.pdf', size: 3, sha256: 'z', result: 'ok' });
    const audit = (await api.call('GET', '/audit')).body.entries;
    assert.deepEqual(audit.map((e) => e.file), ['two.pdf', 'one.pdf']);
    assert.deepEqual(Object.keys(audit[0]).sort(), ['at', 'chatId', 'domain', 'file', 'owner', 'result', 'sha256', 'size', 'tool']);
    assert.ok(fs.existsSync(path.join(fx.store.dir, 'audit.jsonl')));
    assert.equal((await api.call('PUT', '/kill', { killed: 'yes' })).status, 400);
    const client = await fx.pairedClient();
    const on = await api.call('PUT', '/kill', { killed: true });
    assert.equal(on.body.killed, true);
    assert.equal((await client.closed).code, 4403);
    assert.equal(fx.store.isKilled(OWNER), true);
    assert.equal((await api.call('PUT', '/kill', { killed: false })).body.killed, false);
  } finally { await api.close(); await fx.close(); }
});

test('audit rotates at 5 MB', async () => {
  const fx = await createFixture();
  try {
    const file = path.join(fx.store.dir, 'audit.jsonl');
    fs.mkdirSync(fx.store.dir, { recursive: true });
    fs.writeFileSync(file, 'x'.repeat(5 * 1024 * 1024 + 1));
    fx.store.appendAudit({ owner: OWNER, file: 'a.pdf', result: 'ok' });
    assert.ok(fs.existsSync(`${file}.1`));
    assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
  } finally { await fx.close(); }
});


test('diagnostics REST requires interactive login and real CSRF; audits successful toggles', async () => {
  const fx = await createFixture();
  setPassword('diagnostics-test-password');
  const session = createSession();
  const agentSession = createSession({ agentSession: true });
  const app = express(); app.use(express.json()); app.use(requireAuth);
  registerBrowserRoutes(app, { browserManager: { getRuntimeStatus: () => ({}) }, dataDir: fx.root, getOwnerSessionId: getSessionIdFromRequest, chromeExtDomainConsent: fx.registry, chromeExtBridge: fx.bridge, chromeExtStore: fx.store });
  const server = await new Promise((resolve) => { const instance = app.listen(0, '127.0.0.1', () => resolve(instance)); });
  const url = `http://127.0.0.1:${server.address().port}/api/browser/chrome-ext/diagnostics`;
  const call = (headers) => fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ enabled: true }) });
  try {
    assert.equal((await call({})).status, 401);
    assert.equal((await call({ cookie: `cr_session=${session}` })).status, 403);
    assert.equal((await call({ cookie: `cr_session=${session}`, 'x-cretli-csrf': 'wrong' })).status, 403);
    assert.equal((await call({ cookie: `cr_session=${agentSession}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(agentSession) })).status, 403);
    assert.equal(fx.store.isDiagnosticsEnabled(OWNER), false);
    const response = await call({ cookie: `cr_session=${session}`, 'x-cretli-csrf': getCsrfTokenForSessionToken(session) });
    assert.equal(response.status, 200); assert.equal((await response.json()).diagnosticsEnabled, true);
    assert.equal(fx.store.readAudit(OWNER)[0].tool, 'diagnostics_setting');
  } finally { await new Promise((resolve) => server.close(resolve)); await fx.close(); }
});

test('only an interactive login can share a Browser card with the extension', async (t) => {
  const fx = await createFixture();
  const navigationConsent = createNavigationConsentRegistry({ canShare: () => true });
  const api = await start(fx, { navigationConsent });
  const agent = await start(fx, { navigationConsent, human: false });
  t.after(async () => { await api.close(); await agent.close(); await fx.close(); });
  const chatId = 'shop-chat';
  const answer = navigationConsent.request({ chatId, workspaceKey: 'shop', origin: 'https://shop.example.com' });
  const route = `/../consent/${navigationConsent.list(chatId)[0].id}`;
  const body = { chatId, decision: 'shared' };
  assert.equal((await agent.call('POST', route, body)).status, 403);
  assert.deepEqual(fx.store.listDomains(OWNER).allowed, []);
  assert.equal((await api.call('POST', route, body)).status, 200);
  assert.equal(await answer, 'allow');
  assert.deepEqual(fx.store.listDomains(OWNER).allowed, ['shop.example.com']);
  assert.deepEqual(fx.store.listDomains(OWNER).interact, []);
});

test('local retry checks the live extension again after the card reports ready', async () => {
  const registry = createChromeExtDomainConsent();
  const fx = await createFixture({ domainConsent: registry });
  const api = await start({ ...fx, registry });
  const chatId = 'local-access';
  try {
    const selfOrigin = 'https://localhost:3011';
    const id = registry.prompt({ chatId, ownerId: OWNER, selfUrl: selfOrigin, domain: '' });
    const path = `/domain-consents/${id}`;
    const check = async () => (await api.call('GET', path + '?chatId=' + chatId)).body.access;
    assert.equal((await api.call('GET', path + '?chatId=other')).status, 404);
    assert.equal(await check(), 'offline');
    const ext = await fx.pairedClient();
    const update = async (origin) => {
      ext.json({ type: 'extension.status', selfOrigin: origin });
      ext.json({ type: 'ping' });
      await ext.next('pong');
    };
    ext.json({ type: 'extension.status', chatOriginSupported: true });
    ext.json({ type: 'ping' });
    await ext.next('pong');
    assert.equal(await check(), 'available');
    const other = registry.prompt({ chatId, ownerId: OWNER, selfUrl: 'https://localhost:4000', domain: '' });
    assert.equal((await api.call('POST', '/domain-consents/' + other + '/connect', { chatId })).status, 403);
    assert.equal((await api.call('POST', path + '/connect', { chatId: 'other' })).status, 403);
    assert.equal((await api.call('POST', path + '/connect', { chatId })).status, 200);
    assert.equal((await ext.next('chat.selfOrigin')).origin, selfOrigin);
    assert.ok(registry.get(id));
    await update(selfOrigin);
    assert.equal(await check(), 'ready');
    await update('');
    assert.equal((await api.call('POST', path, { chatId, decision: 'allow' })).status, 409);
    assert.equal(await check(), 'setup');
    assert.equal((await api.call('POST', path, { chatId, decision: 'deny' })).status, 200);
  } finally { registry.clearChat(chatId); await api.close(); await fx.close(); }
});

test('phone pairing requires interactive approval and consumes the ticket once', async () => {
  const fx = await createFixture();
  const api = await start(fx);
  const agent = await start(fx, { human: false });
  try {
    const waiting = fx.client();
    await waiting.open();
    waiting.json({ type: 'qr-wait' });
    const { ticket } = await waiting.next('qr-ticket');
    assert.match(ticket, /^[a-f0-9]{48}$/);
    const approve = (client, value = ticket) => client.call('POST', '/pairing/approve', { ticket: value });
    assert.equal((await approve(agent)).status, 403);
    assert.equal((await approve(api, 'invalid')).status, 410);
    assert.equal((await api.call('GET', '/status')).body.paired, false);
    assert.deepEqual((await approve(api)).body, { ok: true });
    assert.equal((await approve(api)).status, 410);
    const { code } = await waiting.next('qr-approved');
    const worker = fx.client();
    await worker.open();
    worker.json({ type: 'pair', code, extensionId: EXT_ID });
    await worker.next('paired');
    assert.equal((await api.call('GET', '/status')).body.connected, true);
  } finally { await api.close(); await agent.close(); await fx.close(); }
});
