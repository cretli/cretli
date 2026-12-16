import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import {
  APP_PROXY_LAUNCH_PARAM,
  APP_PROXY_LAUNCH_TTL_MS,
  buildAppProxyCsp,
  createAppProxy,
  installWidgetProxyUpgrade,
  normalizeProxyPath,
  registerAppProxyRoutes,
  resolveAppEmbedTrust,
  rewriteProxyLocation,
} from '../lib/chat-widgets/app-proxy.js';

const CHAT = 'chat-proxy-1';
const OTHER_CHAT = 'chat-proxy-2';
const SECRET_COOKIE = 'cretli_session=super-secret-session-value';
const SECRET_AUTH = 'Bearer super-secret-bearer';

/** @param {http.Server} server */
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(/** @type {any} */ (server.address()).port)));
}

/** @param {http.Server} server */
function close(server) {
  return new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve(undefined)); });
}

/**
 * Raw HTTP request (no URL normalisation by a client library).
 * @param {number} port
 * @param {string} path
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [init]
 * @returns {Promise<{ status: number, headers: http.IncomingHttpHeaders, body: string } | { error: string }>}
 */
function request(port, path, init = {}) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: init.method || 'GET', headers: init.headers || {} }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: Number(res.statusCode), headers: res.headers, body }));
      res.on('error', (err) => resolve({ error: String(err.code || err.message) }));
    });
    req.on('error', (err) => resolve({ error: String(/** @type {any} */ (err).code || err.message) }));
    if (init.body) req.write(init.body);
    req.end();
  });
}

/**
 * Loads a launch URL like the iframe does: the activating request answers a redirect to the clean
 * URL (the launch token never reappears), which is then followed.
 * @param {number} port
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string }} [init]
 */
async function load(port, url, init = {}) {
  const first = /** @type {any} */ (await request(port, url, init));
  if (first.status !== 302) return first;
  assert.ok(!String(first.headers.location).includes(APP_PROXY_LAUNCH_PARAM), 'the redirect drops the launch token');
  return /** @type {any} */ (await request(port, first.headers.location, init));
}

