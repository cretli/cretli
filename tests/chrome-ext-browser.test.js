/* global chrome -- evaluated inside chrome://extensions, where the extension API exists. */
// Real MV3 messaging regression: popup and options must coexist in one profile.
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFixture, ctxFor, OWNER } from './helpers/chrome-ext-fixture.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = path.join(root, 'extensions/cretli-chrome');
const chromeUnavailable = fs.existsSync(chromium.executablePath()) ? false
  : 'Real Chrome/Chromium unavailable: install the Playwright Chromium binary to run MV3 e2e.';

test('MV3 popup gets status while Options is open, without JavaScript errors', { timeout: 30000, skip: chromeUnavailable }, async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-extension-browser-'));
  let context;
  const fx = await createFixture();
  fx.server.on('request', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/health' ? { ok: true } : {
      version: '0.2.2', downloadPath: '/extensions/cretli-chrome-0.2.2.zip', sha256: 'a'.repeat(64),
    }));
  });
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 5000 });
    const id = new URL(worker.url()).host;
    const errors = [];
    const options = await context.newPage();
    options.on('pageerror', (error) => errors.push(error.message));
    await options.goto(`chrome-extension://${id}/options.html`);
    await options.locator('#url').waitFor();
    const popup = await context.newPage();
    popup.on('pageerror', (error) => errors.push(error.message));
    await popup.goto(`chrome-extension://${id}/popup.html`);
    await popup.waitForFunction(() => document.getElementById('version').textContent !== '-', null, { timeout: 5000 }).catch(() => { throw new Error(JSON.stringify(errors)); });
    assert.equal(await popup.locator('#paired').textContent(), 'no');
    assert.equal(await popup.locator('#connected').textContent(), 'no');
    // Pre-approve the optional loopback host in this disposable browser profile.
    // Chrome's permission prompt is browser chrome, outside the page DOM.
    const admin = await context.newPage();
    await admin.goto('chrome://extensions/');
    await admin.evaluate((extensionId) => new Promise((resolve, reject) => {
      chrome.developerPrivate.addHostPermission(extensionId, 'http://127.0.0.1/*', () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    }), id);
    await admin.close();
    await options.locator('#url').fill(fx.url);
    await options.locator('#code').fill(fx.store.createPairingCode(OWNER).code);
    fx.store.approveDomain(OWNER, 'example.com');
    await options.locator('#pair').click();
    await options.waitForFunction(() => document.getElementById('state').textContent === 'Paired and connected.', null, { timeout: 5000 });
    await popup.waitForFunction(() => document.getElementById('connected').textContent === 'yes');
    assert.equal(fx.bridge.status(OWNER).connected, true);
    const reported = fx.bridge.status(OWNER).extensionStatus;
    assert.equal(reported.version, JSON.parse(fs.readFileSync(path.join(extension, 'manifest.json'), 'utf8')).version);
    assert.equal(reported.webRequest, false, 'optional permission is not granted by installation');
    await popup.locator('#check-update').click();
    await popup.waitForFunction(() => document.getElementById('update-state').textContent === 'You have the latest version.', null, { timeout: 5000 });
    await popup.screenshot({ path: path.join(os.tmpdir(), 'cretli-extension-022-popup.png') });

    // Exercise command replies while both UI contexts remain registered.
    await popup.locator('#kill').click();
    await popup.waitForFunction(() => document.getElementById('killed').textContent === 'ON');
    await popup.locator('#resume').click();
    await popup.waitForFunction(() => document.getElementById('killed').textContent === 'off');
    await options.evaluate(() => chrome.runtime.sendMessage({ type: 'status' }).catch(() => {}));
    assert.deepEqual(errors, []);

    // Simulate an unavailable worker: never expose raw TypeErrors or enable
    // actions that depend on a missing status.
    const unavailable = await context.newPage();
    unavailable.on('pageerror', (error) => errors.push(error.message));
    await unavailable.addInitScript(() => { chrome.runtime.sendMessage = async () => undefined; });
    await unavailable.goto(`chrome-extension://${id}/popup.html`);
    await unavailable.waitForFunction(() => document.getElementById('connection-error').textContent.includes('Reload Cretli'));
    assert.equal(await unavailable.locator('#check-update').isDisabled(), true);
    assert.deepEqual(errors, []);
  } finally {
    await context?.close();
    await fx.close();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});

