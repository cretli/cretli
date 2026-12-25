import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';

// Build the bundle with: CRETLI_ANDROID_UI_BUNDLE=$(node scripts/build-android-panel-test.mjs)
const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
const MDNS_SERIAL = 'adb-ABC123-xyz._adb-tls-connect._tcp';

test('Settings → Devices: list, pair opens the wizard, adopt, rebind, patch controls and delete entry', { skip: !bundle, timeout: 90000 }, async (t) => {
  auth.setPassword('android-device-settings-ui-test');
  const token = auth.createSession();

  const registered = (id, name, extra = {}) => ({ id, name, host: '10.0.0.8', port: 5555, workspace: '', formFactor: 'auto', resolvedFormFactor: 'phone', testPool: false, personal: true, androidFacts: null, ...extra });
  /** @type {any[]} */
  let rows = [
    { serial: '10.0.0.8:5555', model: 'Pixel 8', connected: false, kind: 'registered', state: 'offline', lease: null, device: registered('dev-1', 'Pixel 8'), releaseUntil: null,
      liveAlias: { serial: MDNS_SERIAL }, use: { state: 'free' } },
    { serial: '10.0.0.9:5555', model: 'Pixel 9', connected: true, kind: 'unregistered', state: 'connected', lease: null },
    { serial: 'USB123', model: 'Old phone', connected: true, kind: 'unregistered', state: 'connected', lease: null },
  ];
  const calls = { adopt: [], rebind: [], patch: [], remove: [] };
  let removeError = false;
  const fleet = {
    list: async () => structuredClone(rows),
    adopt: async (serial) => {
      calls.adopt.push(serial);
      rows = rows.map((r) => (r.serial === serial ? { ...r, kind: 'registered', device: registered('dev-2', 'Pixel 9', { host: '10.0.0.9' }), releaseUntil: null } : r));
      return { adopted: 'created' };
    },
    rebind: async (id, serial) => { calls.rebind.push({ id, serial }); rows = rows.map((r) => (r.device?.id === id ? { ...r, connected: true, state: 'connected', liveAlias: undefined } : r)); return { device: { id } }; },
    remove: (id, { workspace }) => {
      calls.remove.push({ id, workspace });
      if (removeError) throw Object.assign(new Error('device-busy'), { code: 'device-busy', status: 409 });
      rows = rows.filter((r) => r.device?.id !== id);
      return { id };
    },
  };
  const devices = {
    store: { get: (id) => { const row = rows.find((r) => r.device?.id === id); return row ? { ...row.device, platform: 'android' } : null; } },
    update: (id, patch) => { calls.patch.push({ id, patch }); const row = rows.find((r) => r.device?.id === id); Object.assign(row.device, patch); return { ok: true, device: row.device }; },
  };

  const app = express();
  app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  registerAndroidRoutes(app, {
    readSettings: () => ({}), fleet, devices,
    pairing: { create: async ({ mode }) => ({ session: { id: 'p1', mode, state: 'waiting-input', expiresAt: new Date(Date.now() + 180000).toISOString() } }), get: () => ({ id: 'p1', mode: 'code', state: 'waiting-input', expiresAt: new Date(Date.now() + 180000).toISOString() }), cancel: () => ({ ok: true }) },
    liveService: { start: async () => ({ id: 'l1' }), frame: async () => ({ width: 1, height: 1, orientation: 'portrait', jpeg: null }), control: async () => {}, input: async () => {}, stop: () => {} },
    testRunner: { list: () => [], get: () => null, start: async () => ({ ok: false }), stop: () => ({ ok: true }) },
    emulatorService: { status: async () => ({ emulatorAvailable: true, avds: [], kvm: { available: true }, running: [] }) },
    service: { list: async () => [] },
    loadConfig: async () => ({ relativePath: '.cretli/android-test.json', config: { suites: {} } }),
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-device-settings workspace="/workspace/app"></cr-android-device-settings><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  let browser, context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('cr-android-device-settings')?.state?.fleetLoaded);
  const root = page.locator('cr-android-device-settings');

  // Render: registered + registerable unregistered entries, a USB transport included.
  const serials = await root.locator('[data-android-device]').evaluateAll((els) => els.map((el) => el.getAttribute('data-android-device')));
  assert.deepEqual(serials.sort(), ['10.0.0.8:5555', '10.0.0.9:5555', 'USB123']);
  assert.equal(await root.locator('[data-android-device="10.0.0.8:5555"] [data-android-device-form-factor]').count(), 1);
  assert.equal(await root.locator('[data-android-device="10.0.0.9:5555"] [data-android-device-form-factor]').count(), 0);

  // Pair opens the wizard dialog.
  await root.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();
  await page.locator('[data-pairing-cancel]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-pairing-wizard]'));

  // Pool checkbox patches the registry entry.
  await root.locator('[data-android-device="10.0.0.8:5555"] [data-android-device-pool]').click();
  for (let i = 0; i < 50 && !calls.patch.length; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(calls.patch, [{ id: 'dev-1', patch: { testPool: true } }]);

  // Rebind: only the wireless-debugging alias offers "Update address".
  const rebindBtn = root.locator('[data-android-device="10.0.0.8:5555"] [data-android-device-rebind]');
  await rebindBtn.click();
  await page.waitForFunction(() => !document.querySelector('[data-android-device-rebind]'));
  assert.deepEqual(calls.rebind, [{ id: 'dev-1', serial: MDNS_SERIAL }]);

  // Adopt the unregistered host:port transport.
  await root.locator('[data-android-device="10.0.0.9:5555"] [data-android-device-register]').click();
  await page.waitForFunction(() => document.querySelector('[data-android-device="10.0.0.9:5555"] [data-android-device-form-factor]'));
  assert.deepEqual(calls.adopt, ['10.0.0.9:5555']);

  // A failed fleet delete leaves the entry and confirmation visible for retry.
  await root.locator('[data-android-device="10.0.0.9:5555"] [data-android-device-delete]').click();
  await page.locator('[data-android-device-delete-dialog]').waitFor();
  assert.deepEqual(calls.remove, []);
  removeError = true;
  await page.locator('[data-android-device-delete-confirm]').click();
  await page.locator('[data-android-device-delete-dialog] [role="alert"]').getByText(/device-busy/).waitFor();
  assert.equal(await root.locator('[data-android-device="10.0.0.9:5555"]').count(), 1);
  removeError = false;
  await page.locator('[data-android-device-delete-confirm]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-device="10.0.0.9:5555"]'));
  assert.deepEqual(calls.remove, [{ id: 'dev-2', workspace: '/workspace/app' }, { id: 'dev-2', workspace: '/workspace/app' }]);
  assert.deepEqual(pageErrors, []);
});

