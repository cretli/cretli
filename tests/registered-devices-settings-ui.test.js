import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { buildSync } from 'esbuild';
import { chromium } from 'playwright-core';

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "import './app_front/features/devices/registeredDevicesSettings.js';",
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test('Settings → Registered devices: add with connection help, edit, delete; Android ADB Wi-Fi entries stay in the Android section', { timeout: 30000 }, async (t) => {
  const devices = [
    { id: 'wifi', name: 'Wi-Fi phone', platform: 'android', kind: 'adb-wifi', host: '192.168.1.40', port: 5555, notes: '' },
    { id: 'cdp', name: 'Chrome device', platform: 'android', kind: 'chrome-cdp', host: '192.168.1.41', port: 9222, cdpPort: 9222, notes: 'Lab laptop' },
  ];
  const requests = { created: [], updated: [], removed: [], helpDrafts: [] };

  const app = express();
  app.use(express.json());
  app.get('/api/devices', (_req, res) => res.json({ ok: true, devices }));
  app.post('/api/devices', (req, res) => {
    const dev = { ...req.body.device, id: `dev-${devices.length + 1}` };
    requests.created.push(req.body.device);
    devices.push(dev);
    res.json({ ok: true, device: dev });
  });
  app.put('/api/devices/:id', (req, res) => {
    requests.updated.push({ id: req.params.id, device: req.body.device });
    const idx = devices.findIndex((d) => d.id === req.params.id);
    if (idx < 0) return res.status(404).json({ ok: false, error: 'not-found' });
    devices[idx] = { ...devices[idx], ...req.body.device, id: req.params.id };
    return res.json({ ok: true, device: devices[idx] });
  });
  app.delete('/api/devices/:id', (req, res) => {
    requests.removed.push(req.params.id);
    const idx = devices.findIndex((d) => d.id === req.params.id);
    if (idx >= 0) devices.splice(idx, 1);
    res.json({ ok: true });
  });
  app.post('/api/devices/connect-help', (req, res) => {
    requests.helpDrafts.push(req.body);
    res.json({
      ok: true,
      help: {
        connect: 'adb connect 192.168.1.50:5555',
        cleanup: 'adb disconnect 192.168.1.50:5555',
        hints: ['Keep the phone on the same Wi-Fi network.'],
      },
    });
  });
  app.get('/bundle.js', (_req, res) => res.type('js').send(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><head><style>.cr-bar-select-modal{position:fixed;z-index:20200;}</style></head><body><cr-registered-devices-settings workspace="/workspace/app"></cr-registered-devices-settings><script src="/bundle.js"></script></body></html>'));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await new Promise((resolve) => server.close(resolve)); });
  const context = await browser.newContext();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']).catch(() => {});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const root = page.locator('cr-registered-devices-settings');
  await root.locator('[data-device-id="cdp"]').waitFor();
  // Android ADB Wi-Fi entries are managed by the Android section, not by this registry.
  assert.equal(await root.locator('[data-device-id="wifi"]').count(), 0);

  // Add a new device with all fields and inspect connection commands.
  await root.locator('[data-add]').click();
  const dialog = root.locator('cr-dialog[open]');
  await dialog.waitFor();
  await dialog.locator('[data-device-field="name"] input').fill('Mac Mini');
  await dialog.locator('[data-device-field="platform"] select').selectOption('macos');
  await dialog.locator('[data-device-field="kind"] select').selectOption('chrome-cdp');
  await dialog.locator('[data-device-field="host"] input').fill('192.168.1.50');
  await dialog.locator('[data-device-field="port"] input').fill('9222');
  await dialog.locator('[data-device-field="cdpPort"] input').fill('9223');
  await dialog.locator('[data-device-field="serial"] input').fill('MAC-01');
  await dialog.locator('[data-device-field="notes"] input').fill('Office desk');
  await dialog.locator('[data-device-field="separateProfile"] input').check();

  await dialog.locator('[data-show-help]').click();
  await dialog.locator('[data-devices-help]').waitFor();
  assert.match(await dialog.locator('[data-devices-help]').innerText(), /adb connect 192\.168\.1\.50:5555/);
  assert.match(await dialog.locator('[data-devices-help]').innerText(), /adb disconnect 192\.168\.1\.50:5555/);
  assert.equal(requests.helpDrafts.length, 1);

  await dialog.locator('[data-save]').click();
  await root.locator('[data-device-id="dev-3"]').waitFor();
  assert.equal(requests.created.length, 1);
  assert.deepEqual(requests.created[0], {
    name: 'Mac Mini',
    platform: 'macos',
    kind: 'chrome-cdp',
    host: '192.168.1.50',
    port: 9222,
    cdpPort: 9223,
    serial: 'MAC-01',
    notes: 'Office desk',
    separateProfile: true,
  });

  // Edit an existing device.
  await root.locator('[data-device-id="dev-3"] [data-device-edit]').click();
  await dialog.waitFor();
  await dialog.locator('[data-device-field="name"] input').fill('Mac Mini Updated');
  await dialog.locator('[data-save]').click();
  await page.waitForFunction(() => document.querySelector('[data-device-id="dev-3"]')?.textContent?.includes('Mac Mini Updated'));
  assert.equal(requests.updated.length, 1);
  assert.equal(requests.updated[0].id, 'dev-3');
  assert.equal(requests.updated[0].device.name, 'Mac Mini Updated');

  // Android Chrome CDP shows Remove and deletes the entry.
  await root.locator('[data-device-id="cdp"] [data-device-edit]').click();
  await dialog.waitFor();
  assert.equal(await dialog.locator('[data-device-remove]').count(), 1);
  await dialog.locator('[data-device-remove]').click();
  await page.waitForFunction(() => !document.querySelector('[data-device-id="cdp"]'));
  assert.deepEqual(requests.removed, ['cdp']);
  assert.deepEqual(pageErrors, []);
});