test('real Chrome rejects capture without a user gesture', { timeout: 30000, skip: chromeUnavailable }, async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-capture-profile-'));
  const tmpExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-capture-extension-'));
  let context;
  const fx = await createFixture();
  fx.server.on('request', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/health' ? { ok: true } : {
      version: '0.2.2', downloadPath: '/extensions/cretli-chrome-0.2.2.zip', sha256: 'a'.repeat(64),
    }));
  });
  try {
    fs.cpSync(extension, tmpExtDir, { recursive: true });
    const manifestPath = path.join(tmpExtDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // The test copy requests this host at load time; the shipped extension keeps optional host permissions.
    manifest.host_permissions = ['https://example.com/*'];
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true,
      args: [`--disable-extensions-except=${tmpExtDir}`, `--load-extension=${tmpExtDir}`],
    });
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 5000 });
    const id = new URL(worker.url()).host;
    const admin = await context.newPage();
    await admin.goto('chrome://extensions/');
    await admin.evaluate((extensionId) => new Promise((resolve, reject) => {
      chrome.developerPrivate.addHostPermission(extensionId, 'http://127.0.0.1/*', () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    }), id);
    await admin.close();
    const options = await context.newPage();
    await options.goto(`chrome-extension://${id}/options.html`);
    await options.locator('#url').fill(fx.url);
    await options.locator('#code').fill(fx.store.createPairingCode(OWNER).code);
    fx.store.approveDomain(OWNER, 'example.com');
    await options.locator('#pair').click();
    await options.waitForFunction(() => document.getElementById('state').textContent === 'Paired and connected.', null, { timeout: 5000 });

    let routeHits = 0;
    await context.route('https://example.com/**', (route) => {
      routeHits += 1;
      return route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>t</title><p>capture test</p>' });
    });
    const agentTab = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://example.com/' });
    assert.equal(agentTab.ok, true, JSON.stringify(agentTab));
    assert.ok(routeHits > 0, 'Playwright route should intercept the extension-created agent tab');
    const focused = await fx.bridge.execute(ctxFor(), 'focus_tab', { tabId: agentTab.data.tabId });
    assert.equal(focused.ok, true, JSON.stringify(focused));
    const noGesture = await fx.bridge.execute(ctxFor(), 'capture_tab', { tabId: agentTab.data.tabId });
    assert.equal(noGesture.ok, false);
    assert.equal(noGesture.error.code, 'E_CAPTURE_NEEDS_GESTURE');
  } finally {
    await context?.close();
    await fx.close();
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(tmpExtDir, { recursive: true, force: true });
  }
});

const INVOICE_PAGE = `<!doctype html><title>invoices</title>
<button id="inv">Invoice</button><button id="saveas">Save as</button><button id="noop">Nothing</button>
<script>
  const pdf = (label) => '%PDF-1.4\\n% ' + label + '\\n' + 'x'.repeat(2048) + '\\n%%EOF\\n';
  document.getElementById('inv').addEventListener('click', () => {
    // The agent click carries no user activation; the extension relies on that.
    if (navigator.userActivation.isActive || navigator.userActivation.hasBeenActive) console.log('unexpected-activation');
    const url = URL.createObjectURL(new Blob([pdf('one')], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'invoice-1.pdf';
    document.body.append(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
  document.getElementById('saveas').addEventListener('click', () => {
    // FileSaver.js style: detached anchor and a synthetic MouseEvent.
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([pdf('two')], { type: 'application/pdf' }));
    a.download = 'invoice-2.pdf';
    a.dispatchEvent(new MouseEvent('click'));
  });
  const variant = new URLSearchParams(location.search).get('v');
  if (variant === 'patched') {
    // Page code that blinds the MAIN-world activation flags before arming.
    Object.defineProperty(UserActivation.prototype, 'isActive', { get: () => false, configurable: true });
    Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get: () => false, configurable: true });
  }
  if (variant) {
    // Registered before the command arms: runs ahead of the extension's listeners.
    window.addEventListener('keydown', (event) => {
      if (variant !== 'plain') event.stopImmediatePropagation();
      if (variant === 'open') window.open('about:blank');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([pdf('user')], { type: 'application/pdf' }));
      a.download = 'user.pdf';
      a.click();
    }, true);
  }
  // Tells the test (through the console, never through a user gesture) when the hook is
  // armed: the extension exposes no global, so watch the wrapped prototype instead.
  const nativeClick = HTMLElement.prototype.click;
  const timer = setInterval(() => {
    if (HTMLElement.prototype.click !== nativeClick) { console.log('cretli-armed'); clearInterval(timer); }
  }, 20);
</script>`;

