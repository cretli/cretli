import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { attachWebSocketHandlers } from '../lib/ws/ws-router.ts';
import { createChromeExtStore, INSTANCE_OWNER_ID } from '../lib/browser/chrome-ext-store.js';
import { createCretliExtensionBridge } from '../lib/browser/cretli-extension-bridge.js';
import {
  createChromeExtLoopbackHandler,
  createChromeExtLoopbackUpgradeHandler,
  isLoopbackRemoteAddress,
  resolveChromeExtWsPort,
  startChromeExtLoopbackListener,
} from '../lib/chrome-ext-loopback-listener.js';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

async function createLoopbackFixture({ ipv6 = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-ext-loopback-'));
  const extDir = path.join(root, 'extensions');
  fs.mkdirSync(extDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'secret.txt'), 'top-secret');
  fs.writeFileSync(
    path.join(extDir, 'cretli-chrome-update.json'),
    JSON.stringify({ version: '0.2.3', downloadPath: '/extensions/cretli-chrome-0.2.3.zip', sha256: 'a'.repeat(64) }),
  );
  fs.writeFileSync(path.join(extDir, 'cretli-chrome-0.2.3.zip'), Buffer.from('PK\x03\x04zip-v023'));
  fs.writeFileSync(path.join(extDir, 'cretli-chrome.zip'), Buffer.from('PK\x03\x04zip-latest'));
  fs.writeFileSync(path.join(extDir, 'other.zip'), Buffer.from('not-allowed'));

  const store = createChromeExtStore({ dir: path.join(root, 'chrome-ext') });
  const bridge = createCretliExtensionBridge({ store, authTimeoutMs: 500 });
  const wss = new WebSocketServer({ noServer: true });
  attachWebSocketHandlers(wss, {
    useHttps: true,
    chromeExtBridge: bridge,
    dataDir: path.join(root, 'data'),
    frontHotFallbackEnabled: false,
    widgetChatAccessScope: () => false,
    workspaceDirForAgent: () => root,
    agentCmd: '',
    agentModel: '',
    getCurrentCwd: () => root,
    getCurrentWorkspaceFile: () => null,
    isSessionSyncEnabled: () => false,
    terminalSessions: new Map(),
    agentSessions: new Map(),
    taskRuns: new Map(),
    devBuildRunId: 'test',
    getLastTerminalSessionId: () => null,
    setLastTerminalSessionId: () => {},
    randomSessionId: () => 'sid',
    buildInteractivePtyEnv: () => ({}),
    loadCurrentTasks: () => null,
    buildTaskRunScopeSnapshot: () => ({ workspaceFile: '', cwd: root }),
    isTaskRunInScope: () => false,
  });

  const handle = startChromeExtLoopbackListener({
    wss,
    mainPort: 3011,
    port: 0,
    extensionsDir: extDir,
    ipv6,
  });
  const ready = await handle.ready;
  assert.equal(ready.listening, true);
  assert.ok(ready.port > 0);

  let closed = false;
  return {
    root,
    extDir,
    store,
    bridge,
    wss,
    handle,
    port: ready.port,
    baseUrl: `http://127.0.0.1:${ready.port}`,
    wsUrl: `ws://127.0.0.1:${ready.port}/ws-chrome-ext`,
    async close() {
      if (closed) return;
      closed = true;
      for (const client of wss.clients) client.terminate();
      await handle.close();
      await new Promise((resolve) => wss.close(resolve));
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function rawUpgrade(port, reqPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${reqPath} HTTP/1.1\r\n`
        + `Host: 127.0.0.1:${port}\r\n`
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\n`
        + 'Sec-WebSocket-Version: 13\r\n'
        + `Origin: chrome-extension://${EXT_ID}\r\n\r\n`,
      );
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('close', () => resolve(data));
    socket.on('error', (err) => {
      if (data) resolve(data);
      else reject(err);
    });
  });
}