test('Settings → Devices: groups, duplicate marks, ambiguous "update address", bulk stale removal and readable errors', { skip: !bundle, timeout: 90000 }, async (t) => {
  auth.setPassword('android-device-settings-groups-test');
  const token = auth.createSession();
  const dev = (id, name, host, extra = {}) => ({ id, name, host, port: 5555, workspace: '', formFactor: 'auto', resolvedFormFactor: 'phone', testPool: false, personal: true, androidFacts: { serialno: 'R58M123', model: 'Pixel 8' }, ...extra });
  const OLD_MDNS = 'adb-ZZZ999-abc._adb-tls-connect._tcp';
  /** @type {any[]} */
  let rows = [
    { serial: '10.0.0.8:5555', model: 'Pixel 8', connected: true, kind: 'registered', state: 'connected', lease: null, device: dev('live-1', 'Pixel 8', '10.0.0.8'), releaseUntil: null },
    { serial: '10.0.0.4:5555', model: 'Pixel 8', connected: false, kind: 'registered', state: 'offline', lease: null, device: dev('stale-1', 'Pixel 8 old', '10.0.0.4'), releaseUntil: null },
    { serial: '10.0.0.5:5555', model: 'Pixel 8', connected: false, kind: 'registered', state: 'offline', lease: null, device: dev('stale-2', 'Pixel 8 older', '10.0.0.5'), releaseUntil: null },
    { serial: '10.0.0.6:5555', model: 'Tab', connected: false, kind: 'registered', state: 'offline', lease: null, device: dev('keep-1', 'Tab', '10.0.0.6', { androidFacts: { serialno: 'TAB1', model: 'Tab' } }), releaseUntil: null },
    { serial: OLD_MDNS, model: 'Tab', connected: true, kind: 'unregistered', state: 'connected', lease: null, candidates: ['keep-1', 'stale-1'] },
    { serial: '10.0.0.9:5555', model: 'New', connected: true, kind: 'unregistered', state: 'connected', lease: null },
  ];
  const calls = { remove: [], rebind: [], approve: [] };
  let unassignedAvds = ['cretli-test'];
  const fleet = {
    list: async () => structuredClone(rows),
    rebind: async (id, serial) => { calls.rebind.push({ id, serial }); throw Object.assign(new Error('device-mismatch'), { code: 'device-mismatch', status: 409 }); },
    remove: (id) => {
      calls.remove.push(id);
      if (id === 'stale-2') throw Object.assign(new Error('device-busy'), { code: 'device-busy', status: 409 });
      rows = rows.filter((r) => r.device?.id !== id);
      return { id };
    },
  };
  const app = express();
  app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  registerAndroidRoutes(app, {
    readSettings: () => ({}), fleet, devices: { store: { get: () => null } },
    pairing: { create: async () => ({}), get: () => ({}), cancel: () => ({ ok: true }) },
    liveService: {}, testRunner: { list: () => [], get: () => null },
    emulatorService: {
      status: async () => ({ avds: ['cretli-test'], unassignedAvds, running: [] }),
      approveAvd: async (avd, opts) => { calls.approve.push({ avd, ...opts }); unassignedAvds = []; return { avd, mode: opts.mode }; },
    },
    service: { list: async () => [] }, loadConfig: async () => ({ relativePath: '', config: { suites: {} } }),
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-device-settings workspace="/workspace/app"></cr-android-device-settings><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  let browser, context;
  t.after(async () => {
    await context?.close().catch(() => {});
    await browser?.close().catch(() => {});
    server.closeAllConnections?.();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: 'cr_session', value: token, url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  const pageErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('cr-android-device-settings')?.state?.fleetLoaded);
  const root = page.locator('cr-android-device-settings');
  const ids = (group) => root.locator(`[data-android-device-group="${group}"] [data-android-device]`).evaluateAll((els) => els.map((el) => el.getAttribute('data-android-device')));

  // Grouping: connected / offline / to register (an mDNS row is listed only because it is ambiguous).
  assert.deepEqual(await ids('connected'), ['10.0.0.8:5555']);
  assert.deepEqual((await ids('offline')).sort(), ['10.0.0.4:5555', '10.0.0.5:5555', '10.0.0.6:5555']);
  assert.deepEqual((await ids('to-register')).sort(), [OLD_MDNS, '10.0.0.9:5555'].sort());
  // Duplicates of the connected phone are marked explicitly; the unrelated tablet is not.
  assert.equal(await root.locator('[data-android-device="10.0.0.4:5555"] [data-android-device-duplicate="same"]').count(), 1);
  assert.equal(await root.locator('[data-android-device="10.0.0.8:5555"] [data-android-device-duplicate="same"]').count(), 1);
  assert.equal(await root.locator('[data-android-device="10.0.0.6:5555"] [data-android-device-duplicate]').count(), 0);

  // An AVD without a project is approved by one click and leaves the list.
  await root.locator('[data-android-unassigned-avd="cretli-test"] [data-android-avd-assign]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-unassigned-avd]'));
  assert.deepEqual(calls.approve, [{ avd: 'cretli-test', mode: 'project', project: '/workspace/app' }]);

  // Ambiguous transport: one "Update address" action per candidate entry; the server error shows readably with its code.
  await root.locator('[data-android-device-rebind-candidate="keep-1"]').click();
  await root.locator(`[data-android-device="${OLD_MDNS}"] [data-android-device-error]`).getByText(/device-mismatch/).waitFor();
  assert.deepEqual(calls.rebind, [{ id: 'keep-1', serial: OLD_MDNS }]);

  // Bulk removal lists only offline duplicates of a connected phone, never the connected one or the tablet.
  await root.locator('[data-android-device-bulk-remove]').click();
  await page.locator('[data-android-device-bulk-dialog]').waitFor();
  const listed = await page.locator('[data-android-device-bulk-item]').evaluateAll((els) => els.map((el) => el.getAttribute('data-android-device-bulk-item')));
  assert.deepEqual(listed.sort(), ['stale-1', 'stale-2']);
  assert.deepEqual(calls.remove, []);
  await page.locator('[data-android-device-bulk-confirm]').click();
  // stale-2 is refused (leased): it stays in the dialog with a readable error plus the code; stale-1 is gone.
  await page.locator('[data-android-device-bulk-dialog] [role="alert"]').getByText(/device-busy/).waitFor();
  assert.deepEqual(calls.remove.sort(), ['stale-1', 'stale-2']);
  assert.equal(await root.locator('[data-android-device="10.0.0.4:5555"]').count(), 0);
  assert.equal(await root.locator('[data-android-device="10.0.0.8:5555"]').count(), 1);
  assert.deepEqual(await page.locator('[data-android-device-bulk-item]').evaluateAll((els) => els.map((el) => el.getAttribute('data-android-device-bulk-item'))), ['stale-2']);
  assert.deepEqual(pageErrors, []);
});
