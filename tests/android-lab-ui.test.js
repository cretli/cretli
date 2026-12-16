import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright-core';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

// Build the bundle with: CRETLI_ANDROID_UI_BUNDLE=$(node scripts/build-android-panel-test.mjs)
const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHfoAAAAASUVORK5CYII=', 'base64');
const RUN_ID = '0f0e0d0c-0b0a-4908-8706-050403020100';

test('Android Lab: consent dialog, progress, screenshot preview with device switch, observe view, narrow layout', { skip: !bundle, timeout: 90000 }, async (t) => {
  auth.setPassword('android-lab-ui-test');
  const token = auth.createSession();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-android-lab-ui-'));
  fs.writeFileSync(path.join(dir, 'shot.png'), PNG);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const releases = new Map();
  const fleetRow = (serial, model, device, extra = {}) => ({ serial, model, connected: true, kind: device ? 'registered' : 'emulator', state: 'connected', lease: null, ...(device ? { device, releaseUntil: releases.get(device.id) || null } : {}), ...extra });
  const profile = (id, name, extra) => ({ id, name, host: '10.0.0.1', port: 5555, workspace: '', formFactor: 'auto', testPool: true, personal: false, androidFacts: null, ...extra });
  const fleet = {
    list: async () => [
      fleetRow('10.0.0.5:5555', 'SM-X710', profile('tab', 'Tab S9', { resolvedFormFactor: 'tablet', androidFacts: { model: 'SM-X710', androidVersion: '14', sdk: 34, battery: { level: 81, charging: true } } }), { use: { state: 'free' } }),
      fleetRow('10.0.0.6:5555', 'SM-S938B', profile('phone', 'S25 Ultra', { resolvedFormFactor: 'phone', personal: true }), { use: { state: 'free' } }),
      fleetRow('10.0.0.7:5555', 'Pixel 8', profile('pixel', 'Pixel 8', { resolvedFormFactor: 'phone' }), { connected: false, state: 'tcpip-lost' }),
      fleetRow('emulator-5554', 'API30', null),
    ],
    openRelease: (id, minutes) => { const until = new Date(Date.now() + minutes * 60000).toISOString(); releases.set(id, until); return { id, releaseUntil: until }; },
    closeRelease: (id) => { releases.delete(id); return { id, releaseUntil: null }; },
  };

  const starts = [];
  let gets = 0;
  /** @type {any} */
  let run = null;
  const finalDevices = () => [
    { key: 'tab', deviceId: 'tab', serial: '10.0.0.5:5555', name: 'Tab S9', status: 'passed', reason: null, steps: [], crashes: [], anrs: [],
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'screenshot', status: 'passed', detail: { file: 'screenshots/home.png' } }, ...EXTRA_STEPS], artifacts: { screenshots: ['screenshots/home.png'] } },
    { key: 'phone', deviceId: 'phone', serial: '10.0.0.6:5555', name: 'S25 Ultra', status: 'crash', reason: null, steps: [], crashes: [{ text: 'FATAL EXCEPTION' }], anrs: [], logcatTail: 'FATAL EXCEPTION: main\nProcess: com.example',
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'screenshot', status: 'passed', detail: { file: 'screenshots/home.png' } }], artifacts: { screenshots: ['screenshots/home.png'] } },
    { key: 'pixel', deviceId: 'pixel', serial: '10.0.0.7:5555', name: 'Pixel 8', status: 'rejected', reason: 'tcpip-lost', steps: [], crashes: [], anrs: [], artifacts: {} },
    { key: 'emulator-5554', deviceId: null, serial: 'emulator-5554', name: 'API30', status: 'skipped-manual', reason: null, steps: [], crashes: [], anrs: [],
      flow: [{ index: 0, action: 'launch', status: 'passed' }, { index: 1, action: 'manual', status: 'skipped-manual' }], artifacts: {} },
  ];
  // A realistic flow is wider than a phone screen.
  const EXTRA_STEPS = ['waitFor', 'tap', 'systemDialog', 'assertVisible', 'orientation', 'swipe'].map((action, i) => ({ index: i + 2, action, status: 'passed' }));
  const testRunner = {
    start: async (input) => {
      starts.push(input);
      if (input.consentHash !== 'hash-1') {
        return { ok: false, status: 409, error: 'consent-required', consent: { workspace: '/workspace/app', configPath: '.cretli/android-test.json', hash: 'hash-1', commands: ['./gradlew --console=plain :app:assembleDebug'], suite: input.suite, devices: input.devices, trust: 'x' } };
      }
      run = { id: RUN_ID, workspace: input.workspace, suite: input.suite, status: 'building', createdAt: new Date().toISOString(), warnings: [], devices: [] };
      return { ok: true, run: structuredClone(run) };
    },
    get: (id) => {
      if (!run || id !== RUN_ID) return null;
      gets++;
      // Like the real runner: an assigned device is `running`, the others still `pending`.
      if (gets <= 2) Object.assign(run, { status: 'running', devices: finalDevices().map((d) => (d.status === 'rejected' ? d : { ...d, status: d.key === 'tab' ? 'running' : 'pending', flow: undefined, artifacts: {} })) });
      else Object.assign(run, { status: 'completed', devices: finalDevices(), warnings: ['min-sdk-not-covered'], apk: { minSdk: 30 } });
      return structuredClone(run);
    },
    list: () => (run ? [structuredClone(run)] : []),
    stop: () => ({ ok: true, run }),
    artifactPath: (runId, key, name) => (runId === RUN_ID && ['tab', 'phone'].includes(key) && name === 'screenshots/home.png' ? path.join(dir, 'shot.png') : null),
  };
  const liveStarts = [];
  const liveService = {
    start: async (_owner, serial, quality, mode) => { liveStarts.push({ serial, mode }); return { id: `live-${liveStarts.length}`, serial, quality, mode }; },
    frame: async () => ({ width: 720, height: 1280, orientation: 'portrait', jpeg: null }),
    control: async () => { throw Object.assign(new Error('observer-read-only'), { code: 'observer-read-only', status: 403 }); },
    input: async () => {},
    stop: () => {},
  };
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  const calls = [];
  app.use((req, _res, next) => { if (req.path.startsWith('/api/devices/android/')) calls.push({ method: req.method, path: req.path, workspace: req.query.workspaceFolder }); next(); });
  registerAndroidRoutes(app, {
    readSettings: () => ({}), liveService, fleet, testRunner,
    emulatorService: { status: async () => ({ emulatorAvailable: true, avds: [], kvm: { available: true }, running: [] }) },
    service: { list: async () => [{ serial: '10.0.0.5:5555', model: 'SM-X710' }], screenshot: async () => PNG },
    loadConfig: async () => ({ relativePath: '.cretli/android-test.json', config: { suites: { onboarding: { type: 'flow' }, smoke: { type: 'smoke' } } } }),
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-panel workspace="/workspace/app"></cr-android-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  let browser, context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true }); context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(8000); page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(origin);
  const lab = page.locator('cr-android-lab');
  await page.waitForFunction(() => document.querySelector('cr-android-lab')?.state?.fleetLoaded && document.querySelector('cr-android-lab').state.suites.length);
  assert.equal(await lab.locator('[data-android-lab-tile]').count(), 4);
  assert.match(await lab.locator('[data-android-lab-tile="10.0.0.7:5555"]').innerText(), /Wi-Fi ADB lost/);
  assert.match(await lab.locator('[data-android-lab-tile="10.0.0.5:5555"]').innerText(), /Android 14 \(API 34\)/);
  // A personal device is not selected until it is released; releasing shows the countdown.
  assert.deepEqual(await page.evaluate(() => document.querySelector('cr-android-lab').state.selected), ['tab', 'emulator-5554']);
  await lab.locator('[data-android-lab-tile="10.0.0.6:5555"]').getByRole('button', { name: 'Release to agents for 30 min' }).click();
  await lab.locator('[data-android-lab-release-active]').waitFor();
  assert.match(await lab.locator('[data-android-lab-release-active]').innerText(), /Released to agents: (29:5\d|30:00) left/);
  // Untouched selection follows the policy: the released phone joins the default selection.
  await page.waitForFunction(() => document.querySelector('cr-android-lab').state.selected.includes('phone'));
  await lab.locator('[data-android-lab-select="emulator-5554"]').click();
  await page.waitForFunction(() => !document.querySelector('cr-android-lab').state.selected.includes('emulator-5554'));

  // consent-required -> dialog -> "Allow and run" repeats the start with the hash.
  await lab.getByRole('button', { name: 'Run tests', exact: true }).click();
  const consent = lab.locator('[data-android-lab-consent]');
  await consent.waitFor();
  assert.match(await consent.innerText(), /hash-1/);
  assert.match(await consent.innerText(), /\.\/gradlew --console=plain :app:assembleDebug/);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].consentHash, undefined);
  await lab.getByRole('button', { name: 'Allow and run', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-android-lab-consent]'));
  assert.equal(starts.length, 2);
  assert.equal(starts[1].consentHash, 'hash-1');
  assert.deepEqual(starts[1].devices, ['tab', 'phone']);
  assert.equal(starts[1].suite, 'onboarding');

  // Progress while running, then the completed matrix.
  await lab.locator('[data-android-lab-run]').waitFor();
  await page.waitForFunction(() => /0\/3 devices finished/.test(document.querySelector('[data-android-lab-run]')?.innerText || ''));
  assert.equal(await lab.getByRole('button', { name: 'Cancel run', exact: true }).count(), 1);
  // R1A1-F1: a running device is neither counted as finished nor loses its "testing now" badge.
  await page.waitForFunction(() => document.querySelector('cr-android-lab').state.run?.devices?.some((d) => d.status === 'running'));
  assert.match(await lab.locator('[data-android-lab-run]').innerText(), /0\/3 devices finished/);
  assert.match(await lab.locator('[data-android-lab-tile="10.0.0.5:5555"]').innerText(), /Testing now/);
  await page.waitForFunction(() => document.querySelector('cr-android-lab').state.run?.status === 'completed', null, { timeout: 10000 });
  const runText = await lab.locator('[data-android-lab-run]').innerText();
  assert.match(runText, /3\/3 devices finished/);
  assert.match(runText, /Wi-Fi ADB lost/);
  assert.match(runText, /Manual step/);
  assert.match(runText, /minimum SDK \(API 30\)/);
  assert.equal(await lab.locator('[data-android-lab-logcat="phone"]').count(), 1);
  assert.equal(await lab.getByRole('button', { name: 'Retry failed devices (1)' }).count(), 1);

  // Screenshot preview and switching to the same step on another device.
  await lab.locator('tr[data-device-key="tab"] [data-android-lab-shot="flow:1"]').click();
  const preview = lab.locator('[data-android-lab-preview-image]');
  await preview.waitFor();
  assert.equal(await preview.getAttribute('data-android-lab-preview-image'), 'tab');
  await page.waitForFunction(() => document.querySelector('[data-android-lab-preview-image]')?.naturalWidth > 0);
  await lab.getByRole('button', { name: 'Next device', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[data-android-lab-preview-image]')?.getAttribute('data-android-lab-preview-image') === 'phone');
  assert.match(await preview.getAttribute('src'), /artifacts\/phone\/screenshots\/home\.png\?workspaceFolder=/);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-android-lab-preview-image]'));

  // "Watch live" opens the live view in observe mode: frames only, no control.
  await lab.locator('[data-android-lab-tile="10.0.0.6:5555"]').getByRole('button', { name: 'Watch live', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-android-panel').live.connected);
  assert.deepEqual(liveStarts.at(-1), { serial: '10.0.0.6:5555', mode: 'observe' });
  await page.locator('[data-android-observing]').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Enable device control' }).count(), 0);
  assert.equal(await page.locator('.android-nav').count(), 0);
  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('cr-android-panel').live.connected && document.querySelector('cr-android-panel').live.mode === 'control');

  // R1A1-F5: detaching disposes the state; re-attaching the same element reloads and reopens the run.
  const fleetLoads = calls.filter((c) => c.path === '/api/devices/android/fleet').length;
  await page.evaluate(() => { const el = document.querySelector('cr-android-lab'); const parent = el.parentNode, next = el.nextSibling; el.remove(); parent.insertBefore(el, next); });
  await page.waitForFunction(() => { const s = document.querySelector('cr-android-lab').state; return !s.disposed && s.fleetLoaded && s.run?.status === 'completed'; });
  assert.ok(calls.filter((c) => c.path === '/api/devices/android/fleet').length > fleetLoads, 'fleet reloaded after re-attach');
  await lab.locator('[data-android-lab-matrix-scroll]').waitFor();

  // Phone width: tiles wrap into one column and the matrix scrolls sideways inside its box.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  const layout = await page.evaluate(() => {
    const tiles = [...document.querySelectorAll('[data-android-lab-tile]')].map((el) => el.getBoundingClientRect());
    const scroll = document.querySelector('[data-android-lab-matrix-scroll]');
    return {
      lefts: new Set(tiles.map((r) => Math.round(r.left))).size, tops: new Set(tiles.map((r) => Math.round(r.top))).size,
      tileFits: tiles.every((r) => r.right <= window.innerWidth + 1),
      overflowX: getComputedStyle(scroll).overflowX, scrolls: scroll.scrollWidth > scroll.clientWidth, boxFits: scroll.getBoundingClientRect().right <= window.innerWidth + 1,
    };
  });
  assert.deepEqual(layout, { lefts: 1, tops: 4, tileFits: true, overflowX: 'auto', scrolls: true, boxFits: true });

  assert.ok(calls.every((call) => call.workspace === '/workspace/app'), JSON.stringify(calls.filter((c) => c.workspace !== '/workspace/app')));
  assert.ok(calls.some((call) => call.method === 'POST' && call.path === '/api/devices/android/fleet/phone/release'));
  assert.deepEqual(errors, []);
});

