import { ISOLATED_DATA_DIR } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import express from 'express';

const tempDir = ISOLATED_DATA_DIR;

const devices = await import('../lib/companion/companion-devices.js');
const { isCompanionDeviceApiPath } = await import('../lib/companion/companion-paths.js');
const contexts = await import('../lib/companion/companion-context.js');
const routes = await import('../lib/routes/companion-routes.js');

const dataFile = path.join(tempDir, 'companion-devices.json');

beforeEach(() => {
  devices.__resetCompanionStateForTest();
  contexts.__resetCompanionContextsForTest();
  routes.__resetCompanionRateLimitsForTest();
  fs.rmSync(dataFile, { force: true });
});

function pairNew(name = 'Pixel') {
  const { code } = devices.createCompanionPairingCode();
  return devices.pairCompanionDevice({ code, name });
}

test('a pairing code pairs exactly once and only the token hash is stored', () => {
  const { code, expiresAt } = devices.createCompanionPairingCode();
  assert.ok(code.length >= 32);
  assert.ok(Date.parse(expiresAt) > Date.now());
  const { token, device } = devices.pairCompanionDevice({ code, name: 'Pixel 9' });
  assert.match(token, /^cmp1\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(device.name, 'Pixel 9');
  assert.deepEqual(device.scopes, [...devices.COMPANION_SCOPES]);
  const stored = fs.readFileSync(dataFile, 'utf8');
  assert.ok(!stored.includes(token.split('.')[2]), 'raw secret must not be persisted');
  assert.throws(() => devices.pairCompanionDevice({ code, name: 'again' }), { code: 'INVALID_CODE' });
});

test('expired and unknown pairing codes are rejected', () => {
  const now = Date.now();
  const { code } = devices.createCompanionPairingCode({ now });
  assert.throws(() => devices.pairCompanionDevice({ code, now: now + devices.COMPANION_PAIRING_TTL_MS + 1 }), { code: 'INVALID_CODE' });
  assert.throws(() => devices.pairCompanionDevice({ code: 'nope' }), { code: 'INVALID_CODE' });
});

test('pending pairing codes are capped', () => {
  for (let i = 0; i < devices.COMPANION_MAX_PENDING_CODES; i += 1) devices.createCompanionPairingCode();
  assert.throws(() => devices.createCompanionPairingCode(), { code: 'TOO_MANY_CODES' });
});

test('device tokens verify until revoked and reject tampering', () => {
  const { token, device } = pairNew();
  assert.equal(devices.verifyCompanionDeviceToken(token).deviceId, device.id);
  assert.throws(() => devices.verifyCompanionDeviceToken(`${token}x`), { code: 'INVALID_TOKEN' });
  assert.throws(() => devices.verifyCompanionDeviceToken('cmp1.nodot'), { code: 'INVALID_TOKEN' });
  assert.throws(() => devices.verifyCompanionDeviceToken('mcp1.a.b'), { code: 'INVALID_TOKEN' });
  const revoked = devices.revokeCompanionDevice(device.id);
  assert.equal(revoked.revoked, true);
  assert.throws(() => devices.verifyCompanionDeviceToken(token), { code: 'INVALID_TOKEN' });
  assert.equal(devices.listCompanionDevices()[0].revoked, true);
});

test('device names are cleaned', () => {
  const { device } = pairNew('  my\nphone\u0000 ');
  assert.equal(device.name, 'my phone');
  assert.equal(pairNew('').device.name, 'Android');
});

test('reports survive device writes and stay per device', () => {
  const a = pairNew('A');
  devices.recordCompanionReport({ todoId: 't1', workspaceId: 'w', homeFolder: '/w', deviceId: a.device.id });
  pairNew('B');
  devices.verifyCompanionDeviceToken(a.token);
  assert.equal(devices.findCompanionReport('t1', a.device.id)?.homeFolder, '/w');
  assert.equal(devices.findCompanionReport('t1', 'other-device'), null);
  assert.equal(devices.listCompanionReports(a.device.id).length, 1);
});

test('device API path allowlist', () => {
  assert.equal(isCompanionDeviceApiPath('/api/companion/reports', 'POST'), true);
  assert.equal(isCompanionDeviceApiPath('/api/companion/reports/abc/attachments', 'POST'), true);
  assert.equal(isCompanionDeviceApiPath('/api/companion/status', 'GET'), true);
  assert.equal(isCompanionDeviceApiPath('/api/companion/pairing-codes', 'POST'), false);
  assert.equal(isCompanionDeviceApiPath('/api/companion/devices', 'GET'), false);
  assert.equal(isCompanionDeviceApiPath('/api/companion/reports', 'GET'), false);
  assert.equal(isCompanionDeviceApiPath('/api/todos', 'POST'), false);
  assert.equal(isCompanionDeviceApiPath('/api/companion/reports/a/b/attachments', 'POST'), false);
});

test('context keeps `since` while the screen stays the same', () => {
  const t0 = Date.parse('2026-12-03T10:00:00Z');
  const first = contexts.setCompanionContext('d', { packageName: 'com.acme.app', screen: 'Cart', source: 'app-hook' }, { now: t0 });
  const same = contexts.setCompanionContext('d', { packageName: 'com.acme.app', screen: 'Cart', source: 'app-hook' }, { now: t0 + 30_000 });
  assert.equal(same.since, first.since);
  const moved = contexts.setCompanionContext('d', { packageName: 'com.acme.app', screen: 'Checkout' }, { now: t0 + 60_000 });
  assert.equal(moved.since, new Date(t0 + 60_000).toISOString());
  assert.equal(moved.source, 'manual');
});

test('context input drops unsafe values', () => {
  const ctx = contexts.normalizeCompanionContextInput({
    packageName: 'not a package', url: 'javascript:alert(1)', screen: 'a\u0000b',
  });
  assert.equal(ctx.packageName, '');
  assert.equal(ctx.url, '');
  assert.equal(ctx.screen, 'a b');
  assert.equal(contexts.normalizeCompanionContextInput({ url: 'https://u:p@example.com/x' }).url, 'https://example.com/x');
});

test('report body lists the screen context', () => {
  const body = routes.buildCompanionReportBody('Fix the button', { packageName: 'com.acme.app', url: 'https://example.com/cart', screen: 'Cart', title: '' }, 'Pixel');
  assert.match(body, /^Fix the button\n/);
  assert.match(body, /App: com\.acme\.app/);
  assert.match(body, /URL: https:\/\/example\.com\/cart/);
  assert.doesNotMatch(body, /Window title/);
});

// ---- Routes over a real Express app -----------------------------------------

const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function startApp(overrides = {}) {
  const home = fs.mkdtempSync(path.join(tempDir, 'ws-'));
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  // Stand-in for requireAuth + installWidgetApiGate: bearer device tokens only.
  app.use((req, res, next) => {
    const auth = String(req.headers.authorization || '');
    if (!auth.startsWith('Bearer ')) return next();
    try {
      req.companionDevice = devices.verifyCompanionDeviceToken(auth.slice(7));
    } catch {
      return res.status(401).json({ ok: false });
    }
    if (!isCompanionDeviceApiPath(req.path, req.method)) return res.status(403).json({ ok: false });
    return next();
  });
  routes.registerCompanionRoutes(app, {
    dataDir: tempDir,
    readSettings: () => ({ workspaces: [] }),
    resolveTodoHome: ({ workspaceId }) => (workspaceId === 'ws-1' ? { ok: true, workspaceId, homeFolder: home } : { ok: false }),
    ...overrides,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { server, base };
}

async function call(base, method, url, { token, body } = {}) {
  const response = await fetch(base + url, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
}

test('routes: pair, report, attach, context, status', async () => {
  const { server, base } = await startApp();
  try {
    const { code } = devices.createCompanionPairingCode();
    const paired = await call(base, 'POST', '/api/companion/pair', { body: { code, name: 'Test phone' } });
    assert.equal(paired.status, 200);
    const token = paired.json.token;

    assert.equal((await call(base, 'POST', '/api/companion/pair', { body: { code } })).status, 401);
    assert.equal((await call(base, 'GET', '/api/companion/me', { token })).json.device.name, 'Test phone');
    assert.equal((await call(base, 'GET', '/api/companion/me')).status, 401);
    // Human-only endpoints refuse a device token.
    assert.equal((await call(base, 'POST', '/api/companion/pairing-codes', { token })).status, 403);

    const unknown = await call(base, 'POST', '/api/companion/reports', { token, body: { workspaceId: 'nope', text: 'x' } });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.code, 'workspace-unknown');

    const report = await call(base, 'POST', '/api/companion/reports', {
      token,
      body: { workspaceId: 'ws-1', text: 'Button overlaps the footer\nmore detail', context: { packageName: 'com.acme.app', screen: 'Cart' } },
    });
    assert.equal(report.status, 200, JSON.stringify(report.json));
    assert.equal(report.json.status, 'idea');
    const todoId = report.json.todoId;

    const attach = await call(base, 'POST', `/api/companion/reports/${todoId}/attachments`, { token, body: { base64: PNG_1X1, filename: 'shot.png' } });
    if (attach.status !== 503) {
      assert.equal(attach.status, 200, JSON.stringify(attach.json));
      assert.equal(attach.json.attachments.length, 1);
    }
    assert.equal((await call(base, 'POST', '/api/companion/reports/other-todo/attachments', { token, body: { base64: PNG_1X1 } })).status, 404);

    const ctx = await call(base, 'POST', '/api/companion/context', { token, body: { packageName: 'com.acme.app', screen: 'Cart', source: 'usage-stats' } });
    assert.equal(ctx.json.context.source, 'usage-stats');

    const status = await call(base, 'GET', '/api/companion/status', { token });
    assert.equal(status.json.reports.length, 1);
    assert.equal(status.json.reports[0].title, 'Button overlaps the footer');
    assert.equal(status.json.reports[0].status, 'idea');
    assert.equal(status.json.context.screen, 'Cart');

    // A second device cannot attach to the first device's report.
    const other = pairNew('Other');
    assert.equal((await call(base, 'POST', `/api/companion/reports/${todoId}/attachments`, { token: other.token, body: { base64: PNG_1X1 } })).status, 404);

    devices.revokeCompanionDevice(paired.json.device.id);
    assert.equal((await call(base, 'GET', '/api/companion/status', { token })).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the real widget API gate confines a device token to the device API', async () => {
  const { installWidgetApiGate } = await import('../lib/widget/widget-http.ts');
  const app = express();
  app.use((req, _res, next) => {
    req.companionDevice = { deviceId: 'd', name: 'n', scopes: [...devices.COMPANION_SCOPES] };
    next();
  });
  installWidgetApiGate(app);
  app.use((_req, res) => res.json({ ok: true, reached: true }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${base}/api/companion/status`)).status, 200);
    assert.equal((await fetch(`${base}/api/todos`)).status, 403);
    assert.equal((await fetch(`${base}/api/companion/devices`)).status, 403);
    assert.equal((await fetch(`${base}/api/chats`)).status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ---- Review fixes: real auth chain, image bounds, error mapping, retention ---

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function startRealChainApp(home) {
  const auth = await import('../lib/auth.js');
  const { installWidgetApiGate } = await import('../lib/widget/widget-http.ts');
  if (!auth.isAuthConfigured()) auth.setPassword('companion-test-password');
  const app = express();
  app.use(express.json({ limit: '8mb' }));
  app.use(auth.requireAuth);
  installWidgetApiGate(app);
  routes.registerCompanionRoutes(app, {
    dataDir: tempDir,
    readSettings: () => ({ workspaces: [] }),
    resolveTodoHome: ({ workspaceId }) => (workspaceId === 'ws-1' ? { ok: true, workspaceId, homeFolder: home } : { ok: false }),
  });
  app.use((_req, res) => res.status(200).json({ ok: true, reachedFallthrough: true }));
  return { auth, ...(await listen(app)) };
}

test('real chain: owner session, CSRF, agent session, device and MCP tokens', async () => {
  const home = fs.mkdtempSync(path.join(tempDir, 'ws-chain-'));
  const { auth, server, base } = await startRealChainApp(home);
  try {
    const owner = auth.createSession();
    const ownerCookie = `${auth.AUTH_COOKIE_NAME}=${owner}`;
    const csrf = auth.getCsrfTokenForSessionToken(owner);
    const post = (url, headers = {}, body) => fetch(base + url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body || {}),
    });

    // Owner mutation needs CSRF.
    assert.equal((await post('/api/companion/pairing-codes', { cookie: ownerCookie })).status, 403);
    const minted = await post('/api/companion/pairing-codes', { cookie: ownerCookie, [auth.AUTH_CSRF_HEADER]: csrf });
    assert.equal(minted.status, 200);
    const { code } = await minted.json();

    // Agent sessions are not owners, even with CSRF.
    const agent = auth.createSession({ agentSession: true });
    const agentRes = await post('/api/companion/pairing-codes', {
      cookie: `${auth.AUTH_COOKIE_NAME}=${agent}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(agent),
    });
    assert.equal(agentRes.status, 403);

    // Unauthenticated callers reach only the public pairing endpoint.
    assert.equal((await fetch(`${base}/api/companion/devices`)).status, 401);
    const paired = await post('/api/companion/pair', {}, { code, name: 'Chain phone' });
    assert.equal(paired.status, 200);
    const { token, device } = await paired.json();
    const bearer = { authorization: `Bearer ${token}` };

    // Device token: own API without CSRF, nothing else.
    assert.equal((await fetch(`${base}/api/companion/me`, { headers: bearer })).status, 200);
    assert.equal((await fetch(`${base}/api/companion/devices`, { headers: bearer })).status, 403);
    assert.equal((await post('/api/companion/pairing-codes', bearer)).status, 403);
    assert.equal((await fetch(`${base}/api/todos`, { headers: bearer })).status, 403);
    assert.equal((await fetch(`${base}/api/companion/me`, { headers: { authorization: `Bearer ${token}x` } })).status, 401);

    // A device whose stored scopes lack todo:create is refused by the route itself.
    const doc = JSON.parse(fs.readFileSync(dataFile, 'utf8'));
    doc.devices.find((row) => row.id === device.id).scopes = ['status:read'];
    fs.writeFileSync(dataFile, JSON.stringify(doc));
    const noScope = await post('/api/companion/reports', bearer, { workspaceId: 'ws-1', text: 'x' });
    assert.equal(noScope.status, 403);
    assert.equal((await noScope.json()).code, 'companion-scope-missing');
    assert.equal((await post('/api/companion/context', bearer, {})).status, 403);

    // An MCP integration token never reaches the companion API.
    const { mintMcpIntegrationToken } = await import('../lib/mcp/mcp-integration-token.js');
    const mcp = mintMcpIntegrationToken({ sessionId: 's', chatId: 'c', workspaceFolder: home, harness: 'claude', incarnation: 'i' });
    assert.equal((await fetch(`${base}/api/companion/devices`, { headers: { authorization: `Bearer ${mcp}` } })).status, 403);

    // Owner revokes; the token stops working.
    const revoke = await fetch(`${base}/api/companion/devices/${device.id}`, {
      method: 'DELETE', headers: { cookie: ownerCookie, [auth.AUTH_CSRF_HEADER]: csrf },
    });
    assert.equal(revoke.status, 200);
    assert.equal((await fetch(`${base}/api/companion/me`, { headers: bearer })).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('image bounds: oversized dimensions are refused before processing', async () => {
  const { loadSharp } = await import('../lib/load-sharp.js');
  const sharp = await loadSharp();
  if (!sharp) return;
  const make = (width, height) => sharp({ create: { width, height, channels: 3, background: '#fff' } }).png().toBuffer();
  await routes.assertCompanionImageBounds(await make(1080, 2400), loadSharp);
  await assert.rejects(routes.assertCompanionImageBounds(await make(routes.COMPANION_IMAGE_MAX_SIDE + 1, 10), loadSharp), { code: 'image-too-large', status: 413 });
  await assert.rejects(routes.assertCompanionImageBounds(await make(4000, 5000), loadSharp), { code: 'image-too-large' });
  await assert.rejects(routes.assertCompanionImageBounds(Buffer.from('not an image'), loadSharp), { code: 'VALIDATION', status: 400 });
});

test('routes: idempotency conflict is 409 and a replay returns the same todo', async () => {
  const { server, base } = await startApp();
  try {
    const { token } = pairNew('Idem');
    const send = (text) => call(base, 'POST', '/api/companion/reports', { token, body: { workspaceId: 'ws-1', text, idempotencyKey: 'draft-1' } });
    const first = await send('same text');
    assert.equal(first.status, 200);
    const replay = await send('same text');
    assert.equal(replay.status, 200);
    assert.equal(replay.json.todoId, first.json.todoId);
    assert.equal(replay.json.replayed, true);
    const conflict = await send('different text');
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'CONFLICT');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('report retention is per device: other devices never evict ownership', () => {
  const a = pairNew('A');
  const b = pairNew('B');
  devices.recordCompanionReport({ todoId: 'keep-me', workspaceId: 'w', homeFolder: '/w', deviceId: a.device.id });
  for (let i = 0; i < devices.COMPANION_MAX_REPORTS_PER_DEVICE + 5; i += 1) {
    devices.recordCompanionReport({ todoId: `b-${i}`, workspaceId: 'w', homeFolder: '/w', deviceId: b.device.id });
  }
  assert.ok(devices.findCompanionReport('keep-me', a.device.id));
  assert.equal(devices.findCompanionReport('b-0', b.device.id), null);
  assert.ok(devices.findCompanionReport(`b-${devices.COMPANION_MAX_REPORTS_PER_DEVICE + 4}`, b.device.id));
});

test('pairing limiter drops expired keys and stays bounded', () => {
  const t0 = Date.parse('2026-12-03T10:00:00Z');
  for (let i = 0; i < 2000; i += 1) routes.__companionOverLimitForTest(`pair:10.0.${i}`, 10, t0);
  assert.equal(routes.__companionRateLimitKeyCountForTest(), 2000);
  // Still inside the window: the map is full, so the oldest keys make room.
  routes.__companionOverLimitForTest('pair:new-1', 10, t0 + 1000);
  assert.ok(routes.__companionRateLimitKeyCountForTest() <= 2000);
  // After the window every old key has expired.
  routes.__companionOverLimitForTest('pair:new-2', 10, t0 + 61_000);
  routes.__companionOverLimitForTest('pair:new-3', 10, t0 + 61_000);
  assert.ok(routes.__companionRateLimitKeyCountForTest() <= 2000);
  for (let i = 0; i < 2000; i += 1) routes.__companionOverLimitForTest(`pair:x.${i}`, 10, t0 + 200_000);
  routes.__companionOverLimitForTest('pair:last', 10, t0 + 300_000);
  assert.equal(routes.__companionRateLimitKeyCountForTest(), 1);
  // The limit itself still applies.
  for (let i = 0; i < 10; i += 1) assert.equal(routes.__companionOverLimitForTest('pair:burst', 10, t0 + 300_000), false);
  assert.equal(routes.__companionOverLimitForTest('pair:burst', 10, t0 + 300_000), true);
});


test('revocation removes reports and context, keeps a bounded newest history', () => {
  const active = pairNew('Active');
  devices.recordCompanionReport({ todoId: 'active-report', deviceId: active.device.id });
  const ids = [];
  for (let i = 0; i < devices.COMPANION_MAX_REVOKED_DEVICES + 3; i += 1) {
    const { device } = pairNew();
    ids.push(device.id);
    contexts.setCompanionContext(device.id, { screen: 'Cart' });
    devices.recordCompanionReport({ todoId: `report-${i}`, deviceId: device.id });
    devices.revokeCompanionDevice(device.id, { now: Date.now() + i });
    assert.equal(contexts.getCompanionContext(device.id), null);
    assert.equal(devices.findCompanionReport(`report-${i}`, device.id), null);
    devices.revokeCompanionDevice(device.id);
  }
  const rows = devices.listCompanionDevices();
  assert.equal(rows.filter((row) => row.revoked).length, devices.COMPANION_MAX_REVOKED_DEVICES);
  assert.ok(!rows.some((row) => row.id === ids[0]));
  assert.ok(rows.some((row) => row.id === ids.at(-1)));
  assert.ok(devices.findCompanionReport('active-report', active.device.id));
});

test('routes return fixed errors without exception details', async () => {
  const { server, base } = await startApp({ resolveTodoHome: () => {
    throw Object.assign(new Error('private/path/secret'), { status: 400, code: 'VALIDATION' });
  } });
  try {
    const { token } = pairNew();
    const result = await call(base, 'POST', '/api/companion/reports', {
      token, body: { workspaceId: 'ws-1', text: 'Example' },
    });
    assert.equal(result.status, 400);
    assert.equal(result.json.error, 'Invalid request');
    assert.ok(!JSON.stringify(result.json).includes('secret'));
  } finally { server.close(); }
});

test('only the owner decides which Claude accounts an assistant phone may use', async () => {
  const { auth, server, base } = await startRealChainApp(tempDir);
  try {
    const owner = auth.createSession();
    const headers = { cookie: `${auth.AUTH_COOKIE_NAME}=${owner}`, [auth.AUTH_CSRF_HEADER]: auth.getCsrfTokenForSessionToken(owner) };
    const send = async (method, url, body, extra = headers) => {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json', ...extra }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json().catch(() => ({})) };
    };
    for (const profileIds of [undefined, [], 'x', [1], ['profile:unknown']]) {
      assert.notEqual((await send('POST', '/api/companion/pairing-codes', { purpose: 'assistant', profileIds })).status, 200);
    }
    const { body: { code } } = await send('POST', '/api/companion/pairing-codes', { purpose: 'assistant', profileIds: [''] });
    const { body: { token, device } } = await send('POST', '/api/companion/pair', { code, name: 'Crejt AI' }, {});
    assert.deepEqual(device.accounts, ['']);
    const url = `/api/companion/devices/${device.id}/accounts`;
    assert.equal((await send('PUT', url, { profileIds: [''] }, { authorization: `Bearer ${token}` })).status, 403);
    assert.notEqual((await send('PUT', url, { profileIds: [] })).status, 200);
    assert.notEqual((await send('PUT', url, { profileIds: ['', 'profile:unknown'] })).status, 200);
    assert.deepEqual((await send('PUT', url, { profileIds: ['', ''] })).body.device.accounts, ['']);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
