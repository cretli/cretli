import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath } from './spa-route-helpers.js';
import { esp32Image } from '../helpers/esp32-image.js';
import { inspectFirmware } from '../../lib/esp32-ota/image.js';

test.use({ serviceWorkers: 'block' });

/** Optional isolated build output, so acceptance never replaces the running server's bundles. */
async function testAssets(page) {
  const dir = process.env.CRETLI_OTA_TEST_ASSETS;
  if (!dir) return;
  await page.route(/\/dist\/app(?:-dev)?\//, async (route) => {
    const name = path.basename(new URL(route.request().url()).pathname);
    const body = await fs.readFile(path.join(dir, name));
    await route.fulfill({ body, contentType: name.endsWith('.css') ? 'text/css' : name.endsWith('.woff2') ? 'font/woff2' : 'application/javascript' });
  });
}

async function projectRelease(page) {
  const binary = esp32Image();
  const parts = [['bootloader.bin', 0x1000], ['partitions.bin', 0x8000], ['boot_app0.bin', 0xe000], ['firmware.bin', 0x10000]].map(([file, address]) => ({ file, address, size: binary.length, sha256: createHash('sha256').update(binary).digest('hex') }));
  const manifest = { board: 'esp32', name: 'Sensor firmware', version: '9.9.9', parts, provisioning: { fields: [{ key: 'peerAddress', type: 'text', label: 'Sensor peer', default: '' }, { key: 'addressType', type: 'number', label: 'Address type', default: 0 }], actions: [{ label: 'Find peers', command: 'scan-peers', target: 'peerAddress', result: 'peers', value: 'address', labelKey: 'name', extraFields: { addressType: 'addressType' } }, { label: 'Find all peers', command: 'scan-peers', params: { showAll: true }, target: 'peerAddress', result: 'peers', value: 'address', labelKey: 'name' }], connection: { port: 1234 } } };
  await page.route(/\/api\/esp32-ota\/firmwares(?:\/|\?|$)/, (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/firmwares')) return route.fulfill({ json: { ok: true, projects: [{ id: 'sensor', name: manifest.name, version: manifest.version }] } });
    if (url.pathname.endsWith('/manifest.json')) return route.fulfill({ json: manifest });
    return route.fulfill({ body: binary, contentType: 'application/octet-stream' });
  });
}