/**
 * The extension opens the agent tab before Playwright's per-page interception is
 * attached, so the first load can miss `context.route`. Reloading through Playwright
 * (a navigation, not a user gesture) serves the routed test page in the same tab.
 */
async function routedAgentPage(context, url) {
  let page = null;
  for (let i = 0; i < 100 && !page; i += 1) {
    page = context.pages().find((candidate) => candidate.url() === url) || null;
    if (!page) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(page, `agent tab ${url} is visible to Playwright`);
  // No locator/evaluate afterwards: Playwright evaluations count as a user gesture.
  await page.goto(url, { waitUntil: 'load' });
  return page;
}

const pdfBody = (label) => `%PDF-1.4\n% ${label}\n${'x'.repeat(2048)}\n%%EOF\n`;

test('real Chrome: read/wireframe then agent click on blob invoice buttons delivers the PDF without Chrome downloads; user keys make it ambiguous', { timeout: 90000, skip: chromeUnavailable }, async () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-blob-profile-'));
  const tmpExtDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-blob-extension-'));
  const downloadsPath = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-blob-chrome-downloads-'));
  let context;
  const fx = await createFixture();
  fx.server.on('request', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/health' ? { ok: true } : {
      version: '0.2.2', downloadPath: '/extensions/cretli-chrome-0.2.2.zip', sha256: 'a'.repeat(64),
    }));
  });
  try {
    fs.cpSync(extension, tmpExtDir, { recursive: true });
    const manifestPath = path.join(tmpExtDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // Test-only host grant at load time; no `downloads` permission is added.
    manifest.host_permissions = ['https://example.com/*'];
    assert.ok(!manifest.permissions.includes('downloads'));
    fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    context = await chromium.launchPersistentContext(profile, {
      channel: 'chromium', headless: true, acceptDownloads: true, downloadsPath,
      args: [`--disable-extensions-except=${tmpExtDir}`, `--load-extension=${tmpExtDir}`],
    });
    const chromeDownloads = [];
    context.on('page', (page) => page.on('download', (download) => chromeDownloads.push(download.suggestedFilename())));
    for (const page of context.pages()) page.on('download', (download) => chromeDownloads.push(download.suggestedFilename()));
    let worker = context.serviceWorkers()[0];
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 5000 });
    const id = new URL(worker.url()).host;
    const admin = await context.newPage();
    await admin.goto('chrome://extensions/');
    await admin.evaluate((extensionId) => new Promise((resolve, reject) => {
      chrome.developerPrivate.addHostPermission(extensionId, 'http://127.0.0.1/*', () => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve();
      });
    }), id);
    await admin.close();
    fx.store.approveDomain(OWNER, 'example.com', { interact: true });
    const options = await context.newPage();
    await options.goto(`chrome-extension://${id}/options.html`);
    await options.locator('#url').fill(fx.url);
    await options.locator('#code').fill(fx.store.createPairingCode(OWNER).code);
    await options.locator('#pair').click();
    await options.waitForFunction(() => document.getElementById('state').textContent === 'Paired and connected.', null, { timeout: 5000 });
    let routeHits = 0;
    await context.route('https://example.com/**', (route) => {
      routeHits += 1;
      return route.fulfill({ status: 200, contentType: 'text/html', body: INVOICE_PAGE });
    });

    const opened = await fx.bridge.execute(ctxFor(), 'open_url', { url: 'https://example.com/invoices' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const tabId = opened.data.tabId;
    const agentPage = await routedAgentPage(context, 'https://example.com/invoices');
    const pageLog = [];
    agentPage.on('console', (message) => pageLog.push(message.text()));
    assert.ok(routeHits > 0);
    const read = await fx.bridge.execute(ctxFor(), 'page_read', { tabId, mode: 'text' });
    assert.equal(read.ok, true, JSON.stringify(read));
    assert.match(read.data.text, /Invoice/);
    const wireframe = await fx.bridge.execute(ctxFor(), 'page_read', { tabId, mode: 'wireframe' });
    assert.equal(wireframe.ok, true, JSON.stringify(wireframe));
    const nodes = (items) => items.flatMap((item) => [item, ...nodes(item.children || [])]);
    const invoice = nodes(wireframe.data.nodes).find((item) => item.ref && [item.text, item.name, item.label].includes('Invoice'));
    assert.ok(invoice?.ref, JSON.stringify(wireframe.data));
    for (const [selector, name, label] of [['#inv', 'invoice-1.pdf', 'one'], ['#saveas', 'invoice-2.pdf', 'two']]) {
      const out = await fx.bridge.execute(ctxFor(), 'click', { tabId, ...(selector === '#inv' ? { ref: invoice.ref } : { selector }), expect_download: true, download_timeout_ms: 15000 });
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.data.clicked, true);
      const [file] = out.data.files;
      assert.equal(file.name, name);
      assert.equal(file.mime, 'application/pdf');
      assert.equal(file.sourceHost, 'example.com');
      assert.equal(file.sha256, crypto.createHash('sha256').update(pdfBody(label)).digest('hex'));
      assert.equal(fs.readFileSync(file.path, 'utf8'), pdfBody(label));
    }
    assert.ok(agentPage, 'the agent tab is visible to Playwright');
    // A click that creates no blob download ends with E_TIMEOUT and reports that it clicked.
    const noBlobTimeout = await fx.bridge.execute(ctxFor(), 'click', { tabId, selector: '#noop', expect_download: true, download_timeout_ms: 1000 });
    assert.equal(noBlobTimeout.error.code, 'E_TIMEOUT');
    assert.equal(noBlobTimeout.error.clicked, true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.ok(!pageLog.includes('unexpected-activation'), pageLog.join('\n'));
    assert.deepEqual(chromeDownloads, [], 'Chrome download manager never started');
    assert.deepEqual(fs.readdirSync(downloadsPath), [], 'no file (or .crdownload) in the profile download directory');

    // Regression: page keydown capture listeners registered before arming (plain, stopImmediatePropagation,
    // stopImmediatePropagation + activation consumed by window.open) on tabs without prior activation.
    for (const variant of ['plain', 'stop', 'open', 'patched']) {
      const url = `https://example.com/keys?v=${variant}`;
      const tab = await fx.bridge.execute(ctxFor(), 'open_url', { url });
      assert.equal(tab.ok, true, JSON.stringify(tab));
      const page = await routedAgentPage(context, url);
      const armed = page.waitForEvent('console', { predicate: (message) => message.text() === 'cretli-armed', timeout: 10000 });
      const userDownload = page.waitForEvent('download', { timeout: 10000 });
      const command = fx.bridge.execute(ctxFor(), 'click', { tabId: tab.data.tabId, selector: '#noop', expect_download: true, download_timeout_ms: 15000 });
      await armed;
      // Let the link step and the agent click finish before the user key.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await page.keyboard.press('a');
      const out = await command;
      assert.equal(out.ok, false, `${variant}: ${JSON.stringify(out)}`);
      assert.equal(out.error.code, 'E_DOWNLOAD_AMBIGUOUS', variant);
      const download = await userDownload;
      assert.equal(download.suggestedFilename(), 'user.pdf', `${variant}: the user's download was not held back`);
    }
  } finally {
    await context?.close();
    await fx.close();
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(tmpExtDir, { recursive: true, force: true });
    fs.rmSync(downloadsPath, { recursive: true, force: true });
  }
});