test('resolveChromeExtWsPort defaults to mainPort + 1 and respects 0/off/invalid', () => {
  assert.equal(resolveChromeExtWsPort(3011, {}), 3012);
  assert.equal(resolveChromeExtWsPort(4000, { CRETLI_CHROME_EXT_WS_PORT: '' }), 4001);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: '3999' }), 3999);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: 'off' }), null);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: 'OFF' }), null);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: '0' }), null);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: 'not-a-port' }), null);
  assert.equal(resolveChromeExtWsPort(3011, { CRETLI_CHROME_EXT_WS_PORT: '70000' }), null);
});

test('isLoopbackRemoteAddress accepts only IPv4/IPv6 loopback peers', () => {
  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::1'), true);
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('192.168.1.20'), false);
  assert.equal(isLoopbackRemoteAddress('::ffff:192.168.1.20'), false);
  assert.equal(isLoopbackRemoteAddress('10.0.0.1'), false);
  assert.equal(isLoopbackRemoteAddress(''), false);
});

test('binds strictly to 127.0.0.1 loopback address', async () => {
  const fx = await createLoopbackFixture();
  try {
    const addr = fx.handle.server.address();
    assert.equal(typeof addr, 'object');
    assert.equal(addr.address, '127.0.0.1');
    assert.equal(fx.handle.getPort(), addr.port);
  } finally {
    await fx.close();
  }
});