for (const appearance of ['dark', 'light']) {
  for (const width of [1280, 360]) {
    test(`ESP32 OTA: empty, add, inspect, confirm, verify, errors and remove (${appearance}, ${width})`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript(({ appearance }) => {
        localStorage.setItem('cretli-lang', 'en');
        localStorage.setItem('cretli-theme', `cretli-${appearance}`);
      }, { appearance });
      await testAssets(page);
    await projectRelease(page);
      const bytes = esp32Image(), image = inspectFirmware(bytes);
      const fake = { devices: [], sends: 0, badStatus: false };
      const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
      const json = (route, value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
      await page.route(/\/api\/devices(?:\/|\?|$)/, (route) => json(route, { ok: true, devices: [], runs: [], prompts: [] }));
      await page.route(/\/api\/esp32-ota\//, async (route) => {
        const req = route.request(), url = new URL(req.url()), p = url.pathname;
        if (p.endsWith('/firmwares')) return json(route, { ok: true, projects: [] });
        if (p.endsWith('/devices') && req.method() === 'GET') return json(route, { ok: true, devices: fake.devices });
        if (p.endsWith('/devices') && req.method() === 'POST') {
          const { token, ...device } = req.postDataJSON();
          expect(token.length).toBeGreaterThanOrEqual(24);
          fake.devices = [{ ...device, id: 'board-1', hasToken: true, deployments: [], lastStatus: null }];
          return json(route, { ok: true, device: fake.devices[0] });
        }
        if (p.endsWith('/inspect')) return json(route, { ok: true, image });
        if (p.endsWith('/deploy')) {
          expect(req.headers()['x-ota-confirm']).toBe('true');
          expect(req.headers()['x-firmware-sha256']).toBe(image.sha256);
          expect(req.postDataBuffer()).toEqual(bytes);
          fake.sends++;
          fake.devices[0].deployments = [{ image, status: 'awaiting-reboot' }];
          return json(route, { ok: true, device: fake.devices[0], alreadyInstalled: false });
        }
        if (p.endsWith('/status')) {
          if (fake.badStatus) return json(route, { ok: false, error: 'device-unreachable' }, 502);
          fake.devices[0].lastStatus = { version: '1.0.0', project: 'my-esp32', rssi: -50, checkedAt: new Date().toISOString() };
          fake.devices[0].deployments[0].status = 'installed';
          return json(route, { ok: true, device: fake.devices[0] });
        }
        if (req.method() === 'DELETE') { fake.devices = []; return json(route, { ok: true }); }
        return json(route, { ok: false, error: 'not-mocked' }, 404);
      });
      await ensureAuthenticatedPage(page);
      const scope = await ensureScopedRouteContext(page.request);
      await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'devices'));
      const root = page.locator('#devices-root');
      await expect(root.locator('[data-devices-empty]')).toBeVisible();
      await page.screenshot({ path: info.outputPath('devices-reference.png') });
      await root.locator('[data-tab="esp32"]').click();
      const panel = root.locator('cr-esp32-ota');
      await expect(panel.locator('[data-ota-empty]')).toBeVisible();
      await page.screenshot({ path: info.outputPath('esp32-empty.png') });

      await panel.locator('[data-ota-settings]').click();
      const registry = page.locator('#esp32-settings');
      await registry.locator('[data-ota-add]').click();
      const dialog = page.locator('cr-esp32-ota cr-dialog[open]');
      const fill = (id, value) => dialog.locator(`#ota-${id} input`).fill(value);
      await fill('name', 'Workshop printer'); await fill('room', 'Workshop'); await fill('host', 'my-esp32.local');
      await fill('token', 'test-token-for-device-123456789');
      await dialog.locator('[data-ota-confirm]').click();
      await expect(registry.locator('[data-ota-device="board-1"]')).toBeVisible();
      await page.goBack();
      const closeSidebar = page.locator('body.sidebar-open #sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      await expect(panel.locator('[data-ota-device="board-1"]')).toBeVisible();
      await expect(panel.locator('[data-ota-deploy] button')).toBeDisabled();
      await panel.locator('[data-ota-file]').setInputFiles({ name: 'firmware.bin', mimeType: 'application/octet-stream', buffer: bytes });
      await expect(panel.locator('[data-ota-deploy] button')).toBeEnabled();
      await panel.locator('[data-ota-deploy]').click();
      await expect(dialog).toContainText(image.sha256);
      await expect(dialog).toContainText('Workshop printer');
      expect(fake.sends).toBe(0);
      await page.screenshot({ path: info.outputPath('esp32-confirm.png') });
      await dialog.locator('[data-ota-confirm]').click();
      await expect(panel).toContainText('waiting for verification'); expect(fake.sends).toBe(1);
      await panel.locator('[data-ota-status]').click();
      await expect(panel).toContainText('Running application verified.');
      await page.screenshot({ path: info.outputPath('esp32-populated.png') });
      const overflow = await panel.evaluate((el) => el.scrollWidth > el.getBoundingClientRect().width + 1);
      expect(overflow).toBe(false);
      fake.badStatus = true;
      await panel.locator('[data-ota-status]').click();
      await expect(panel.locator('[role="alert"]')).toContainText('device-unreachable');
      await panel.locator('[data-ota-settings]').click();
      await registry.locator('[data-ota-remove]').click();
      expect(fake.devices.length).toBe(1);
      await dialog.locator('[data-ota-confirm]').click();
      await expect(registry.locator('[data-ota-empty]')).toBeVisible();
      expect(errors).toEqual([]);
    });
  }
}

