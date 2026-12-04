import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

// Run the actual auth and workspace middleware around a harmless injected transport.
test('Android routes require session, CSRF and explicit workspace; reject restricted callers', async (t) => {
  assert.equal(auth.setPassword('android-route-test').ok, true);
  const token = auth.createSession(), csrf = auth.getCsrfTokenForSessionToken(token);
  let listed = 0, captured = 0;
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { if (req.get('X-Test-Widget')) req.widgetAccess = {}; if (req.get('X-Test-Mcp')) req.mcpIntegration = {}; next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), service: {
    list: async () => { listed++; return [{ serial: 'usb123', model: 'Pixel' }]; },
    screenshot: async (serial) => { captured++; assert.equal(serial, 'usb123'); return Buffer.from('PNG'); },
  } });
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/devices/android/`;
  const headers = { cookie: `cr_session=${token}`, [auth.AUTH_CSRF_HEADER]: csrf, 'content-type': 'application/json' };
  assert.equal((await fetch(base + 'active?workspaceFolder=/project')).status, 401);
  assert.equal((await fetch(base + 'active', { headers })).status, 400);
  assert.equal((await fetch(base + 'active?workspaceId=missing&workspaceFolder=/project', { headers })).status, 400);
  for (const field of ['X-Test-Widget', 'X-Test-Mcp']) {
    assert.equal((await fetch(base + 'active?workspaceFolder=/project', { headers: { ...headers, [field]: '1' } })).status, 403);
    assert.equal((await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers: { ...headers, [field]: '1' }, body: JSON.stringify({ serial: 'usb123' }) })).status, 403);
  }
  assert.equal(listed, 0); assert.equal(captured, 0);
  const list = await fetch(base + 'active?workspaceFolder=/project', { headers });
  assert.equal(list.status, 200); assert.equal(list.headers.get('cache-control'), 'no-store');
  assert.equal((await list.json()).devices[0].serial, 'usb123');
  assert.equal((await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers: { cookie: headers.cookie, 'content-type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(base + 'screenshot', { method: 'POST', headers, body: '{}' })).status, 400);
  assert.equal(captured, 0);
  const capture = await fetch(base + 'screenshot?workspaceFolder=/project', { method: 'POST', headers, body: JSON.stringify({ serial: 'usb123' }) });
  assert.equal(capture.status, 200); assert.equal(capture.headers.get('content-type'), 'image/png');
  assert.equal(capture.headers.get('cache-control'), 'no-store'); assert.equal(capture.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await capture.text(), 'PNG'); assert.equal(captured, 1);
});
