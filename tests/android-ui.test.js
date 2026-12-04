import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { createAndroidService } from '../lib/android/adb.js';

// Uses an isolated compiled entry and server, never the production Cretli process.
const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
const live = process.env.CRETLI_ANDROID_LIVE === '1';
test('Android UI discovers, selects, captures and clears the screen after workspace changes', { skip: !bundle, timeout: 60000 }, async (t) => {
  auth.setPassword('android-ui-test');
  const token = auth.createSession();
  let lists = 0, captures = 0;
  const real = createAndroidService();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHfoAAAAASUVORK5CYII=', 'base64');
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  const calls = [];
  app.use((req, _res, next) => { if (req.path.startsWith('/api/devices/android/')) calls.push({ path: req.path, workspace: req.query.workspaceFolder }); next(); });
  registerAndroidRoutes(app, { readSettings: () => ({}), service: {
    list: async () => { lists++; return live ? real.list() : [{ serial: 'one', model: 'Pixel' }, { serial: 'two', model: 'Samsung' }]; },
    screenshot: async (serial) => { captures++; return live ? real.screenshot(serial) : png; },
  } });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-panel workspace="/workspace/my-app"></cr-android-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const context = await browser.newContext(); await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage(), errors = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('cr-android-panel')?.state?.loaded);
  const first = await page.evaluate(() => { const s = document.querySelector('cr-android-panel').state; return { serial: s.serial, error: s.error, devices: s.devices }; });
  assert.equal(first.error, ''); assert.ok(first.devices.length, 'at least one authorized device required'); assert.ok(first.serial);
  assert.equal(captures, 0, 'capture is never automatic');
  if (!live) {
    await page.locator('cr-bar-select').locator('button').click();
    await page.getByRole('option', { name: 'Samsung · two' }).click();
    assert.equal(await page.evaluate(() => document.querySelector('cr-android-panel').state.serial), 'two');
  }
  await page.locator('[data-android-screenshot]').locator('button').click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').state.error || document.querySelector('.android-capture img')?.naturalWidth > 0);
  assert.equal(await page.evaluate(() => document.querySelector('cr-android-panel').state.error), '');
  const dimensions = await page.locator('.android-capture img').evaluate((img) => ({ width: img.naturalWidth, height: img.naturalHeight }));
  assert.ok(dimensions.width > 0 && dimensions.height > 0); assert.equal(captures, 1);
  assert.equal(calls.find((call) => call.path.endsWith('/screenshot')).workspace, '/workspace/my-app');
  await page.evaluate(() => { document.querySelector('cr-android-panel').workspace = '/another-project'; });
  await page.waitForFunction(() => document.querySelector('cr-android-panel').state.workspace === '/another-project' && document.querySelector('cr-android-panel').state.loaded);
  assert.equal(await page.locator('.android-capture img').count(), 0); assert.equal(captures, 1);
  assert.ok(lists >= 2); assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ live, device: first.serial, ...dimensions, lists, captures }));
});