for (const width of [1280, 360]) {
  test(`USB provisioning keeps Wi-Fi credentials off the server (${width})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await testAssets(page);
    await projectRelease(page);
    await page.addInitScript(() => {
      localStorage.setItem('cretli-lang', 'en');
      localStorage.setItem('cretli-theme', 'cretli-dark');
      let controller, configured = false, running = false, resetHeld = false;
      window.__usbResets = 0;
      const port = {
        async open() {
          this.readable = new ReadableStream({ start(c) { controller = c; } });
          this.writable = new WritableStream({ write(bytes) {
            const req = JSON.parse(new TextDecoder().decode(bytes));
            window.__usbCommands ||= []; window.__usbCommands.push(req);
            // Model the board left in the RAM flasher: JSON only works after an EN pulse.
            if (!running) return;
            const data = { ok: true, requestId: req.requestId };
            if (req.cmd === 'info' || req.cmd === 'configure') Object.assign(data, { protocol: 'cretli-usb-v1', board: 'esp32', version: '0.2.1', hardwareId: 'aabbccddeeff', name: 'ESP32', addressType: 0, scanDiagnostics: true, configurationReceipts: true, configurationId: window.__configurationId || '', configured, host: configured ? '192.168.1.50' : '' });
            if (req.cmd === 'scan-peers') {
              controller.enqueue(new TextEncoder().encode('{"event":"scan-progress","phase":"scanning"}\n'));
              data.peers = req.showAll ? [{ name: 'Sensor test', address: 'aa:bb:cc:dd:ee:01', addressType: 0 }] : [];
              data.seen = 3;
            }
            if (req.cmd === 'configure') {
              configured = true; window.__configurationId = req.configurationId;
              // Reproduce a durable save whose USB acknowledgement is lost.
              if (window.innerWidth === 360) return;
              data.configurationId = req.configurationId;
            }
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify(data)}\n`));
          } });
        },
        async setSignals({ dataTerminalReady, requestToSend }) {
          if (!dataTerminalReady && requestToSend) resetHeld = true;
          else if (!dataTerminalReady && resetHeld && !requestToSend) { running = true; resetHeld = false; window.__usbResets++; }
        },
        async close() {},
      };
      Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => port } });
    });
    const requests = [], devices = [], errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    page.on('request', (req) => { if (new URL(req.url()).pathname.startsWith('/api/')) requests.push(req.postData() || ''); });
    await page.route(/\/api\/devices(?:\/|\?|$)/, (route) => route.fulfill({ json: { ok: true, devices: [], runs: [], prompts: [] } }));
    await page.route(/\/api\/esp32-ota\/devices(?:\?|$)/, async (route) => {
      if (route.request().method() === 'POST') {
        const body = route.request().postDataJSON();
        expect(body.hardwareId).toBe('aabbccddeeff'); expect(body.token).toMatch(/^[a-f0-9]{48}$/);
        devices.push({ id: 'usb-board', name: body.name, host: body.host, port: 80, deployments: [] });
        return route.fulfill({ json: { ok: true, device: devices[0] } });
      }
      return route.fulfill({ json: { ok: true, devices } });
    });
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'devices'));
    await page.locator('#devices-root [data-tab="esp32"]').click();
    await page.locator('[data-ota-usb]').click();
    const wizard = page.locator('cr-esp32-usb-wizard');
    await expect(wizard.locator('[data-usb-version]')).toHaveCount(0);
    await expect(wizard.locator('[data-usb-starter-version]')).toContainText('9.9.9');
    await page.screenshot({ path: info.outputPath('usb-connect.png') });
    await wizard.locator('[data-usb-connect]').click();
    await expect(wizard.locator('[data-usb-install] button')).toBeDisabled();
    await wizard.locator('[data-usb-configure]').click();
    await expect(wizard.locator('[data-usb-version]')).toContainText('Firmware on board: 0.2.1');
    await wizard.locator('#usb-name input').fill('Workshop bridge');
    await wizard.locator('#usb-ssid input').fill('Example Wi-Fi');
    await wizard.locator('#usb-password input').fill('private-wifi-secret');
    await wizard.locator('[data-usb-app-action]').first().click();
    await expect(wizard.locator('[data-usb-app-action] button').first()).toBeEnabled();
    await expect(wizard.locator('#usb-app-peerAddress input')).toBeVisible();
    await page.screenshot({ path: info.outputPath('usb-scan-empty.png') });
    await wizard.locator('[data-usb-app-action]').nth(1).click();
    await wizard.locator('#usb-app-peerAddress button').click();
    await page.getByRole('option', { name: /Sensor test/ }).click();
    await page.screenshot({ path: info.outputPath('usb-configure.png') });
    await wizard.locator('[data-usb-save]').click();
    await expect(wizard.locator('[data-usb-done]')).toContainText('192.168.1.50', { timeout: 20000 });
    await expect(wizard.locator('#usb-connection textarea')).toHaveValue(/"port":1234/);
    const commands = await page.evaluate(() => window.__usbCommands);
    expect(commands.filter((c) => c.cmd === 'configure')).toHaveLength(1);
    expect(await page.evaluate(() => window.__usbResets)).toBe(1);
    expect(commands.slice(0, 2).map((c) => c.cmd)).toEqual(['info', 'info']);
    expect(commands.find((c) => c.cmd === 'configure')).toMatchObject({ ssid: 'Example Wi-Fi', password: 'private-wifi-secret', peerAddress: 'aa:bb:cc:dd:ee:01' });
    expect(requests.join('\n')).not.toContain('private-wifi-secret'); expect(requests.join('\n')).not.toContain('Example Wi-Fi');
    const diagnosticText = await wizard.locator('#usb-diagnostics textarea').inputValue();
    if (width === 360) expect(diagnosticText).toContain('configuration-confirmed');
    expect(diagnosticText).toContain('"version": "0.2.1"'); expect(diagnosticText).toContain('"version": "9.9.9"');
    expect(diagnosticText).not.toContain('private-wifi-secret'); expect(diagnosticText).not.toContain('Example Wi-Fi');
    expect(diagnosticText).not.toContain(commands.find((c) => c.cmd === 'configure').token);
    await wizard.locator('[data-usb-diagnostics] button.header').click();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
    await wizard.locator('[data-usb-copy-diagnostics]').click();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(diagnosticText);
    await page.evaluate(() => { navigator.clipboard.writeText = async () => { throw new Error('clipboard-denied'); }; });
    await wizard.locator('[data-usb-copy-diagnostics]').click();
    await expect.poll(() => wizard.locator('#usb-diagnostics textarea').evaluate((el) => el.selectionEnd - el.selectionStart)).toBe(diagnosticText.length);
    expect(await wizard.evaluate((el) => el.scrollWidth > el.getBoundingClientRect().width + 1)).toBe(false);
    expect(errors).toEqual([]);
  });
}

