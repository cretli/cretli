/* global chrome -- evaluated inside chrome://extensions, where the extension API exists. */
// Real MV3 messaging regression: popup and options must coexist in one profile.
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createFixture, OWNER } from './helpers/chrome-ext-fixture.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = path.join(root, 'extensions/cretli-chrome');

test('MV3 popup gets status while Options is open, without JavaScript errors', { timeout: 30000 }, async () => {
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
    await options.locator('#pair').click();
    await options.waitForFunction(() => document.getElementById('state').textContent === 'Paired and connected.', null, { timeout: 5000 });
    await popup.waitForFunction(() => document.getElementById('connected').textContent === 'yes');
    assert.equal(fx.bridge.status(OWNER).connected, true);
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
