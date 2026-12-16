import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "import { initDevicesPanel } from './app_front/features/devices/devicesPanel.js'; import './app_front/features/devices/registeredDevicesSettings.js'; initDevicesPanel();",
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test('registration lives in Settings; the work view only lists status', { timeout: 30000 }, async (t) => {
  const rows = [
    { id: 'wifi', name: 'Wi-Fi phone', platform: 'android', kind: 'adb-wifi', host: '192.168.1.40', port: 5555 },
    { id: 'cdp', name: 'Chrome device', platform: 'android', kind: 'chrome-cdp', host: '192.168.1.41', port: 9222 },
  ];
  const app = express();
  app.get('/api/devices', (_req, res) => res.json({ ok: true, devices: rows }));
  app.get('/api/devices/runs', (_req, res) => res.json({ ok: true, runs: [] }));
  app.get('/api/devices/run-consents', (_req, res) => res.json({ ok: true, prompts: [] }));
  app.get('/api/devices/:id/status', (_req, res) => res.json({ ok: true, status: 'reachable' }));
  app.get('/bundle.js', (_req, res) => res.type('js').send(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html><body><div id="devices-panel" class="active"><div id="devices-root"></div></div><cr-registered-devices-settings workspace="/tmp/my-app"></cr-registered-devices-settings><script src="/bundle.js"></script></body></html>'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); });
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);

  // Work view: both entries are listed with status, but nothing edits or registers here.
  await page.locator('#devices-root [data-device-id="wifi"]').waitFor();
  assert.equal(await page.locator('#devices-root [data-device-id="cdp"]').count(), 1);
  assert.equal(await page.locator('#devices-root [data-add]').count(), 0);
  assert.equal(await page.locator('#devices-root [data-refresh]').count(), 0);
  assert.equal(await page.locator('#devices-root [data-device-edit]').count(), 0);
  assert.equal(await page.locator('#devices-root [data-devices-manage]').count(), 1);

  // Settings: Android Wi-Fi entries belong to the Android section, everything else is editable here.
  const settings = page.locator('cr-registered-devices-settings');
  await settings.locator('[data-device-id="cdp"]').waitFor();
  assert.equal(await settings.locator('[data-device-id="wifi"]').count(), 0);
  await settings.locator('[data-device-id="cdp"] [data-device-edit]').click();
  assert.equal(await page.locator('[data-device-remove]').count(), 1);
  await page.locator('cr-dialog').getByRole('button', { name: /Cancel|Anuluj/ }).click();
  await settings.locator('[data-add]').click();
  assert.equal(await page.locator('[data-device-remove]').count(), 0);
});