test('Android Lab UI: permanent release confirmation + revoke and This device badge + sorting', { skip: !bundle, timeout: 90000 }, async (t) => {
  auth.setPassword('android-lab-ui-perm');
  const token = auth.createSession();
  const state = {
    permanent: new Set(),
    usedByMe: new Set(),
    releasePayloads: [],
  };
  const makeProfile = (id, name, extra = {}) => ({
    id, name, host: '10.0.0.1', port: 5555, workspace: '', formFactor: 'auto', resolvedFormFactor: 'phone',
    testPool: true, personal: false, usedByMe: state.usedByMe.has(id), androidFacts: null, ...extra,
  });
  const fleet = {
    list: async ({ clientIp } = {}) => [
      { serial: '10.0.0.5:5555', model: 'Tab S9', connected: true, kind: 'registered', state: 'connected', lease: null, isClient: clientIp === '10.0.0.5', releaseUntil: null, releasePermanent: false, device: makeProfile('tab', 'Tab S9', { host: '10.0.0.5' }) },
      { serial: '10.0.0.6:5555', model: 'S25 Ultra', connected: true, kind: 'registered', state: 'connected', lease: null, isClient: clientIp === '10.0.0.6', releaseUntil: null, releasePermanent: state.permanent.has('phone'), device: makeProfile('phone', 'S25 Ultra', { host: '10.0.0.6', personal: true }) },
    ],
    openRelease: (id, input) => {
      state.releasePayloads.push({ id, input });
      if (input && typeof input === 'object' && input.permanent === true) {
        state.permanent.add(id);
        return { id, releaseUntil: null, releasePermanent: true };
      }
      return { id, releaseUntil: new Date(Date.now() + Number(input) * 60000).toISOString(), releasePermanent: false };
    },
    closeRelease: (id) => {
      state.permanent.delete(id);
      return { id, releaseUntil: null, releasePermanent: false };
    },
  };
  const devices = {
    store: {
      get: (id) => (id === 'tab' ? { id: 'tab', platform: 'android', workspace: '' } : id === 'phone' ? { id: 'phone', platform: 'android', workspace: '' } : null),
    },
    update: (id, patch) => {
      if (patch.usedByMe === true) state.usedByMe.add(id);
      if (patch.usedByMe === false) state.usedByMe.delete(id);
      return { ok: true, device: makeProfile(id, id === 'tab' ? 'Tab S9' : 'S25 Ultra') };
    },
  };
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  registerAndroidRoutes(app, {
    readSettings: () => ({}), fleet, devices,
    emulatorService: { status: async () => ({ emulatorAvailable: true, avds: [], kvm: { available: true }, running: [] }) },
    service: { list: async () => [], screenshot: async () => PNG },
    loadConfig: async () => ({ relativePath: '.cretli/android-test.json', config: { suites: { smoke: { type: 'smoke' } } } }),
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-panel workspace="/workspace/app"></cr-android-panel><cr-android-device-settings workspace="/workspace/app"></cr-android-device-settings><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve));
  let browser, context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 900 }, extraHTTPHeaders: { 'x-forwarded-for': '10.0.0.6' } });
  await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(8000); page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(origin);
  const lab = page.locator('cr-android-lab');
  await page.waitForFunction(() => document.querySelector('cr-android-lab')?.state?.fleetLoaded);

  // Client IP 10.0.0.6 matches S25 Ultra -> badge shown and sorted before Tab S9.
  const tileSerials = await lab.locator('[data-android-lab-tile]').evaluateAll((els) => els.map((el) => el.getAttribute('data-android-lab-tile')));
  assert.deepEqual(tileSerials, ['10.0.0.6:5555', '10.0.0.5:5555']);
  const phoneTile = lab.locator('[data-android-lab-tile="10.0.0.6:5555"]');
  assert.equal(await phoneTile.locator('[data-android-lab-this-device]').innerText(), 'This device');
  assert.equal(await lab.locator('[data-android-lab-tile="10.0.0.5:5555"] [data-android-lab-this-device]').count(), 0);

  // Device management controls are gone from the Lab; it points to Settings instead.
  const removed = ['pair', 'reconnect', 'register', 'rebind', 'pool', 'personal', 'form-factor', 'used-by-me'].map((name) => `[data-android-lab-${name}]`).join(', ');
  assert.equal(await lab.locator(removed).count(), 0);
  assert.equal(await lab.locator('[data-android-lab-manage]').count(), 1);

  // Manual fallback toggle on Tab S9 (now in Settings) persists usedByMe and the Lab badge follows after a fleet reload.
  const settings = page.locator('cr-android-device-settings');
  await page.waitForFunction(() => document.querySelector('cr-android-device-settings')?.state?.fleetLoaded);
  await settings.locator('[data-android-device="10.0.0.5:5555"] [data-android-device-used-by-me]').click();
  for (let i = 0; i < 50 && !state.usedByMe.has('tab'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(state.usedByMe.has('tab'), true);
  await page.evaluate(() => document.querySelector('cr-android-lab').state.loadFleet());
  await lab.locator('[data-android-lab-tile="10.0.0.5:5555"] [data-android-lab-this-device]').waitFor();

  // Select Permanent -> risk hint -> confirm dialog -> active permanent label -> revoke.
  await phoneTile.locator('[data-android-lab-minutes]').click();
  await page.getByRole('option', { name: 'Permanent' }).click();
  await phoneTile.locator('[data-android-lab-permanent-hint]').waitFor();
  await phoneTile.getByRole('button', { name: 'Release to agents permanently' }).click();
  await lab.locator('[data-android-lab-permanent-confirm-dialog]').waitFor();
  await lab.locator('[data-android-lab-permanent-confirm]').click();
  await phoneTile.locator('[data-android-lab-release-permanent]').waitFor();
  assert.equal(await phoneTile.locator('[data-android-lab-release-permanent]').innerText(), 'Shared with agents permanently');
  assert.deepEqual(state.releasePayloads, [{ id: 'phone', input: { permanent: true } }]);

  await phoneTile.locator('[data-android-lab-revoke]').click();
  await phoneTile.locator('[data-android-lab-release]').waitFor();
  assert.equal(state.permanent.has('phone'), false);
  assert.deepEqual(errors, []);
});