describe('app widget proxy', () => {
  /** @type {http.Server} */ let upstream;
  /** @type {WebSocketServer} */ let upstreamWs;
  /** @type {number} */ let appPort;
  /** @type {number} */ let otherPort;
  /** @type {http.Server} */ let other;
  /** @type {http.Server} */ let cretli;
  /** @type {number} */ let cretliPort;
  /** @type {any[]} */ let seen;
  /** @type {any[]} */ let audits;
  /** @type {Record<string, any>} */ let definition;
  let clock = 1_000_000;
  let limits = { maxActivePerChat: 2, maxHtmlBytes: 4096 };
  /** @type {Record<string, string>} */ let appStatus;
  /** @type {ReturnType<typeof createAppProxy>} */ let proxy;
  /** @type {Map<string, Record<string, any>>} */ let widgets;
  const otherUpgrades = [];

  before(async () => {
    seen = [];
    upstream = http.createServer((req, res) => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, remote: req.socket.remoteAddress });
      if (req.url === '/redirect-out') { res.writeHead(302, { Location: 'http://evil.example/steal' }); return res.end(); }
      if (req.url === '/redirect-relative') { res.writeHead(302, { Location: 'next?x=1' }); return res.end(); }
      if (req.url === '/redirect-protocol-relative') { res.writeHead(302, { Location: '//evil.example/x' }); return res.end(); }
      if (req.url === '/redirect-loopback') { res.writeHead(302, { Location: `http://localhost:${appPort}/home` }); return res.end(); }
      if (req.url === '/big') { res.writeHead(200, { 'Content-Length': '9000' }); return res.end('x'.repeat(9000)); }
      if (req.url === '/big-chunked') { res.writeHead(200); for (let i = 0; i < 10; i += 1) res.write('y'.repeat(1000)); return res.end(); }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(`posted:${body}`); });
        return undefined;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html',
        'Set-Cookie': 'cretli_session=overwritten; Path=/',
        'Clear-Site-Data': '"cookies"',
        'Content-Security-Policy': "default-src *",
        'X-Frame-Options': 'ALLOWALL',
        'Access-Control-Allow-Origin': 'https://app-chosen.example',
        'Access-Control-Allow-Credentials': 'true',
        'Access-Control-Allow-Headers': 'X-App-Only',
        'X-App': 'kept',
      });
      return res.end(`<p>app ${req.url}</p>`);
    });
    upstreamWs = new WebSocketServer({ noServer: true });
    upstream.on('upgrade', (req, socket, head) => {
      // An upgraded socket is detached from the server: read it so the peer's close is noticed.
      socket.on('error', () => {});
      socket.on('end', () => socket.destroy());
      socket.resume();
      seen.push({ url: req.url, upgrade: true, headers: req.headers });
      // Accepts the TCP connection and never answers the handshake.
      if (String(req.url).startsWith('/ws-silent')) return undefined;
      upstreamWs.handleUpgrade(req, socket, head, (ws) => ws.on('message', (data) => ws.send(`echo:${data}`)));
    });
    upstreamWs.on('headers', (headers) => { headers.push('Set-Cookie: cretli_session=ws-overwrite'); });
    appPort = /** @type {number} */ (await listen(upstream));
    other = http.createServer((req, res) => { seen.push({ foreign: true, url: req.url }); res.end('foreign'); });
    otherPort = /** @type {number} */ (await listen(other));

    const app = express();
    app.use((req, res, next) => {
      if (req.method === 'GET' || req.method === 'HEAD' || String(req.originalUrl).startsWith('/widget-proxy/')) return next();
      return express.json()(req, res, next);
    });
    widgets = new Map();
    proxy = createAppProxy({
      loadApp: (dir, appId) => (dir === '/ws' && appId === 'calc' ? structuredClone(definition) : null),
      getLimits: () => limits,
      audit: (entry) => audits.push(entry),
      isWidgetLive: (chatId, widgetId) => widgets.get(widgetId)?.state === 'live' && widgets.get(widgetId)?.chatId === chatId,
      now: () => clock,
      handshakeTimeoutMs: 300,
      sweepIntervalMs: 20,
    });
    registerAppProxyRoutes(app, {
      proxy,
      store: { get: (id, chatId) => { const w = widgets.get(id); return w && (!chatId || w.chatId === chatId) ? w : null; } },
      verifySession: (req, owner) => req.get('x-cretli-widget-token') === `token-${owner.chatId}-${owner.widgetId}`,
      resolveWorkspaceDir: async () => '/ws',
      loadApp: (dir, appId) => (appId === 'calc' ? structuredClone(definition) : null),
      getAppStatus: async (_dir, appId) => ({ id: appId, status: appStatus[appId] || 'stopped', external: false }),
    });
    cretli = http.createServer(app);
    // Stands in for the Cretli `ws` server: every non-proxy upgrade must still reach it.
    cretli.on('upgrade', (req, socket) => { otherUpgrades.push(req.url); socket.end('HTTP/1.1 101 Switching Protocols\r\n\r\n'); socket.destroy(); });
    installWidgetProxyUpgrade(cretli, () => proxy);
    cretliPort = /** @type {number} */ (await listen(cretli));
  });

  after(async () => {
    proxy.dispose();
    assert.equal(proxy.list().length, 0, 'dispose clears every instance');
    upstreamWs.close();
    await close(cretli);
    await close(upstream);
    await close(other);
  });

  beforeEach(() => {
    audits = [];
    seen = [];
    clock += 10 * 60 * 60_000;
    limits = { maxActivePerChat: 2, maxHtmlBytes: 4096 };
    definition = { id: 'calc', ports: [{ port: appPort, role: 'http' }, { port: otherPort, role: 'api' }], widget: { port: appPort, path: '/widget?embed=1', title: 'Calc' } };
    appStatus = { calc: 'running' };
    widgets.clear();
    widgets.set('w1', { id: 'w1', chatId: CHAT, type: 'app', state: 'live', props: { app_id: 'calc', view: 'embed' } });
    widgets.set('w2', { id: 'w2', chatId: CHAT, type: 'app', state: 'live', props: { app_id: 'calc', view: 'embed' } });
    widgets.set('w3', { id: 'w3', chatId: CHAT, type: 'app', state: 'live', props: { app_id: 'calc', view: 'embed' } });
    widgets.set('wx', { id: 'wx', chatId: OTHER_CHAT, type: 'app', state: 'live', props: { app_id: 'calc', view: 'embed' } });
    widgets.set('ws', { id: 'ws', chatId: CHAT, type: 'app', state: 'live', props: { app_id: 'calc', view: 'status' } });
  });

  /** @param {string} widgetId @param {string} [chatId] @param {Record<string, unknown>} [body] */
  async function openViaRoute(widgetId, chatId = CHAT, body = {}) {
    const res = await request(cretliPort, `/api/chat-widgets/${widgetId}/app-proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Cretli-Widget-Token': `token-${chatId}-${widgetId}` },
      body: JSON.stringify({ chatId, ...body }),
    });
    assert.ok(!('error' in res), 'route answered');
    return { status: /** @type {any} */ (res).status, body: JSON.parse(/** @type {any} */ (res).body) };
  }

  it('serves the app through a one-time launch and strips Cretli credentials and origin-wide headers', async () => {
    const opened = await openViaRoute('w1');
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const url = String(opened.body.url);
    assert.match(url, new RegExp(`^/widget-proxy/[A-Za-z0-9_-]{43}/widget\\?embed=1&${APP_PROXY_LAUNCH_PARAM}=[A-Za-z0-9_-]{43}$`));
    assert.equal(opened.body.title, 'Calc');

    const activation = /** @type {any} */ (await request(cretliPort, url));
    assert.equal(activation.status, 302, 'the activating request redirects to the URL without the token');
    assert.equal(activation.headers.location, `${url.split('?')[0]}?embed=1`);
    assert.equal(seen.length, 0, 'the activation never reaches the app');
    assert.equal(/** @type {any} */ (await request(cretliPort, url)).status, 401, 'a used launch token never works again');
    const first = /** @type {any} */ (await request(cretliPort, activation.headers.location, {
      headers: { Cookie: SECRET_COOKIE, Authorization: SECRET_AUTH, 'X-Cretli-Csrf': 'csrf-secret', 'X-Cretli-Widget-Token': 'tok', Origin: 'null', Referer: `http://x${url}`, 'X-Forwarded-Host': 'evil.example', Connection: 'keep-alive, X-Hop', 'X-Hop': 'drop-me' },
    }));
    assert.equal(first.status, 200);
    assert.equal(first.body, '<p>app /widget?embed=1</p>', 'the launch token never reaches the app');
    const hit = seen.at(-1);
    for (const name of ['cookie', 'authorization', 'x-cretli-csrf', 'x-cretli-widget-token', 'origin', 'referer', 'x-forwarded-host', 'x-hop']) {
      assert.equal(hit.headers[name], undefined, `${name} must not reach the app`);
    }
    assert.equal(hit.headers.host, `127.0.0.1:${appPort}`);
    assert.equal(hit.remote, '127.0.0.1');
    // Origin-wide headers of the app never reach the browser.
    for (const name of ['set-cookie', 'clear-site-data', 'x-frame-options']) {
      assert.equal(first.headers[name], undefined, `${name} must be stripped`);
    }
    assert.equal(first.headers['x-app'], 'kept');
    const csp = String(first.headers['content-security-policy']);
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /sandbox allow-scripts allow-forms/);
    assert.match(csp, new RegExp(`frame-ancestors http://127\\.0\\.0\\.1:${cretliPort}`));
    assert.doesNotMatch(csp, /default-src \*/);
    assert.equal(first.headers['cache-control'], 'no-store');

    // After activation the instance path itself is the capability (relative assets, navigation).
    const instancePath = url.split('?')[0].replace(/\/widget$/, '');
    const asset = /** @type {any} */ (await request(cretliPort, `${instancePath}/app.js?v=2`));
    assert.equal(asset.status, 200);
    assert.equal(seen.at(-1).url, '/app.js?v=2');
    const posted = /** @type {any} */ (await request(cretliPort, `${instancePath}/form`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'value=42' }));
    assert.equal(posted.body, 'posted:value=42');
  });

  it('answers 401 for an unknown, expired, used or foreign launch token', async () => {
    const a = (await openViaRoute('w1')).body.url;
    const b = (await openViaRoute('w2')).body.url;
    const [aPath, aQuery] = a.split('?');
    const [bPath] = b.split('?');
    // Foreign: instance B with A's launch token.
    const foreign = /** @type {any} */ (await request(cretliPort, `${bPath}?${aQuery}`));
    assert.equal(foreign.status, 401);
    // No token, wrong token, unknown instance.
    assert.equal(/** @type {any} */ (await request(cretliPort, bPath)).status, 401);
    assert.equal(/** @type {any} */ (await request(cretliPort, `${bPath}?${APP_PROXY_LAUNCH_PARAM}=${'A'.repeat(43)}`)).status, 401);
    assert.equal(/** @type {any} */ (await request(cretliPort, `/widget-proxy/${'B'.repeat(43)}/widget?${aQuery}`)).status, 401);
    assert.equal(/** @type {any} */ (await request(cretliPort, '/widget-proxy/short/x')).status, 401);
    // Expired launch.
    clock += APP_PROXY_LAUNCH_TTL_MS + 1;
    assert.equal(/** @type {any} */ (await request(cretliPort, a)).status, 401);
    // The expired instance is gone even with its own token.
    assert.equal(/** @type {any} */ (await request(cretliPort, `${aPath}?${aQuery}`)).status, 401);
    assert.equal(seen.length, 0, 'nothing reached the app');
    assert.ok(audits.length >= 5, 'denials are audited');
    const text = JSON.stringify(audits);
    assert.doesNotMatch(text, new RegExp(aQuery.split('=')[1]), 'audit holds no token');
    assert.ok(audits.every((entry) => entry.outcome === 'refused' && entry.code === 'widget_proxy_token_invalid'));
  });

  it('closes an idle instance and one whose widget left live', async () => {
    const url = (await openViaRoute('w1')).body.url;
    assert.equal(/** @type {any} */ (await load(cretliPort, url)).status, 200);
    const base = url.split('?')[0];
    widgets.get('w1').state = 'done';
    clock += 10_000;
    assert.equal(/** @type {any} */ (await request(cretliPort, base)).status, 401);
    const second = (await openViaRoute('w2')).body.url;
    assert.equal(/** @type {any} */ (await load(cretliPort, second)).status, 200);
    clock += 31 * 60_000;
    assert.equal(/** @type {any} */ (await request(cretliPort, second.split('?')[0])).status, 401);
  });

  it('refuses a foreign port with 403: another port, a non-http port and a definition that changed', async () => {
    const asked = await openViaRoute('w1', CHAT, { port: otherPort });
    assert.equal(asked.status, 403);
    assert.equal(asked.body.code, 'widget_proxy_port_forbidden');
    definition.widget.port = otherPort; // role api, not http
    const notHttp = await openViaRoute('w1');
    assert.equal(notHttp.status, 403);
    definition.widget.port = appPort;
    const url = (await openViaRoute('w1')).body.url;
    // The definition changes while the frame is open: the port no longer is the widget port.
    definition.ports = [{ port: appPort, role: 'other' }];
    const res = /** @type {any} */ (await request(cretliPort, url));
    assert.equal(res.status, 403);
    assert.ok(!seen.some((row) => row.foreign), 'the foreign port was never contacted');
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_port_forbidden'));
  });

  it('only ever talks to the loopback listener of the widget port', async () => {
    const url = (await openViaRoute('w1')).body.url;
    const res = /** @type {any} */ (await load(cretliPort, url, { headers: { Host: `evil.example:${otherPort}`, 'X-Forwarded-For': '10.0.0.1' } }));
    assert.equal(res.status, 200);
    const hit = seen.at(-1);
    assert.equal(hit.remote, '127.0.0.1');
    assert.equal(hit.headers.host, `127.0.0.1:${appPort}`);
    assert.equal(hit.headers['x-forwarded-for'], undefined);
    assert.ok(!seen.some((row) => row.foreign));
  });

  it('refuses traversal and encoded separators and rewrites or blocks redirects', async () => {
    const url = (await openViaRoute('w1')).body.url;
    assert.equal(/** @type {any} */ (await load(cretliPort, url)).status, 200);
    const base = url.split('?')[0].replace(/\/widget$/, '');
    for (const bad of ['/a/../b', '/a/%2e%2e/b', '/a/%2E%2e/b', '/a%2fb', '/a%5cb', '/%00', '//evil.example/x', '/./x']) {
      const res = /** @type {any} */ (await request(cretliPort, `${base}${bad}`));
      assert.equal(res.status, 400, bad);
    }
    const out = /** @type {any} */ (await request(cretliPort, `${base}/redirect-out`));
    assert.equal(out.status, 502);
    assert.equal(out.headers.location, undefined);
    assert.equal(/** @type {any} */ (await request(cretliPort, `${base}/redirect-protocol-relative`)).status, 502);
    const relative = /** @type {any} */ (await request(cretliPort, `${base}/redirect-relative`));
    assert.equal(relative.status, 302);
    assert.equal(relative.headers.location, `${base}/next?x=1`);
    const loopback = /** @type {any} */ (await request(cretliPort, `${base}/redirect-loopback`));
    assert.equal(loopback.headers.location, `${base}/home`);
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_redirect_blocked'));
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_path_invalid'));
  });

  it('caps the response size and the number of open instances per chat', async () => {
    limits = { maxActivePerChat: 2, maxHtmlBytes: 2048 };
    const url = (await openViaRoute('w1')).body.url;
    assert.equal(/** @type {any} */ (await load(cretliPort, url)).status, 200);
    const base = url.split('?')[0].replace(/\/widget$/, '');
    assert.equal(/** @type {any} */ (await request(cretliPort, `${base}/big`)).status, 413);
    const chunked = /** @type {any} */ (await request(cretliPort, `${base}/big-chunked`));
    assert.ok('error' in chunked || chunked.body.length <= 2048, 'a chunked body over the cap is cut off');
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_response_too_large'));

    assert.equal((await openViaRoute('w2')).status, 200);
    const third = await openViaRoute('w3');
    assert.equal(third.status, 429);
    assert.equal(third.body.code, 'too_many_active_widgets');
    // Reopening the same widget replaces its instance instead of counting twice.
    assert.equal((await openViaRoute('w2')).status, 200);
    // Another chat has its own budget.
    assert.equal((await openViaRoute('wx', OTHER_CHAT)).status, 200);
  });

  it('never starts the app and checks the session token and the widget kind', async () => {
    appStatus = { calc: 'stopped' };
    const stopped = await openViaRoute('w1');
    assert.equal(stopped.status, 409);
    assert.deepEqual([stopped.body.code, stopped.body.status, stopped.body.canStart], ['app_not_running', 'stopped', true]);
    appStatus = { calc: 'running' };
    const noToken = /** @type {any} */ (await request(cretliPort, '/api/chat-widgets/w1/app-proxy', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cretli-Widget-Token': `token-${OTHER_CHAT}-w1` }, body: JSON.stringify({ chatId: CHAT }),
    }));
    assert.equal(noToken.status, 403);
    const foreignChat = /** @type {any} */ (await request(cretliPort, '/api/chat-widgets/w1/app-proxy', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Cretli-Widget-Token': `token-${OTHER_CHAT}-w1` }, body: JSON.stringify({ chatId: OTHER_CHAT }),
    }));
    assert.equal(foreignChat.status, 404);
    assert.equal((await openViaRoute('ws')).status, 409, 'a status widget has no proxy');
    definition.widget = undefined;
    assert.equal((await openViaRoute('w1')).body.code, 'app_has_no_widget');
  });

  it('passes WebSocket traffic after the document load and refuses it before', async () => {
    const url = (await openViaRoute('w1')).body.url;
    const base = url.split('?')[0].replace(/\/widget$/, '');
    const refused = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws`);
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('open', () => resolve('open'));
      ws.on('error', () => {});
    });
    assert.equal(refused, 401, 'not activated yet');
    assert.equal(/** @type {any} */ (await load(cretliPort, url)).status, 200);
    const result = await new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws?room=1`, { headers: { Cookie: SECRET_COOKIE, Authorization: SECRET_AUTH } });
      /** @type {http.IncomingMessage | null} */
      let upgradeRes = null;
      ws.on('upgrade', (res) => { upgradeRes = res; });
      ws.on('open', () => ws.send('ping'));
      ws.on('message', (data) => { const text = String(data); ws.close(); resolve({ text, headers: upgradeRes?.headers }); });
      ws.on('error', reject);
    });
    assert.equal(/** @type {any} */ (result).text, 'echo:ping');
    assert.equal(/** @type {any} */ (result).headers['set-cookie'], undefined, 'the handshake cannot set Cretli cookies');
    const hit = seen.find((row) => row.upgrade);
    assert.equal(hit.url, '/ws?room=1');
    assert.equal(hit.headers.cookie, undefined);
    assert.equal(hit.headers.authorization, undefined);
    assert.equal(hit.headers.host, `127.0.0.1:${appPort}`);

    // Every other upgrade still reaches the Cretli WebSocket server.
    await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}/ws-agent-sdk`);
      ws.on('error', () => resolve(undefined));
      ws.on('close', () => resolve(undefined));
      ws.on('open', () => resolve(undefined));
    });
    assert.ok(otherUpgrades.includes('/ws-agent-sdk'));
  });

  it('rejects a replayed, foreign or wrong launch token after activation while the instance path keeps working', async () => {
    const a = (await openViaRoute('w1')).body.url;
    const b = (await openViaRoute('w2')).body.url;
    const [aPath, aQuery] = a.split('?');
    const bQuery = b.split('?')[1];
    assert.equal((await load(cretliPort, a)).status, 200);
    const base = aPath.replace(/\/widget$/, '');
    assert.equal((/** @type {any} */ (await request(cretliPort, a))).status, 401, 'used token');
    assert.equal((/** @type {any} */ (await request(cretliPort, `${aPath}?${bQuery}`))).status, 401, 'foreign token');
    assert.equal((/** @type {any} */ (await request(cretliPort, `${aPath}?${APP_PROXY_LAUNCH_PARAM}=${'Z'.repeat(43)}`))).status, 401, 'wrong token');
    assert.equal((/** @type {any} */ (await request(cretliPort, `${base}/app.js?x=1&${aQuery}`))).status, 401, 'a launch parameter on any path');
    assert.equal((/** @type {any} */ (await request(cretliPort, `${base}/app.js?${APP_PROXY_LAUNCH_PARAM}`))).status, 401, 'an empty launch parameter');
    // A launch token only activates through a navigation; another method never consumes it.
    assert.equal((/** @type {any} */ (await request(cretliPort, b, { method: 'POST', body: 'x' }))).status, 401);
    assert.equal((await load(cretliPort, b)).status, 200, 'B was not consumed by the POST');
    // The activated frame keeps working through the instance capability.
    assert.equal((/** @type {any} */ (await request(cretliPort, `${base}/app.js`))).status, 200);
    assert.equal((/** @type {any} */ (await request(cretliPort, aPath))).status, 200);
  });

  it('treats an encoded, uppercase-hex or duplicated launch parameter name as a launch parameter (HTTP and WebSocket)', async () => {
    const a = (await openViaRoute('w1')).body.url;
    const b = (await openViaRoute('w2')).body.url;
    const aPath = a.split('?')[0];
    const tokenOf = (/** @type {string} */ url) => url.split(`${APP_PROXY_LAUNCH_PARAM}=`).pop() || '';
    const usedToken = tokenOf(a);
    const foreignToken = tokenOf(b);
    const base = aPath.replace(/\/widget$/, '');
    assert.equal((await load(cretliPort, a)).status, 200);
    seen = [];
    const names = ['%63retli_widget_launch', 'cretli_widget_launc%68', 'cretli%5fwidget%5flaunch', 'cretli%5Fwidget%5Flaunch', '%63%72etli_widget_launch'];
    const tokens = [usedToken, foreignToken, 'Z'.repeat(43)];
    for (const name of names) {
      for (const token of tokens) {
        const res = /** @type {any} */ (await request(cretliPort, `${aPath}?${name}=${token}`));
        assert.equal(res.status, 401, `${name} with ${token.slice(0, 4)}`);
        const nested = /** @type {any} */ (await request(cretliPort, `${base}/app.js?x=1&${name}=${token}`));
        assert.equal(nested.status, 401, `${name} on another path`);
        const ws = await new Promise((resolve) => {
          const socket = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws?${name}=${token}`);
          socket.on('unexpected-response', (_req, r) => { resolve(r.statusCode); socket.terminate(); });
          socket.on('open', () => { socket.close(); resolve('open'); });
          socket.on('error', () => {});
        });
        assert.equal(ws, 401, `WS ${name}`);
      }
    }
    // Duplicated parameter and a name without a value.
    assert.equal((/** @type {any} */ (await request(cretliPort, `${aPath}?${APP_PROXY_LAUNCH_PARAM}=${usedToken}&${APP_PROXY_LAUNCH_PARAM}=${usedToken}`))).status, 401);
    assert.equal((/** @type {any} */ (await request(cretliPort, `${aPath}?%63retli_widget_launch`))).status, 401);
    // Malformed escapes never throw and never count as the launch name; other parameters pass untouched.
    const odd = /** @type {any} */ (await request(cretliPort, `${base}/app.js?a%zz=1&b=%20&cretli+widget+launch=1`));
    assert.equal(odd.status, 200);
    assert.equal(seen.at(-1).url, '/app.js?a%zz=1&b=%20&cretli+widget+launch=1');
    assert.equal(seen.filter((row) => String(row.url).includes('widget_launch')).length, 0, 'no launch parameter reached the app');
    // A duplicated parameter never activates a pending instance.
    const c = (await openViaRoute('wx', OTHER_CHAT)).body.url;
    const cPath = c.split('?')[0];
    assert.equal((/** @type {any} */ (await request(cretliPort, `${c}&%63retli_widget_launch=${tokenOf(c)}`))).status, 401);
    assert.equal((await load(cretliPort, c)).status, 200, 'the single token still works afterwards');
  });

  it('refuses every launch-parameter variant after activation and activates only a single plain pair', async () => {
    const a = (await openViaRoute('w1')).body.url;
    const aPath = a.split('?')[0];
    const base = aPath.replace(/\/widget$/, '');
    const tokenOf = (/** @type {string} */ url) => url.split(`${APP_PROXY_LAUNCH_PARAM}=`).pop() || '';
    const T = tokenOf(a);
    const N = APP_PROXY_LAUNCH_PARAM;
    // Pre-activation: no variant may activate (or reach the app); each one answers 401.
    const bad = [
      `%63retli_widget_launch=${T}`, `%2563retli_widget_launch=${T}`, `%252563retli_widget_launch=${T}`, `%25252563retli_widget_launch=${T}`,
      `%63RETLI_widget_launch=${T}`, `CRETLI_WIDGET_LAUNCH=${T}`, `a=1;${N}=${T}`, `a=1&amp;${N}=${T}`, `a=1&AMP;${N}=${T}`,
      `${N}=${T}&${N}=${T}`, `${N}=${T}&%2563retli_widget_launch=${T}`, `${N}=${T}&%63retli_widget_launch=other`,
      `x=${N}&${N}=${T}`, `${N}=${T}&next=${N}`, `a=1&${N}%00=${T}`, `${N}=${T}%`, `a%zz&%${N}=${T}`,
    ];
    for (const query of bad) {
      const res = /** @type {any} */ (await request(cretliPort, `${aPath}?${query}`));
      assert.equal(res.status, 401, `pre-activation ${query}`);
    }
    assert.equal(seen.length, 0);
    // A single plain pair in a navigation still activates, and its redirect drops the pair.
    const activation = /** @type {any} */ (await request(cretliPort, `${aPath}?a=1&&${N}=${T}&b=2`));
    assert.equal(activation.status, 302);
    assert.equal(activation.headers.location, `${aPath}?a=1&&b=2`);
    assert.equal((/** @type {any} */ (await request(cretliPort, activation.headers.location))).status, 200);
    seen = [];
    // Post-activation: any occurrence, in any encoding, never reaches the app (HTTP and WebSocket).
    const after = [
      ...bad,
      `%2563retli_widget_launch=x`, `a=1;%63retli_widget_launch=x`, `a=1&amp;%63retli_widget_launch=x`, `${N}=${T}`, N,
      // An occurrence inside the value of another parameter is refused too (conservative by design).
      `next=${N}`,
    ];
    for (const query of after) {
      const res = /** @type {any} */ (await request(cretliPort, `${base}/app.js?${query}`));
      assert.equal(res.status, 401, `HTTP ${query}`);
      const ws = await new Promise((resolve) => {
        const socket = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws?${query}`);
        socket.on('unexpected-response', (_req, r) => { resolve(r.statusCode); socket.terminate(); });
        socket.on('open', () => { socket.close(); resolve('open'); });
        socket.on('error', () => {});
      });
      assert.equal(ws, 401, `WS ${query}`);
    }
    assert.equal(seen.length, 0, 'nothing reached the app');
    // Malformed escapes never throw; ordinary queries (empty fields included) pass through byte for byte.
    for (const query of ['a=%zz', 'a=%', '%&b=1', 'a=1&&b=2&', 'cretli+widget+launch=1', 'q=%20x']) {
      const res = /** @type {any} */ (await request(cretliPort, `${base}/app.js?${query}`));
      assert.equal(res.status, 200, query);
      assert.equal(seen.at(-1).url, `/app.js?${query}`);
    }
  });

  it('emits its own CORS policy: any origin, no credentials, Origin never reflected, app headers overridden', async () => {
    const url = (await openViaRoute('w1')).body.url;
    const base = url.split('?')[0].replace(/\/widget$/, '');
    // Preflight before activation is refused and carries no CORS grant.
    const early = /** @type {any} */ (await request(cretliPort, `${base}/api`, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'POST' } }));
    assert.equal(early.status, 401);
    assert.equal(early.headers['access-control-allow-origin'], undefined);
    assert.equal((await load(cretliPort, url)).status, 200);
    seen = [];
    for (const origin of ['null', 'https://evil.example']) {
      const res = /** @type {any} */ (await request(cretliPort, `${base}/api`, { headers: { Origin: origin } }));
      assert.equal(res.status, 200);
      assert.equal(res.headers['access-control-allow-origin'], '*', 'the proxy policy replaces the app one');
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
      assert.equal(res.headers['access-control-allow-headers'], undefined);
      assert.ok(!JSON.stringify(res.headers).includes('evil.example') && !JSON.stringify(res.headers).includes('app-chosen'));
      assert.equal(seen.at(-1).headers.origin, undefined, 'Origin never reaches the app');
    }
    // Errors the proxy produces stay readable by the frame.
    const missing = /** @type {any} */ (await request(cretliPort, `${base}/redirect-out`));
    assert.equal(missing.status, 502);
    assert.equal(missing.headers['access-control-allow-origin'], '*');
    // Preflight is answered by the proxy and never forwarded.
    seen = [];
    const pre = /** @type {any} */ (await request(cretliPort, `${base}/api`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' },
    }));
    assert.equal(pre.status, 204);
    assert.equal(pre.headers['access-control-allow-origin'], '*');
    assert.match(String(pre.headers['access-control-allow-methods']), /POST/);
    assert.match(String(pre.headers['access-control-allow-headers']), /Content-Type/i);
    assert.doesNotMatch(String(pre.headers['access-control-allow-headers']), /Authorization|Cookie|\*/i);
    assert.equal(pre.headers['access-control-allow-credentials'], undefined);
    assert.ok(!JSON.stringify(pre.headers).includes('evil.example'));
    assert.equal(seen.length, 0, 'the preflight did not reach the app');
    // The response CSP of the leaf-7 builder stays on the document.
    const doc = /** @type {any} */ (await request(cretliPort, `${base}/widget`));
    assert.match(String(doc.headers['content-security-policy']), /sandbox allow-scripts allow-forms/);
  });

  it('closes an open WebSocket tunnel without any further request when the widget leaves live or idles', async () => {
    /** @param {string} id */
    async function openTunnel(id) {
      const url = (await openViaRoute(id)).body.url;
      assert.equal((await load(cretliPort, url)).status, 200);
      const base = url.split('?')[0].replace(/\/widget$/, '');
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws`);
      await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
      const echoed = new Promise((resolve) => ws.once('message', (d) => resolve(String(d))));
      ws.send('hi');
      assert.equal(await echoed, 'echo:hi');
      return ws;
    }
    const closes = (/** @type {WebSocket} */ ws) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve('still-open'), 3000);
      ws.on('close', () => { clearTimeout(timer); resolve('closed'); });
    });
    const left = await openTunnel('w1');
    const leftClosed = closes(left);
    widgets.get('w1').state = 'done';
    clock += 10_000;
    assert.equal(await leftClosed, 'closed', 'widget no longer live');
    const idle = await openTunnel('w2');
    const idleClosed = closes(idle);
    clock += 31 * 60_000;
    assert.equal(await idleClosed, 'closed', 'idle expiry');
    assert.equal(proxy.list().filter((row) => row.widgetId === 'w1' || row.widgetId === 'w2').length, 0);
  });

  it('times out a stalled tunnel handshake and caps the tunnels of one instance', { timeout: 15000 }, async () => {
    const url = (await openViaRoute('w1')).body.url;
    assert.equal((await load(cretliPort, url)).status, 200);
    const base = url.split('?')[0].replace(/\/widget$/, '');
    const dial = (/** @type {string} */ path) => new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}${path}`, { handshakeTimeout: 5000 });
      ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode); ws.terminate(); });
      ws.on('open', () => resolve('open'));
      ws.on('error', () => resolve('error'));
    });
    // A lone stalled handshake is cut by the proxy (504), well before the client gives up.
    const started = Date.now();
    assert.equal(await dial('/ws-silent'), 504);
    assert.ok(Date.now() - started < 3000);
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_handshake_timeout'));
    // Stalled sockets do not refresh the idle clock and are capped per instance.
    const before = proxy.list().length;
    const stalled = Array.from({ length: 8 }, () => dial('/ws-silent'));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(await dial('/ws-silent'), 429, 'the ninth concurrent tunnel is refused');
    assert.ok(audits.some((entry) => entry.code === 'widget_proxy_too_many_tunnels'));
    assert.deepEqual(await Promise.all(stalled), Array(8).fill(504));
    assert.equal(proxy.list().length, before);
    // The slots are free again and a real tunnel still works.
    const ok = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${cretliPort}${base}/ws`);
      ws.on('open', () => { ws.close(); resolve('open'); });
      ws.on('error', () => resolve('error'));
    });
    assert.equal(ok, 'open');
  });
});

