import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
test('Android panel emulator, screenshot and live controls use isolated fake services', { skip: !bundle, timeout: 60000 }, async (t) => {
  auth.setPassword('android-ui-test');
  const token = auth.createSession();
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHfoAAAAASUVORK5CYII=', 'base64');
  let captures = 0, capturedSerial = '', bootPolls = 0, started = false, rotatedSerial = '', kvmAvailable = true, sdkAvailable = true;
  let liveStartMode = 'normal', delayedStartResolve, liveStartCount = 0;
  let running = [];
  const inputEvents = [], stoppedSessions = [];
  const emulatorService = {
    status: async () => ({ sdk: '/fake/sdk', emulatorAvailable: sdkAvailable, avds: ['Pixel_Default', 'Pixel_Test'], kvm: { available: kvmAvailable, code: kvmAvailable ? null : 'kvm-denied' }, running: running.map(device => ({ ...device, bootCompleted: device.bootCompleted || ++bootPolls > 1 })) }),
    start: async avd => { started = true; running = [{ avd, serial: 'emulator-5554', bootCompleted: false }]; return { serial: 'emulator-5554', avd }; },
    stop: async serial => { running = running.filter(device => device.serial !== serial); return { serial, stopped: true }; },
    rotate: async serial => { rotatedSerial = serial; return { serial, rotated: true }; },
  };
  const sessions = new Map();
  const liveService = {
    start: async (owner, serial, quality) => {
      liveStartCount++;
      if (liveStartMode === 'delayed') {
        liveStartMode = 'normal';
        await new Promise(resolve => { delayedStartResolve = resolve; });
      } else if (liveStartMode === 'failure') {
        liveStartMode = 'normal';
        throw Object.assign(new Error('android-busy'), { status: 409 });
      }
      const id = `ui-live-session-${liveStartCount}`; sessions.set(id, { owner, serial, quality }); return { id, serial, quality };
    },
    frame: async () => ({ width: 720, height: 1280, orientation: 'portrait', jpeg: null }),
    control: async () => {},
    input: async (_owner, _id, event) => { inputEvents.push(event); },
    stop: (_owner, id) => { sessions.delete(id); stoppedSessions.push(id); },
  };
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  const calls = [];
  app.use((req, _res, next) => { if (req.path.startsWith('/api/devices/android/')) calls.push({ path: req.path, workspace: req.query.workspaceFolder }); next(); });
  registerAndroidRoutes(app, {
    readSettings: () => ({}), emulatorService, liveService,
    // The Android Lab section mounts too; keep it off the host ADB and data/.
    fleet: { list: async () => [] }, testRunner: { list: () => [] },
    loadConfig: async () => { throw Object.assign(new Error('test-config-missing'), { code: 'test-config-missing', status: 404 }); },
    service: {
      list: async () => [{ serial: 'one', model: 'Pixel' }, { serial: 'two', model: 'Samsung' }],
      screenshot: async serial => { captures++; capturedSerial = serial; return png; },
    },
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-panel workspace="/workspace/my-app"></cr-android-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  let browser, context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true }); context = await browser.newContext();
  await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(5000); page.on('pageerror', err => errors.push(err.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('cr-android-panel')?.state?.loaded && document.querySelector('cr-android-panel')?.live?.emulatorLoaded);
  assert.equal(await page.locator('.android-running').count(), 0);
  await page.locator('[data-android-screenshot]').locator('button').click();
  await page.waitForFunction(() => document.querySelector('.android-capture img')?.naturalWidth > 0);
  assert.equal(captures, 1); assert.equal(capturedSerial, 'one');

  kvmAvailable = false;
  await page.evaluate(() => document.querySelector('cr-android-panel').live.pollEmulator());
  assert.match(await page.locator('.android-emulator').innerText(), /kvm group/);
  assert.equal(await page.getByRole('button', { name: 'Start', exact: true }).isDisabled(), true);
  sdkAvailable = false;
  await page.evaluate(() => document.querySelector('cr-android-panel').live.pollEmulator());
  assert.match(await page.locator('.android-emulator').innerText(), /scripts\/android-emulator-setup\.sh/);
  kvmAvailable = true; sdkAvailable = true;
  await page.evaluate(() => document.querySelector('cr-android-panel').live.pollEmulator());

  const avdSelect = page.locator('.android-emulator-row cr-bar-select');
  await avdSelect.locator('button').click();
  await page.getByRole('option', { name: 'Pixel_Test', exact: true }).click();
  await page.evaluate(() => document.querySelector('cr-android-panel').live.pollEmulator());
  assert.equal(await avdSelect.evaluate(element => element.value), 'Pixel_Test');
  await page.getByRole('button', { name: 'Start', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel')?.live?.running?.some(device => device.serial === 'emulator-5554'));
  assert.equal(started, true);
  assert.match(await page.locator('.android-running').innerText(), /Starting/);
  await page.evaluate(() => document.querySelector('cr-android-panel').live.pollEmulator());
  await page.waitForFunction(() => document.querySelector('.android-running')?.innerText.includes('Ready'));

  await page.locator('#android-device').locator('button').click();
  await page.getByRole('option', { name: 'Pixel_Test · emulator-5554' }).click();
  assert.equal(await page.evaluate(() => document.querySelector('cr-android-panel').state.serial), 'emulator-5554');
  await page.locator('[data-android-screenshot]').locator('button').click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').state.image);
  assert.equal(capturedSerial, 'emulator-5554');

  liveStartMode = 'delayed';
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel connection', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Cancel connection', exact: true }).click();
  await page.evaluate(() => new Promise(resolve => {
    const check = () => {
      const panel = document.querySelector('cr-android-panel');
      if (!panel.live.connecting && !panel.live.connected) resolve();
      else setTimeout(check, 0);
    };
    check();
  }));
  delayedStartResolve();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').live.connected === false);
  await page.getByRole('button', { name: 'Connect', exact: true }).waitFor();

  liveStartMode = 'failure';
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel connection', exact: true }).waitFor();
  const startsBeforeCancel = liveStartCount;
  await page.getByRole('button', { name: 'Cancel connection', exact: true }).click();
  await page.waitForTimeout(1100);
  assert.equal(liveStartCount, startsBeforeCancel);

  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').live.connected);
  const viewportRatio = await page.locator('.android-viewport').evaluate(element => { const rect = element.getBoundingClientRect(); return rect.width / rect.height; });
  assert.ok(Math.abs(viewportRatio - 720 / 1280) < 0.02, `gesture viewport must match the frame ratio, got ${viewportRatio}`);
  await page.getByRole('button', { name: 'Enable device control' }).click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').live.control);
  await page.getByRole('button', { name: 'Rotate emulator', exact: true }).click();
  await page.waitForTimeout(100);
  assert.equal(rotatedSerial, 'emulator-5554');
  assert.ok(calls.some(call => call.path.endsWith('/emulator/rotate')));
  await page.evaluate(() => {
    const live = document.querySelector('cr-android-panel').live;
    live.gesture({ type: 'pointer', action: 'down', x: 0.1, y: 0.2 });
    live.gesture({ type: 'pointer', action: 'up', x: 0.1, y: 0.2 });
    live.gesture({ type: 'pointer', action: 'down', x: 0.2, y: 0.3 });
    live.gesture({ type: 'pointer', action: 'up', x: 0.4, y: 0.7 });
    live.gesture({ type: 'pointer', action: 'wheel', delta: 1 });
    live.gestures.longPress({ x: 0.5, y: 0.6 });
  });
  await page.waitForTimeout(150);
  assert.ok(inputEvents.length >= 4);
  assert.deepEqual(inputEvents.slice(0, 4).map(event => event.type), ['tap', 'swipe', 'swipe', 'hold']);
  assert.ok(inputEvents[2].y1 < inputEvents[2].y2, 'wheel-up maps to a downward finger swipe');
  assert.equal(inputEvents[3].ms, 650);
  assert.ok(calls.some(call => call.path.endsWith('/live/frame')));
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('cr-android-panel').live.connected);
  assert.ok(stoppedSessions.includes(`ui-live-session-${liveStartCount}`));
  await page.getByRole('button', { name: 'Stop', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').live.running.length === 0);

  await page.evaluate(() => { document.querySelector('cr-android-panel').workspace = '/another-project'; });
  await page.waitForFunction(() => document.querySelector('cr-android-panel').state.workspace === '/another-project' && document.querySelector('cr-android-panel').state.loaded);
  assert.equal(await page.locator('.android-capture img').count(), 0);
  assert.ok(calls.every(call => call.workspace)); assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ captures, capturedSerial, started, inputEvents, stoppedSessions }));
});
