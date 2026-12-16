/* global chrome -- setup code executes only in the disposable extension worker. */
// Real MV3 regression: emulation, interaction, diagnostics, sampled CPU tracing and encoded WebM.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { createFixture, ctxFor, OWNER } from './helpers/chrome-ext-fixture.js';

test('MV3 phone emulation, CPU trace and playable WebM while agent commands continue', {
  timeout: 45000, skip: !fs.existsSync(chromium.executablePath()),
}, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-advanced-'));
  const extension = path.join(dir, 'extension');
  fs.cpSync(new URL('../extensions/cretli-chrome', import.meta.url), extension, { recursive: true });
  // Grant APIs only in this disposable test installation, never in the user's profile.
  const manifestFile = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.permissions.push('webRequest');
  manifest.optional_permissions = [];
  manifest.host_permissions = ['https://example.com/*', 'http://127.0.0.1/*'];
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const fx = await createFixture();
  let context;
  fx.server.on('request', (_req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, version: manifest.version, downloadPath: `/extensions/cretli-chrome-${manifest.version}.zip`, sha256: 'a'.repeat(64) })); });
  try {
    context = await chromium.launchPersistentContext(path.join(dir, 'profile'), { headless: true, channel: 'chromium',
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
    const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
    const id = new URL(worker.url()).host;
    await context.route('https://example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<meta name="viewport" content="width=device-width,initial-scale=1"><style>body{background:#eee}button{padding:30px}</style><button id="target" onclick="this.textContent=\'Clicked\';console.log(\'test event\')">Click me</button>' }));
    const options = await context.newPage();
    await options.goto(`chrome-extension://${id}/options.html`);
    await options.locator('#url').fill(fx.url);
    await options.locator('#code').fill(fx.store.createPairingCode(OWNER).code);
    fx.store.approveDomain(OWNER, 'example.com', { interact: true });
    fx.store.setDiagnosticsEnabled(OWNER, true);
    await options.locator('#pair').click();
    await options.waitForFunction(() => document.getElementById('state').textContent === 'Paired and connected.');
    const run = (name, args, extra) => fx.bridge.execute(ctxFor(extra), name, args);
    // Test setup represents the human's opt-in in the real extension popup.
    await worker.evaluate(() => chrome.storage.local.set({ advancedEnabled: true }));
    const opened = await run('open_url', { url: 'https://example.com' });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const tabId = opened.data.tabId;
    const page = context.pages().find((item) => item.url().startsWith('https://example.com'));
    await page.setContent('<meta name="viewport" content="width=device-width,initial-scale=1"><button id="target" onclick="this.textContent=\'Clicked\';console.log(\'test event\')">Click me</button>');
    const mobile = await run('emulate_device', { tabId, preset: 'phone' });
    assert.equal(mobile.ok, true, JSON.stringify(mobile));
    assert.equal(await page.evaluate(() => innerWidth), 390);
    assert.equal(await page.evaluate(() => navigator.maxTouchPoints), 5);
    const diagnostics = await run('diagnostics_session', { tabId, action: 'start', channels: ['console', 'performance'], duration_ms: 15000 });
    assert.equal(diagnostics.ok, true, JSON.stringify(diagnostics));
    const recorded = await run('record_session', { tabId, action: 'start', duration_ms: 15000 });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    const denied = await run('record_session', { tabId, action: 'stop', session_id: recorded.data.session_id }, { chatId: 'other-chat' });
    assert.equal(denied.error?.code, 'E_NO_SESSION', 'another chat cannot consume the recording');
    await context.route('https://unrelated.example.net/**', (route) => route.fulfill({ contentType: 'text/html', body: '<title>Unrelated tab</title>' }));
    const unrelated = await context.newPage();
    await unrelated.goto('https://unrelated.example.net/');
    const profile = await run('profile_session', { tabId, action: 'start', duration_ms: 15000 });
    assert.equal(profile.ok, true, JSON.stringify(profile));
    const click = await run('click', { tabId, selector: '#target' });
    assert.equal(click.ok, true, JSON.stringify(click));
    await page.waitForFunction(() => document.getElementById('target').textContent === 'Clicked');
    await page.evaluate(() => { const end = performance.now() + 150; while (performance.now() < end) Math.sqrt(Math.random()); });
    await unrelated.evaluate(() => performance.mark('PRIVATE_UNRELATED_RENDERER_MARKER'));
    const profiled = await run('profile_session', { tabId, action: 'stop', session_id: profile.data.session_id });
    assert.equal(profiled.ok, true, JSON.stringify(profiled));
    assert.ok(profiled.data.cpu_samples > 0);
    const trace = JSON.parse(fs.readFileSync(profiled.data.files[0].path, 'utf8'));
    assert.ok(trace.traceEvents.some((e) => e.name === 'ProfileChunk' && e.args?.data?.cpuProfile?.samples?.length));
    assert.ok(trace.traceEvents.some((e) => e.name === 'FunctionCall'));
    assert.ok(!JSON.stringify(trace).includes('PRIVATE_UNRELATED_RENDERER_MARKER'));
    await unrelated.close();
    const logs = await run('diagnostics_session', { tabId, action: 'stop', session_id: diagnostics.data.session_id });
    assert.equal(logs.ok, true, JSON.stringify(logs));
    assert.ok(logs.data.console.entries.some((entry) => entry.text.includes('test event')));
    const stopped = await run('record_session', { tabId, action: 'stop', session_id: recorded.data.session_id });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.ok(stopped.data.files[0].size > 100);
    const video = stopped.data.files[0];
    assert.equal(video.mime, 'video/webm');
    assert.equal(fs.readFileSync(video.path).subarray(0, 4).toString('hex'), '1a45dfa3');
    const preview = await context.newPage();
    const encoded = fs.readFileSync(video.path).toString('base64');
    await preview.setContent(`<video src="data:video/webm;base64,${encoded}"></video>`);
    await preview.locator('video').evaluate((element) => new Promise((resolve, reject) => {
      element.onloadeddata = resolve; element.onerror = () => reject(new Error('WebM decode failed'));
      if (element.readyState >= 2) resolve();
    }));
    assert.ok(await preview.locator('video').evaluate((element) => element.videoWidth > 0 && element.videoHeight > 0));
    const desktop = await run('emulate_device', { tabId, preset: 'desktop' });
    assert.equal(desktop.ok, true, JSON.stringify(desktop));
    assert.equal(await page.evaluate(() => navigator.maxTouchPoints), 0);
    const interrupted = await run('record_session', { tabId, action: 'start', duration_ms: 10000 });
    assert.equal(interrupted.ok, true, JSON.stringify(interrupted));
    const interruptedProfile = await run('profile_session', { tabId, action: 'start', duration_ms: 10000 });
    assert.equal(interruptedProfile.ok, true, JSON.stringify(interruptedProfile));
    await context.route('https://outside.example.com/**', (route) => route.fulfill({ contentType: 'text/html', body: 'Outside the approved host' }));
    await page.goto('https://outside.example.com/');
    const cancelled = await run('record_session', { tabId, action: 'status', session_id: interrupted.data.session_id });
    assert.equal(cancelled.error?.code, 'E_DOMAIN_NOT_ALLOWED');
    const profileCancelled = await run('profile_session', { tabId, action: 'status', session_id: interruptedProfile.data.session_id });
    assert.equal(profileCancelled.error?.code, 'E_DOMAIN_NOT_ALLOWED');
  } finally {
    await context?.close();
    await fx.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