describe('app proxy helpers', () => {
  it('normalizes paths and refuses escapes', () => {
    assert.equal(normalizeProxyPath('/a/b%20c/'), '/a/b%20c/');
    assert.equal(normalizeProxyPath(''), '/');
    for (const bad of ['/..', '/a/..', '/%2e%2E', '/a%2Fb', '/a\\b', '//x', '/a%zz', '/a b']) assert.equal(normalizeProxyPath(bad), '', bad);
  });

  it('rewrites only redirects to the app itself', () => {
    const input = { instanceId: 'I'.repeat(43), port: 5173, upstreamPath: '/dir/page' };
    assert.equal(rewriteProxyLocation('next', input), `/widget-proxy/${'I'.repeat(43)}/dir/next`);
    assert.equal(rewriteProxyLocation('http://127.0.0.1:5173/x?y#z', input), `/widget-proxy/${'I'.repeat(43)}/x?y#z`);
    for (const bad of ['http://127.0.0.1:5174/x', 'https://127.0.0.1:5173/x', '//evil.example/', 'http://evil.example/', 'javascript:alert(1)', 'http://user:pw@127.0.0.1:5173/']) {
      assert.equal(rewriteProxyLocation(bad, input), '', bad);
    }
  });

  it('builds the CSP from the sandbox builder with only the instance path as own source', () => {
    const csp = buildAppProxyCsp({ hostOrigin: 'http://your-pc:3011', instanceId: 'I'.repeat(43) });
    const scoped = `http://your-pc:3011/widget-proxy/${'I'.repeat(43)}/`;
    assert.match(csp, new RegExp(`script-src 'unsafe-inline' ${scoped}`));
    assert.match(csp, new RegExp(`connect-src ${scoped} ws://your-pc:3011/widget-proxy/`));
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /frame-ancestors http:\/\/your-pc:3011/);
    assert.match(csp, /sandbox allow-scripts allow-forms$/);
    // No bare own origin, localhost or 'self' source (frame-ancestors names the embedding page).
    const sources = csp.split('; ').filter((directive) => !directive.startsWith('frame-ancestors')).join('; ');
    assert.doesNotMatch(sources, /http:\/\/your-pc:3011(?!\/widget-proxy)/);
    assert.doesNotMatch(csp, /localhost|'self'|127\.0\.0\.1/);
  });

  it('resolves trust only for the embed view', () => {
    assert.deepEqual(resolveAppEmbedTrust({ props: { app_id: 'calc' } }), { ok: false, status: 'unsupported' });
    const ok = /** @type {any} */ (resolveAppEmbedTrust({ props: { app_id: 'calc', view: 'embed' } }));
    assert.equal(ok.ok, true);
    assert.equal(ok.subject.kind, 'app');
    assert.match(ok.subject.resourceHash, /^[a-f0-9]{64}$/);
    assert.equal(ok.subject.requiresAllowlist, false);
  });
});
