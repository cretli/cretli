import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import * as auth from '../lib/auth.js';
import { registerAndroidRoutes } from '../lib/android/routes.js';
import { renderQrSvg } from '../lib/android/qr.js';

// Build the bundle with: CRETLI_ANDROID_UI_BUNDLE=$(node scripts/build-android-panel-test.mjs)
const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aHfoAAAAASUVORK5CYII=', 'base64');

test('Android Lab pairing wizard: code + connect-port flow, QR local SVG with no off-origin requests, mdns-unavailable, narrow screen', { skip: !bundle, timeout: 90000 }, async (t) => {
  auth.setPassword('android-pairing-ui-test');
  const token = auth.createSession();

  const fleetDevices = [
    {
      serial: '10.0.0.4:5555',
      model: 'Pixel 8',
      connected: true,
      kind: 'registered',
      state: 'connected',
      lease: { owner: 'pairing:other', ownerType: 'pairing' },
      device: {
        id: 'existing-1', name: 'Pixel 8', host: '10.0.0.4', port: 5555, workspace: '/workspace/app',
        formFactor: 'auto', resolvedFormFactor: 'phone', testPool: false, personal: true, androidFacts: null,
      },
      releaseUntil: null,
      use: { state: 'free' },
    },
  ];
  const patchedDevices = [];
  const fleet = {
    list: async () => structuredClone(fleetDevices),
  };
  const devices = {
    store: {
      get: (id) => {
        const row = fleetDevices.find((r) => r.device?.id === id);
        return row ? { ...row.device, platform: 'android' } : null;
      },
    },
    update: (id, patch) => {
      patchedDevices.push({ id, patch });
      const row = fleetDevices.find((r) => r.device?.id === id);
      if (!row?.device) return { ok: false, status: 404, error: 'device-not-found' };
      Object.assign(row.device, patch);
      return { ok: true, device: row.device };
    },
  };

  let qrMdnsAvailable = true;
  let customQrSvg = '';
  let seq = 0;
  /** @type {Map<string, any>} */
  const sessions = new Map();
  const pairingCalls = [];

  const pairing = {
    async create({ mode }) {
      pairingCalls.push({ op: 'create', mode });
      const id = `pair-${++seq}`;
      const now = Date.now();
      const base = {
        id,
        mode,
        state: mode === 'code' ? 'waiting-input' : 'waiting-scan',
        errorCode: null,
        host: null,
        device: null,
        warnings: [],
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + 180000).toISOString(),
      };
      if (mode === 'qr') {
        if (!qrMdnsAvailable) {
          const failed = { ...base, state: 'failed', errorCode: 'mdns-unavailable' };
          sessions.set(id, failed);
          return { session: failed };
        }
        const svg = customQrSvg || renderQrSvg('WIFI:T:ADB;S:cretli-test1234;P:AbCdEf123456;;');
        sessions.set(id, base);
        return { session: base, qrSvg: svg };
      }
      sessions.set(id, base);
      return { session: base };
    },
    get(id) {
      pairingCalls.push({ op: 'get', id });
      const s = sessions.get(id);
      if (!s) throw Object.assign(new Error('not-found'), { code: 'pairing-session-not-found', status: 404 });
      return structuredClone(s);
    },
    async pair(id, body) {
      pairingCalls.push({ op: 'pair', id, body });
      const s = sessions.get(id);
      if (!s) throw Object.assign(new Error('not-found'), { code: 'pairing-session-not-found', status: 404 });
      s.host = body.host;
      // Return paired-needs-connect-port when connectPort was omitted, to verify continuation without code.
      if (!body.connectPort) {
        s.state = 'paired-needs-connect-port';
        return structuredClone(s);
      }
      const directDevice = {
        id: 'paired-dev-2',
        name: 'Pixel 9a',
        host: s.host || '192.168.1.51',
        port: 5555,
        workspace: '/workspace/app',
        formFactor: 'auto',
        resolvedFormFactor: 'phone',
        testPool: false,
        personal: true,
        androidFacts: { model: 'Pixel 9a', androidVersion: '15', sdk: 35, battery: { level: 82, charging: true } },
      };
      fleetDevices.push({
        serial: `${directDevice.host}:5555`,
        model: 'Pixel 9a',
        connected: true,
        kind: 'registered',
        state: 'connected',
        lease: null,
        device: directDevice,
        releaseUntil: null,
        use: { state: 'free' },
      });
      s.state = 'done';
      s.device = directDevice;
      return structuredClone(s);
    },
    async connect(id, body) {
      pairingCalls.push({ op: 'connect', id, body });
      const s = sessions.get(id);
      if (!s) throw Object.assign(new Error('not-found'), { code: 'pairing-session-not-found', status: 404 });
      const newDevice = {
        id: 'paired-dev-1',
        name: 'Galaxy S25',
        host: s.host || '192.168.1.50',
        port: 5555,
        workspace: '/workspace/app',
        formFactor: 'auto',
        resolvedFormFactor: 'phone',
        testPool: false,
        personal: true,
        androidFacts: { model: 'SM-S938B', androidVersion: '15', sdk: 35, battery: { level: 90, charging: false } },
      };
      fleetDevices.push({
        serial: `${newDevice.host}:5555`,
        model: 'SM-S938B',
        connected: true,
        kind: 'registered',
        state: 'connected',
        lease: null,
        device: newDevice,
        releaseUntil: null,
        use: { state: 'free' },
      });
      s.state = 'done';
      s.device = newDevice;
      return structuredClone(s);
    },
    cancel(id) {
      pairingCalls.push({ op: 'cancel', id });
      sessions.delete(id);
      return { ok: true };
    },
  };

  const app = express();
  app.use(express.json());
  app.get('/api/auth-status', (req, res) => res.json({ authenticated: auth.isAuthenticated(req), csrfToken: auth.getCsrfTokenForRequest(req) }));
  registerAndroidRoutes(app, {
    readSettings: () => ({}),
    fleet,
    devices,
    pairing,
    liveService: { start: async () => ({ id: 'l1' }), frame: async () => ({ width: 1, height: 1, orientation: 'portrait', jpeg: null }), control: async () => {}, input: async () => {}, stop: () => {} },
    testRunner: { list: () => [], get: () => null, start: async () => ({ ok: false }), stop: () => ({ ok: true }) },
    emulatorService: { status: async () => ({ emulatorAvailable: true, avds: [], kvm: { available: true }, running: [] }) },
    service: { list: async () => [], screenshot: async () => PNG },
    loadConfig: async () => ({ relativePath: '.cretli/android-test.json', config: { suites: {} } }),
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-android-panel workspace="/workspace/app"></cr-android-panel><cr-android-device-settings workspace="/workspace/app"></cr-android-device-settings><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));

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
  const requestedUrls = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => requestedUrls.push(req.url()));

  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('cr-android-lab')?.state?.fleetLoaded && document.querySelector('cr-android-device-settings')?.state?.fleetLoaded);

  // Fleet tile shows dedicated i18n label for the `pairing` lease owner.
  const existingTile = page.locator('[data-android-lab-tile="10.0.0.4:5555"]');
  assert.match(await existingTile.locator('[data-android-lab-lease="pairing"]').innerText(), /Pairing in progress/);

  // 1. Code mode -> paired-needs-connect-port -> connect -> done -> highlighted new tile.
  await page.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();

  const codeInput = page.locator('[data-pairing-code]');
  assert.equal(await codeInput.getAttribute('inputmode'), 'numeric');
  assert.equal(await codeInput.getAttribute('autocomplete'), 'off');

  await page.locator('[data-pairing-host]').fill('192.168.1.50');
  await page.locator('[data-pairing-port]').fill('37123');
  await codeInput.fill('654321');
  await page.locator('[data-pairing-submit]').click();

  // Transitioned to paired-needs-connect-port: only connect-port field is shown, no code input.
  await page.locator('[data-pairing-connect-step]').waitFor();
  assert.equal(await page.locator('[data-pairing-code]').count(), 0);
  assert.equal(await page.evaluate(() => document.querySelector('cr-android-pairing-wizard').state.code), '');
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage)), '{}');
  assert.doesNotMatch(page.url(), /654321/);

  await page.locator('[data-pairing-connect-port]').fill('42155');
  await page.locator('[data-pairing-connect]').click();

  await page.locator('[data-pairing-done-view]').waitFor();
  await page.locator('[data-pairing-done]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-pairing-wizard]'));

  // New tile is present, highlighted, with "personal, outside the test pool", and "Add to pool".
  const newTile = page.locator('[data-android-device="192.168.1.50:5555"]');
  await newTile.waitFor();
  assert.equal(await newTile.getAttribute('data-newly-paired'), 'true');
  assert.match(await newTile.locator('[data-android-device-new-banner]').innerText(), /personal, outside the test pool/i);

  // Android Lab no longer renders the paired banner or pairing controls (management moved to Settings).
  assert.equal(await page.locator('cr-android-lab [data-android-lab-pair], cr-android-lab [data-android-lab-new-banner]').count(), 0);

  // Clicking "Add to pool" patches testPool: true and hides the "outside the test pool" banner.
  await newTile.locator('[data-android-device-add-pool]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-device="192.168.1.50:5555"] [data-android-device-new-banner]'));
  assert.equal(await newTile.locator('[data-android-device-new-banner]').count(), 0);
  assert.deepEqual(patchedDevices, [{ id: 'paired-dev-1', patch: { testPool: true } }]);

  // 1b. Direct done path: supplying connectPort up front skips connect-port step and adds the tile.
  await page.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();
  await page.locator('[data-pairing-host]').fill('192.168.1.51');
  await page.locator('[data-pairing-port]').fill('37124');
  await page.locator('[data-pairing-code]').fill('223344');
  await page.locator('[data-pairing-connect-port]').fill('42156');
  await page.locator('[data-pairing-submit]').click();
  await page.locator('[data-pairing-done-view]').waitFor();
  assert.equal(await page.locator('[data-pairing-connect-step]').count(), 0);
  await page.locator('[data-pairing-done]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-pairing-wizard]'));
  const directTile = page.locator('[data-android-device="192.168.1.51:5555"]');
  await directTile.waitFor();
  assert.equal(await directTile.getAttribute('data-newly-paired'), 'true');

  // 2. QR mode: renders local <svg> without any request outside origin, shows countdown, cancel calls DELETE.
  await page.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();
  await page.locator('[data-pairing-tab="qr"]').click();
  await page.locator('[data-pairing-qr] svg').waitFor();
  await page.locator('[data-pairing-countdown]').waitFor();
  assert.equal(await page.locator('[data-pairing-qr] svg').count(), 1);
  assert.ok(requestedUrls.every((u) => u.startsWith(origin)), `Unexpected external requests: ${requestedUrls.filter((u) => !u.startsWith(origin)).join(', ')}`);

  await page.locator('[data-pairing-cancel]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-pairing-wizard]'));
  assert.ok(pairingCalls.some((c) => c.op === 'cancel'), 'cancel DELETE called');
  assert.equal(await page.evaluate(() => document.querySelector('cr-android-pairing-wizard').state.qrSvg), '');

  // 2b. Hostile QR SVG: allowlist rebuild strips script/style/feImage/a/use/on*/url() with zero script execution or off-origin requests.
  customQrSvg = [
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10" onload="window.__qrXss=\'onload\'" style="background:url(http://127.0.0.1:9/bg.png)">',
    '<style>@import url("http://127.0.0.1:9/evil.css");</style>',
    '<script>window.__qrXss="script"</script>',
    '<feImage href="http://127.0.0.1:9/evil.png"/>',
    '<a href="javascript:window.__qrXss=\'a\'"><rect width="2" height="2" fill="#000"/></a>',
    '<use href="http://127.0.0.1:9/evil.svg#x" xlink:href="http://127.0.0.1:9/evil2.svg#y"/>',
    '<rect width="10" height="10" fill="url(http://127.0.0.1:9/evil-fill)"/>',
    '<rect width="10" height="10" fill="#fff" onclick="window.__qrXss=\'click\'"/>',
    '<path fill="#000" d="M1,1h1v1h-1z"/>',
    '</svg>',
  ].join('');
  await page.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();
  await page.locator('[data-pairing-tab="qr"]').click();
  await page.locator('[data-pairing-qr] svg').waitFor();
  const hostileAudit = await page.evaluate(() => {
    const svg = document.querySelector('[data-pairing-qr] svg');
    const forbiddenTags = svg ? svg.querySelectorAll('script, style, feImage, a, use, foreignObject, image').length : -1;
    const forbiddenAttrs = [];
    if (svg) {
      for (const el of [svg, ...svg.querySelectorAll('*')]) {
        for (const attr of Array.from(el.attributes)) {
          if (/^on/i.test(attr.name) || attr.name === 'style' || attr.name === 'href' || attr.name === 'xlink:href' || /url\(/i.test(attr.value)) {
            forbiddenAttrs.push(`${el.tagName}:${attr.name}=${attr.value}`);
          }
        }
      }
    }
    return { xss: /** @type {any} */ (window).__qrXss, forbiddenTags, forbiddenAttrs };
  });
  assert.equal(hostileAudit.xss, undefined);
  assert.equal(hostileAudit.forbiddenTags, 0);
  assert.deepEqual(hostileAudit.forbiddenAttrs, []);
  assert.ok(requestedUrls.every((u) => u.startsWith(origin)), `Unexpected external requests: ${requestedUrls.filter((u) => !u.startsWith(origin)).join(', ')}`);
  customQrSvg = '';
  await page.locator('[data-pairing-cancel]').click();
  await page.waitForFunction(() => !document.querySelector('[data-android-pairing-wizard]'));

  // 3. mdns-unavailable: shows WSL NAT / networkingMode=mirrored explanation, no <svg>, "Use code" switches to code mode.
  qrMdnsAvailable = false;
  await page.locator('[data-android-device-pair]').click();
  await page.locator('[data-android-pairing-wizard]').waitFor();
  await page.locator('[data-pairing-tab="qr"]').click();
  await page.locator('[data-pairing-mdns-help]').waitFor();
  assert.equal(await page.locator('[data-pairing-qr] svg').count(), 0);
  const mdnsText = await page.locator('[data-pairing-mdns-help]').innerText();
  assert.match(mdnsText, /WSL2/i);
  assert.match(mdnsText, /networkingMode=mirrored/);

  await page.locator('[data-pairing-use-code]').click();
  await page.locator('[data-pairing-code-form]').waitFor();

  // 4. Narrow screen (390x844): dialog fits inside viewport without horizontal overflow.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(100);
  const dialogBox = await page.evaluate(() => {
    const dialog = document.querySelector('cr-android-pairing-wizard cr-dialog')?.shadowRoot?.querySelector('.dialog');
    const rect = dialog?.getBoundingClientRect();
    return rect ? { left: rect.left, right: rect.right, width: rect.width, innerWidth: window.innerWidth } : null;
  });
  assert.ok(dialogBox, 'dialog bounding box present');
  assert.ok(dialogBox.left >= 0 && dialogBox.right <= dialogBox.innerWidth + 1, `dialog overflows narrow viewport: ${JSON.stringify(dialogBox)}`);

  await page.locator('[data-pairing-cancel]').click();
  assert.deepEqual(pageErrors, []);
});