for (const width of [1280, 360]) {
  test(`USB timeout recovers with a fresh serial session without reflashing (${width})`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await testAssets(page);
    await projectRelease(page);
    await page.addInitScript(() => {
      localStorage.setItem('cretli-lang', 'en');
      window.__usbState = { silent: true, opens: 0, closes: 0, selections: 0, commands: [], gestures: [], resetReason: 1 };
      let controller;
      const port = {
        async open() {
          window.__usbState.opens++;
          this.readable = new ReadableStream({ start(c) { controller = c; } });
          this.writable = new WritableStream({ write(bytes) {
            const req = JSON.parse(new TextDecoder().decode(bytes));
            window.__usbState.commands.push(req.cmd);
            if (window.__usbState.silent) return;
            if (req.cmd === 'scan-peers') {
              window.__usbState.resetReason = 4;
              const boot = `${JSON.stringify({ event: 'boot', version: '0.2.2', resetReason: 4, bleDiagnostics: { previousPhase: 'controller-enable', previousError: 257, previousFreeHeap: 120000, previousLargestBlock: 50000 } })}\n`;
              controller.enqueue(new TextEncoder().encode(boot.repeat(300)));
              setTimeout(() => controller.enqueue(new TextEncoder().encode('ESP_ERROR_CHECK failed: ESP_ERR_INVALID_STATE\nBacktrace: 0x40081234:0x3ffc1234\n')), 40);
              return;
            }
            controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ ok: true, requestId: req.requestId, protocol: 'cretli-usb-v1', board: 'esp32', name: 'Recovered bridge', version: '0.2.2', resetReason: window.__usbState.resetReason })}\n`));
          } });
        },
        async setSignals() {},
        async close() { window.__usbState.closes++; },
      };
      Object.defineProperty(navigator, 'serial', { configurable: true, value: { requestPort: async () => {
        window.__usbState.selections++; window.__usbState.gestures.push(navigator.userActivation.isActive);
        return port;
      } } });
    });
    const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
    await page.route(/\/api\/devices(?:\/|\?|$)/, (route) => route.fulfill({ json: { ok: true, devices: [], runs: [], prompts: [] } }));
    await page.route(/\/api\/esp32-ota\/devices(?:\?|$)/, (route) => route.fulfill({ json: { ok: true, devices: [] } }));
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'devices'));
    await page.locator('#devices-root [data-tab="esp32"]').click();
    await page.locator('[data-ota-usb]').click();
    const wizard = page.locator('cr-esp32-usb-wizard');
    await wizard.locator('[data-usb-connect]').click();
    await wizard.locator('[data-usb-configure]').click();
    await expect(wizard.locator('[data-usb-starting]')).toBeVisible();
    await expect(wizard.locator('[role="alert"]')).toContainText('usb-command-timeout');
    await expect(wizard.locator('[data-usb-configure] button')).toBeEnabled();
    await expect(wizard.locator('[data-usb-reselect] button')).toBeEnabled();
    await expect(wizard.locator('[data-usb-install]')).toHaveCount(0);
    expect(await page.evaluate(() => window.__usbState.closes)).toBe(1);
    await page.screenshot({ path: info.outputPath('usb-recovery.png') });
    expect(await wizard.evaluate((el) => el.scrollWidth > el.getBoundingClientRect().width + 1)).toBe(false);
    // A physical reset/replug makes the installed program available. Both recovery actions must reopen streams.
    await page.evaluate(() => { window.__usbState.silent = false; });
    await wizard.locator(width === 360 ? '[data-usb-reselect]' : '[data-usb-configure]').click();
    await expect(wizard.locator('#usb-name input')).toHaveValue('Recovered bridge');
    const state = await page.evaluate(() => window.__usbState);
    expect(state.opens).toBe(2); expect(state.selections).toBe(width === 360 ? 2 : 1);
    expect(state.gestures.every(Boolean)).toBe(true);
    expect(state.commands.every((cmd) => cmd === 'info')).toBe(true);
    await expect(wizard.locator('[role="alert"]')).toHaveCount(0);
    // A reset during BLE scanning must be distinguished from an empty result and release the USB port.
    await wizard.locator('[data-usb-app-action]').first().click();
    await expect(wizard.locator('[role="alert"]')).toContainText('firmware crash');
    await expect(wizard.locator('[data-usb-version]')).toContainText('0.2.2');
    await expect(wizard.locator('#usb-diagnostics textarea')).toBeVisible();
    await expect(wizard.locator('#usb-diagnostics textarea')).toHaveValue(/ESP_ERR_INVALID_STATE/);
    await expect(wizard.locator('#usb-diagnostics textarea')).toHaveValue(/0x40081234/);
    await expect(wizard.locator('#usb-diagnostics textarea')).toHaveValue(/"previousPhase": "controller-enable"/);
    await expect(wizard.locator('#usb-diagnostics textarea')).toHaveValue(/"repetitions": 300/);
    await expect(wizard.locator('#usb-diagnostics textarea')).toHaveValue(/"type": "port-open"/);
    await expect(wizard.locator('[data-usb-configure] button')).toBeEnabled();
    await expect(wizard.locator('[data-usb-scan-empty]')).toHaveCount(0);
    expect(await page.evaluate(() => window.__usbState.closes)).toBe(2);
    await page.screenshot({ path: info.outputPath('usb-scan-reset.png') });
    expect(errors).toEqual([]);
  });
}

test('workspace firmware is fetched from its authenticated project release without a local file', async ({ page }) => {
  await testAssets(page);
    await projectRelease(page);
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'devices'));
  await page.locator('#devices-root [data-tab="esp32"]').click();
  await page.locator('[data-ota-starter]').click();
  await expect(page.locator('cr-esp32-ota')).toContainText('sensor.bin');
  await expect(page.locator('cr-esp32-ota [role="alert"]')).toHaveCount(0);
});
