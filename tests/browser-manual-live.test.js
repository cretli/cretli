import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer } from 'ws';
import { detectBrowserRuntime } from '../lib/browser/runtime-detect.js';
import { BrowserSessionManager } from '../lib/browser/session-manager.js';
import { buildBrowserAgentTools } from '../lib/browser/agent-tools.js';

test('live Chromium: manual redirects, resources and sockets work while agent takeover enforces policy', async (t) => {
  if (process.getuid?.() === 0) process.env.CRETLI_BROWSER_ALLOW_NO_SANDBOX = '1';
  const runtime = await detectBrowserRuntime();
  if (!runtime.available) {
    if (process.env.CRETLI_REQUIRE_BROWSER_LIVE === '1') assert.fail(runtime.reason);
    t.skip(`browser-unavailable: ${runtime.reason}`);
    return;
  }
  let resources = 0;
  let sockets = 0;
  const resourceServer = http.createServer((_req, res) => {
    resources += 1;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end('manual resource');
  });
  const ws = new WebSocketServer({ server: resourceServer });
  ws.on('connection', () => { sockets += 1; });
  await new Promise((resolve) => resourceServer.listen(0, '127.0.0.1', resolve));
  const otherOrigin = `http://127.0.0.1:${resourceServer.address().port}`;
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: `${otherOrigin}/manual` });
      res.end();
      return;
    }
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><title>Manual browsing</title><script>
      fetch('${otherOrigin}/asset').then(() => window.resourceState = 'loaded', () => window.resourceState = 'blocked');
      const socket = new WebSocket('${otherOrigin.replace('http:', 'ws:')}/socket');
      socket.onopen = () => window.socketState = 'open';
      socket.onerror = socket.onclose = () => window.socketState = 'closed';
    </script>`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const manager = new BrowserSessionManager({
    driver: runtime.driver, driverStatus: runtime,
    resolvePolicy: () => ({ allowedOrigins: [origin] }),
  });
  const scope = { cwd: '/ws/manual-test' };
  const ownerSessionId = 'manual-test-owner';
  try {
    const summary = await manager.createSession({ ownerSessionId, chatId: 'manual-test', ...scope });
    const session = manager.requireSession(summary.browserSessionId, ownerSessionId, scope);
    const tab = session.tabs.get(session.activeTabId);
    const manualScope = { ...scope, manualBrowsing: true };
    const state = await manager.navigate(session.id, tab.id, `${origin}/redirect`, ownerSessionId, manualScope);
    assert.equal(state.url, `${otherOrigin}/manual`);
    await manager.navigate(session.id, tab.id, origin, ownerSessionId, manualScope);
    await tab.page.waitForFunction(() => window.resourceState === 'loaded' && window.socketState === 'open');
    assert.equal(sockets, 1);
    const resourceCount = resources;
    const tools = buildBrowserAgentTools({ manager, ownerSessionId, chatId: 'manual-test', scope, mode: 'agent' });
    const target = { browserSessionId: session.id, browserTabId: tab.id };
    await assert.rejects(tools.browser_screenshot.execute(target), { code: 'manual-page-requires-navigation' });
    await assert.rejects(tools.browser_navigate.execute({ ...target, url: `${otherOrigin}/manual` }), { code: 'navigation-blocked' });
    await tools.browser_navigate.execute({ ...target, url: origin });
    await tab.page.waitForFunction(() => window.resourceState === 'blocked' && window.socketState === 'closed');
    assert.equal(resources, resourceCount);
    assert.equal(sockets, 1);
    assert.equal(tab.manualBrowsing, false);
    assert.equal(tab.manualDocument, false);
  } finally {
    await manager.closeAll('manual-live-test');
    for (const client of ws.clients) client.terminate();
    await new Promise((resolve) => ws.close(resolve));
    server.closeAllConnections();
    resourceServer.closeAllConnections();
    await Promise.all([server, resourceServer].map((item) => new Promise((resolve) => item.close(resolve))));
  }
});