test('HTTP allow-list: /api/health returns only {ok:true}, / redirects 302, everything else 404 without cookies', async () => {
  const fx = await createLoopbackFixture();
  try {
    const health = await fetch(`${fx.baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('set-cookie'), null);
    assert.deepEqual(await health.json(), { ok: true });

    const healthHead = await fetch(`${fx.baseUrl}/api/health`, { method: 'HEAD' });
    assert.equal(healthHead.status, 200);
    assert.equal(await healthHead.text(), '');

    const rootRes = await fetch(`${fx.baseUrl}/`, { redirect: 'manual' });
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get('location'), 'https://127.0.0.1:3011/');
    assert.equal(rootRes.headers.get('set-cookie'), null);

    // Spoofed Host header falls back to localhost (no open redirect).
    const spoofed = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port: fx.port,
        path: '/',
        headers: { Host: 'evil.example:3012' },
      }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, location: res.headers.location });
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(spoofed.status, 302);
    assert.equal(spoofed.location, 'https://localhost:3011/');

    for (const [method, p] of [
      ['GET', '/api/settings'],
      ['GET', '/login'],
      ['GET', '/index.html'],
      ['GET', '/extensions/'],
      ['GET', '/extensions/other.zip'],
      ['POST', '/api/health'],
    ]) {
      const res = await fetch(`${fx.baseUrl}${p}`, { method, redirect: 'manual' });
      assert.equal(res.status, 404, `${method} ${p} should be 404`);
      assert.equal(res.headers.get('set-cookie'), null);
    }
  } finally {
    await fx.close();
  }
});

test('serves update feed and extension ZIPs, rejects path traversal with 404', async () => {
  const fx = await createLoopbackFixture();
  try {
    const feed = await fetch(`${fx.baseUrl}/extensions/cretli-chrome-update.json`);
    assert.equal(feed.status, 200);
    const json = await feed.json();
    assert.equal(json.version, '0.2.3');

    const versioned = await fetch(`${fx.baseUrl}/extensions/cretli-chrome-0.2.3.zip`);
    assert.equal(versioned.status, 200);
    assert.match(versioned.headers.get('content-type') || '', /application\/zip/);
    assert.ok(Buffer.from(await versioned.arrayBuffer()).toString().includes('zip-v023'));

    const latest = await fetch(`${fx.baseUrl}/extensions/cretli-chrome.zip`);
    assert.equal(latest.status, 200);
    assert.ok(Buffer.from(await latest.arrayBuffer()).toString().includes('zip-latest'));

    for (const traversal of [
      '/extensions/../secret.txt',
      '/extensions/%2e%2e/secret.txt',
      '/extensions/..%2fsecret.txt',
      '/extensions/cretli-chrome-0.2.3.zip/../../secret.txt',
    ]) {
      const status = await new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: fx.port, path: traversal }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(status, 404, `traversal ${traversal} must return 404`);
    }
  } finally {
    await fx.close();
  }
});

test('non-chrome-ext WebSocket upgrades receive 404 and are destroyed', async () => {
  const fx = await createLoopbackFixture();
  try {
    for (const wsPath of ['/ws', '/ws-agent-sdk', '/ws-browser', '/ws-page-bridge', '/prefix/ws-chrome-ext']) {
      const response = await rawUpgrade(fx.port, wsPath);
      assert.match(response, /^HTTP\/1\.1 404 Not Found/, `upgrade to ${wsPath} must return 404`);
    }
  } finally {
    await fx.close();
  }
});

test('defense in depth rejects non-loopback remote addresses on HTTP and WS upgrade', () => {
  const httpHandler = createChromeExtLoopbackHandler({ mainPort: 3011, extensionsDir: os.tmpdir() });
  let status = 0;
  let destroyed = false;
  httpHandler(
    /** @type {any} */ ({ method: 'GET', url: '/api/health', headers: {}, socket: { remoteAddress: '192.168.1.99', destroy() { destroyed = true; } } }),
    /** @type {any} */ ({ headersSent: false, writeHead(code) { status = code; }, end() {} }),
  );
  assert.equal(status, 403);
  assert.equal(destroyed, true);

  let upgradeBuf = '';
  let upgradeDestroyed = false;
  const upgradeHandler = createChromeExtLoopbackUpgradeHandler({ wss: /** @type {any} */ ({ handleUpgrade() { throw new Error('must not upgrade'); } }) });
  upgradeHandler(
    /** @type {any} */ ({ url: '/ws-chrome-ext', headers: {} }),
    /** @type {any} */ ({ remoteAddress: '10.0.0.5', write(chunk) { upgradeBuf += chunk; }, destroy() { upgradeDestroyed = true; } }),
    Buffer.alloc(0),
  );
  assert.match(upgradeBuf, /^HTTP\/1\.1 403 Forbidden/);
  assert.equal(upgradeDestroyed, true);
});

test('pair and auth succeed over ws://127.0.0.1:<listener>, while bad origin and widget protocol are rejected with 4403', async () => {
  const fx = await createLoopbackFixture();
  try {
    // 1. Bad origin -> 4403
    const badOrigin = new WebSocket(fx.wsUrl, { origin: 'https://evil.example' });
    const badOriginClose = await new Promise((resolve) => badOrigin.once('close', (code) => resolve(code)));
    assert.equal(badOriginClose, 4403);

    // 2. Widget protocol -> 4403
    const widgetWs = new WebSocket(fx.wsUrl, ['cretli-widget'], { origin: `chrome-extension://${EXT_ID}` });
    const widgetClose = await new Promise((resolve) => widgetWs.once('close', (code) => resolve(code)));
    assert.equal(widgetClose, 4403);

    // 3. Pair over ws://127.0.0.1:<listener>
    const { code } = fx.store.createPairingCode(INSTANCE_OWNER_ID);
    const pairWs = new WebSocket(fx.wsUrl, { origin: `chrome-extension://${EXT_ID}` });
    const pairedMessages = [];
    await new Promise((resolve, reject) => {
      pairWs.once('error', reject);
      pairWs.once('open', () => {
        pairWs.send(JSON.stringify({ type: 'pair', code, extensionId: EXT_ID, label: 'Chrome' }));
      });
      pairWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        pairedMessages.push(msg);
        if (msg.type === 'authed') resolve();
      });
    });
    const paired = pairedMessages.find((m) => m.type === 'paired');
    assert.ok(paired?.installId);
    assert.ok(paired?.token);
    pairWs.close();
    await new Promise((resolve) => pairWs.once('close', resolve));

    // 4. Re-authenticate with saved token over ws://
    const authWs = new WebSocket(fx.wsUrl, { origin: `chrome-extension://${EXT_ID}` });
    const authed = await new Promise((resolve, reject) => {
      authWs.once('error', reject);
      authWs.once('open', () => {
        authWs.send(JSON.stringify({ type: 'auth', installId: paired.installId, token: paired.token }));
      });
      authWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'authed') resolve(msg);
      });
    });
    assert.equal(authed.type, 'authed');
    assert.equal(fx.bridge.status(INSTANCE_OWNER_ID).connected, true);
    authWs.close();
    await new Promise((resolve) => authWs.once('close', resolve));
  } finally {
    await fx.close();
  }
});

test('CRETLI_CHROME_EXT_WS_PORT=off disables the listener without binding any socket', async () => {
  const wss = new WebSocketServer({ noServer: true });
  const handle = startChromeExtLoopbackListener({
    wss,
    mainPort: 3011,
    extensionsDir: os.tmpdir(),
    env: { CRETLI_CHROME_EXT_WS_PORT: 'off' },
  });
  const ready = await handle.ready;
  assert.equal(handle.enabled, false);
  assert.equal(handle.server, null);
  assert.equal(ready.listening, false);
  assert.equal(handle.getPort(), null);
  await handle.close();
  await new Promise((resolve) => wss.close(resolve));
});

test('busy port logs a warning and does not crash startup', async () => {
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const busyPort = /** @type {import('node:net').AddressInfo} */ (blocker.address()).port;
  const wss = new WebSocketServer({ noServer: true });
  const warnings = [];
  try {
    const handle = startChromeExtLoopbackListener({
      wss,
      mainPort: 3011,
      port: busyPort,
      extensionsDir: os.tmpdir(),
      ipv6: false,
      onWarn: (msg) => warnings.push(msg),
    });
    const ready = await handle.ready;
    assert.equal(ready.listening, false);
    assert.equal(handle.getPort(), null);
    assert.ok(warnings.some((w) => /EADDRINUSE|failed/.test(w)));
    await handle.close();
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    await new Promise((resolve) => wss.close(resolve));
  }
});

function canBindIpv6Loopback() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => {
      probe.close(() => resolve(true));
    });
  });
}

function waitForServerListening(server) {
  if (server.listening) return Promise.resolve({ ok: true });
  return new Promise((resolve) => {
    const onListening = () => {
      server.off('error', onError);
      resolve({ ok: true });
    };
    const onError = (err) => {
      server.off('listening', onListening);
      resolve({ ok: false, error: err });
    };
    server.once('listening', onListening);
    server.once('error', onError);
  });
}

async function assertPortCanBind(host, port) {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(port, host, resolve);
  });
  await new Promise((resolve) => srv.close(resolve));
}

test('IPv6 loopback forwards ::1 connections to httpServer and close() releases both 127.0.0.1 and ::1', async (t) => {
  if (!(await canBindIpv6Loopback())) {
    t.skip('IPv6 loopback (::1) unavailable');
    return;
  }

  const fx = await createLoopbackFixture({ ipv6: true });
  try {
    const ipv6Server = fx.handle.ipv6Server;
    assert.ok(ipv6Server, 'expected ipv6Server to be created when ipv6 is enabled');

    const bound = await waitForServerListening(ipv6Server);
    if (!bound.ok) {
      if (['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(bound.error?.code)) {
        t.skip(`IPv6 loopback bind unavailable: ${bound.error.code}`);
        return;
      }
      throw bound.error;
    }

    const res = await fetch(`http://[::1]:${fx.port}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });

    await fx.close();

    await assertPortCanBind('127.0.0.1', fx.port);
    await assertPortCanBind('::1', fx.port);
  } finally {
    await fx.close();
  }
});
