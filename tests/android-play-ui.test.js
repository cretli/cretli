import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PlayVault } from '../lib/android/play/vault.js';
import { AutoApprove, trustScope } from '../lib/android/play/auto-approve.js';
async function pick(page, field, value) {
  await field.click();
  await page.locator(`[role="option"][data-value="${value}"]:visible`).click();
}
const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE;
test('Play UI shows unconfigured/connected/review/unknown states and clears workspace credentials', { skip: !bundle, timeout: 60000 }, async t => {
  let status = { configured: false, connected: false, signingConfigured: false }, submitted = 0, applyCount = 0, previewCount = 0, applyBody;
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true, ...status }));
  app.get('/api/devices/android/play/release-defaults', (req, res) => req.query.workspaceFolder === '/other' ? res.status(500).json({ error: 'defaults-unavailable' }) : res.json({ ok: true, packageName: 'pl.example.app', notes: { 'pl-PL': 'Domyślne PL', 'en-US': 'Default EN' }, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: true, oauthFile: true, apps: ['demo'] }));
  app.post('/api/devices/android/play/catalog', (_req, res) => res.json({ ok: true, catalog: { tracks: [{ releases: [{ versionCodes: ['4', '19'] }] }], bundles: [{ versionCode: 23 }] } }));
  app.post('/api/devices/android/play/import/preview', (_req, res) => { previewCount++; res.json({ ok: true, previewId: `preview-${previewCount}`, oauth: { clientId: 'public.apps.googleusercontent.com', redirectUri: 'https://cretli.example/api/devices/android/play/callback', change: 'replace' }, signing: { slug: 'demo', alias: 'upload', fingerprint: 'AA:BB', replacesFingerprint: null } }); });
  app.post('/api/devices/android/play/import/apply', (req, res) => { applyCount++; applyBody = req.body; if (applyCount === 1) return res.status(409).json({ error: 'import-preview-stale' }); if (applyCount === 3) return res.status(503).json({ error: 'secret-store-write-unconfirmed' }); if (applyCount === 4) return res.status(409).json({ error: 'import-source-changed' }); status = { ...status, configured: true, signingConfigured: true, fingerprint: 'AA:BB' }; res.json({ ok: true, state: 'imported', oauth: { change: 'new' }, signing: { fingerprint: 'AA:BB' } }); });
  app.post('/api/devices/android/play/submit', (req, res) => { submitted++; assert.equal(req.body.confirm, 'SUBMIT PRODUCTION'); res.status(502).json({ error: 'google-request-outcome-unknown' }); });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve)); t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.ok);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.importSources?.available);
  assert.match(await page.locator('cr-play-panel').innerText(), /Not configured/);
  assert.equal(await page.getByRole('button', { name: 'Connect Google Play', exact: true }).isDisabled(), true);
  status.openRequest = { state: 'pending', chatId: 'chat-1', action: 'prepare', versionName: '1.2', versionCode: 12, track: 'internal' };
  await page.getByRole('button', { name: 'Refresh status' }).click();
  const card = page.locator('[data-play-request]');
  await card.waitFor();
  assert.match(await card.innerText(), /Awaiting approval/);
  assert.match(await card.innerText(), /1.2 .*12/);
  await card.getByRole('button', { name: 'Go to chat' }).click();
  assert.equal(submitted, 0);
  status = { configured: true, connected: true, signingConfigured: true, release: { id: 'r', hash: 'a'.repeat(64), packageName: 'pl.example.app', versionCode: 12, versionName: '1.2', state: 'ready', fingerprint: 'public cert', notes: { 'pl-PL': 'Poprawki', 'en-US': 'Fixes' } } };
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await page.locator('[data-play-ready]').waitFor();
  assert.equal(await card.count(), 0);
  await page.getByRole('button', { name: 'Read Play tracks and version codes' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').querySelector('[name=versionCode]')?.value === '24');
  assert.equal(await page.locator('[name=track]').evaluate(el => el.value), 'internal');
  assert.equal(await page.locator('[name=packageName]').locator('input').inputValue(), 'pl.example.app');
  assert.equal(await page.locator('[name=pl]').locator('textarea').inputValue(), 'Domyślne PL');
  await page.getByText('Import from server', { exact: true }).click();
  await page.getByRole('button', { name: 'Preview import' }).click();
  await page.locator('[data-import-review]').waitFor();
  assert.match(await page.locator('[data-import-review]').innerText(), /upload/);
  assert.match(await page.locator('[data-import-review]').innerText(), /AA:BB/);
  assert.match(await page.locator('[data-import-review]').innerText(), /Replacing OAuth client/);
  assert.match(await page.locator('[data-import-review]').innerText(), /Connect again and grant consent/);
  assert.doesNotMatch(await page.locator('[data-import-review]').innerText(), /\breplace\b/);
  await page.getByRole('button', { name: 'Approve import' }).click();
  await page.getByRole('alert').filter({ hasText: 'Preview the import again' }).waitFor();
  assert.equal(await page.locator('[data-import-review]').count(), 0);
  assert.deepEqual(applyBody, { previewId: 'preview-1' });
  await page.getByRole('button', { name: 'Preview import' }).click();
  await page.locator('[data-import-review]').waitFor();
  await page.getByRole('button', { name: 'Approve import' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.status.fingerprint === 'AA:BB');
  assert.deepEqual(applyBody, { previewId: 'preview-2' });
  for (const [number, message] of [[3, 'Import data was saved'], [4, 'Preview the import again']]) {
    await page.getByRole('button', { name: 'Preview import' }).click();
    await page.locator('[data-import-review]').waitFor();
    await page.getByRole('button', { name: 'Approve import' }).click();
    await page.getByRole('alert').filter({ hasText: message }).waitFor();
    assert.equal(await page.locator('[data-import-review]').count(), 0);
    assert.deepEqual(applyBody, { previewId: `preview-${number}` });
  }
  await page.locator('[data-play-review]').waitFor();
  assert.match(await page.locator('[data-play-review]').innerText(), /pl.example.app/);
  assert.match(await page.locator('[data-play-review]').innerText(), /Poprawki/);
  await page.locator('[name=confirmation]').locator('input').fill('SUBMIT PRODUCTION');
  await page.getByRole('button', { name: 'Submit production release', exact: true }).click();
  await page.getByRole('alert').filter({ hasText: 'google-request-outcome-unknown' }).waitFor(); assert.equal(submitted, 1);
  status.release.state = 'submission-unknown';
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.status.release.state === 'submission-unknown');
  assert.equal(await page.getByRole('button', { name: 'Submit production release', exact: true }).isDisabled(), true);
  await page.evaluate(() => { const p = document.querySelector('cr-play-panel'); p.s.importPreview = { previewId: 'old-folder' }; p.querySelector('[name=clientSecret]').value = 'private'; p.workspace = '/other'; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.workspace === '/other' && !document.querySelector('cr-play-panel').s.busy);
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.importSources?.available === true);
  assert.equal(await page.locator('[name=clientSecret]').evaluate(e => e.value), '');
  assert.equal(await page.locator('[name=packageName]').locator('input').inputValue(), '');
  assert.equal(await page.locator('[name=pl]').locator('textarea').inputValue(), '');
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.defaults), null);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.importPreview), null);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.importSources.available), true);
  await page.evaluate(() => { document.querySelector('cr-play-panel').workspace = ''; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.workspace === '');
  assert.equal(await page.getByRole('button', { name: 'Refresh status' }).isDisabled(), true);
  assert.deepEqual(errors, []);
});

test('Play UI keeps status and release form available when server import is not configured', { skip: !bundle, timeout: 60000 }, async t => {
  let statusRequests = 0;
  const app = express();
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => { statusRequests++; res.json({ ok: true, configured: false, connected: false, signingConfigured: false }); });
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: 'pl.example.app', notes: { 'pl-PL': 'Domyślne PL', 'en-US': 'Default EN' }, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false, reason: 'import-not-configured' }));
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.importSources?.available === false);
  const panel = page.locator('cr-play-panel');
  await panel.getByText('Import from server', { exact: true }).click();
  assert.match(await panel.innerText(), /Server import is not configured or available/);
  assert.equal(await panel.locator('[name=importSlug]').count(), 0);
  assert.equal(await panel.getByRole('button', { name: 'Preview import' }).count(), 0);
  assert.equal(await panel.getByRole('alert').count(), 0);
  assert.match(await panel.locator('[role=status]').first().innerText(), /Not configured/);
  assert.equal(await panel.locator('[name=packageName]').count(), 1);
  assert.equal(await panel.getByRole('button', { name: /prepare review/i }).count(), 1);
  const requestsBeforeRefresh = statusRequests;
  const refreshResponse = page.waitForResponse(response => response.url().includes('/api/devices/android/play/status'));
  await panel.getByRole('button', { name: 'Refresh status' }).click();
  await refreshResponse;
  assert.equal(statusRequests, requestsBeforeRefresh + 1);
});

test('Play UI renders source labels, override/reset flow, always-on disconnect actions/warning, and import target', { skip: !bundle, timeout: 60000 }, async t => {
  const sharedClientId = 'shared.apps.googleusercontent.com';
  const redirectUri = 'https://cretli.example/api/devices/android/play/callback';
  const statuses = {
    '/none': { configured: false, connected: false, oauthSource: 'none', clientId: null, redirectUri: null, installationOAuth: null, signingConfigured: false },
    '/app-b': { configured: true, connected: true, oauthSource: 'inherited', clientId: sharedClientId, redirectUri, installationOAuth: { clientId: sharedClientId, redirectUri }, signingConfigured: true },
    '/app-a': { configured: true, connected: true, oauthSource: 'own', clientId: sharedClientId, redirectUri, installationOAuth: { clientId: sharedClientId, redirectUri }, signingConfigured: true },
  };
  const configureCalls = [], disconnectCalls = [], previewCalls = [];
  let resetCalls = 0;

  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (req, res) => res.json({ ok: true, ...(statuses[req.query.workspaceFolder] || statuses['/none']) }));
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: null, notes: {}, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: true, oauthFile: true, apps: ['demo'] }));
  const callbackUrl = redirectUri + '?state=test&code=example';
  app.post('/api/devices/android/play/oauth/connect', (_req, res) => res.json({ authorizationUrl: '/fake-google' }));
  app.get('/fake-google', (_req, res) => res.send('Consent'));
  app.post('/api/devices/android/play/oauth/complete', (req, res) => {
    if (req.body.callbackUrl !== callbackUrl) return res.status(400).json({ error: 'invalid-oauth-url' });
    statuses[req.query.workspaceFolder].connected = true;
    res.json({ ok: true, state: 'connected' });
  });
  app.post('/api/devices/android/play/oauth/configure', (req, res) => {
    configureCalls.push({ folder: req.query.workspaceFolder, body: req.body });
    if (req.body.target === 'folder') {
      statuses[req.query.workspaceFolder] = {
        ...statuses[req.query.workspaceFolder],
        configured: true, connected: false, oauthSource: 'own',
        clientId: req.body.clientId, redirectUri: req.body.redirectUri,
      };
    } else if (req.body.target === 'installation') {
      statuses['/none'] = {
        ...statuses['/none'],
        configured: true, connected: false, oauthSource: 'inherited',
        clientId: req.body.clientId, redirectUri: req.body.redirectUri,
        installationOAuth: { clientId: req.body.clientId, redirectUri: req.body.redirectUri },
      };
    }
    res.json({ ok: true, state: 'configured', target: req.body.target });
  });
  app.post('/api/devices/android/play/oauth/reset', (req, res) => {
    resetCalls++;
    const ws = req.query.workspaceFolder;
    statuses[ws] = {
      ...statuses[ws],
      configured: true, connected: false, oauthSource: 'inherited',
      clientId: sharedClientId, redirectUri,
    };
    res.json({ ok: true, state: 'reset' });
  });
  app.post('/api/devices/android/play/oauth/disconnect', (req, res) => {
    disconnectCalls.push({ folder: req.query.workspaceFolder, body: req.body });
    statuses[req.query.workspaceFolder] = { ...statuses[req.query.workspaceFolder], connected: false };
    res.json({ ok: true, revoked: !!req.body?.revoke });
  });
  app.post('/api/devices/android/play/import/preview', (req, res) => {
    previewCalls.push(req.body);
    res.json({
      ok: true, previewId: `p-${previewCalls.length}`,
      oauth: { clientId: sharedClientId, redirectUri, target: req.body.oauthTarget || 'folder', change: 'new' },
      signing: { slug: 'demo', alias: 'upload', fingerprint: 'AA:BB', replacesFingerprint: null },
    });
  });
  app.post('/api/devices/android/play/import/apply', (_req, res) => {
    res.json({
      ok: true, state: 'partial',
      parts: { oauth: { status: 'imported', target: 'installation' }, signing: { status: 'failed', error: 'play-operation-failed', target: 'folder' } },
      oauth: { clientId: sharedClientId, target: 'installation', change: 'new' },
      signing: null,
    });
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel workspace="/none"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.ok);

  const panel = page.locator('cr-play-panel');
  // 1. Source label for 'none' + saving installation defaults from installation section
  assert.equal(await panel.locator('[data-oauth-source]').getAttribute('data-oauth-source'), 'none');
  assert.match(await panel.locator('[data-oauth-source]').innerText(), /Not configured/);
  await panel.locator('[data-installation-oauth]').getByText('Installation OAuth defaults', { exact: true }).click();
  await panel.locator('[name=installClientId]').locator('input').fill(sharedClientId);
  await panel.locator('[name=installClientSecret]').locator('input').fill('install-secret');
  await panel.locator('[name=installRedirectUri]').locator('input').fill(redirectUri);
  await panel.getByRole('button', { name: 'Save installation defaults', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.oauthSource === 'inherited');
  assert.equal(configureCalls.at(-1).body.target, 'installation');
  const popup = page.waitForEvent('popup');
  await panel.getByRole('button', { name: 'Connect Google Play', exact: true }).click();
  const consent = await popup;
  await consent.waitForURL('**/fake-google');
  await consent.close();
  const callback = panel.locator('[name=callbackUrl] input');
  const finish = panel.getByRole('button', { name: 'Finish connecting' });
  await callback.fill('invalid');
  await finish.click();
  await panel.getByText(/Paste the full redirect URL/).waitFor();
  assert.equal(await callback.inputValue(), '');
  await callback.fill(callbackUrl);
  await finish.click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.status.connected);
  assert.equal(await callback.inputValue(), '');
  assert.match(await panel.locator('[data-oauth-source]').innerText(), /Inherited from installation/);

  // 2. Mixed setup: switch to /app-b (inherited, connected, same clientId)
  await page.evaluate(() => { document.querySelector('cr-play-panel').workspace = '/app-b'; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.oauthSource === 'inherited');
  assert.match(await panel.locator('[data-oauth-source]').innerText(), /Inherited from installation/);
  const inheritedWarning = await panel.locator('[data-disconnect-warning]').innerText();
  assert.match(inheritedWarning, /other apps sharing the same client and account/);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).isVisible(), true);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect and revoke access in Google', exact: true }).isVisible(), true);
  await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.connected === false);
  assert.deepEqual(disconnectCalls.at(-1), { folder: '/app-b', body: { revoke: false } });

  // 3. Override flow: click Override -> opens folder OAuth form -> save switches to 'own'
  await panel.getByRole('button', { name: 'Override for this folder', exact: true }).click();
  await panel.locator('[data-folder-oauth] [name=clientId]').locator('input').fill('override.apps.googleusercontent.com');
  await panel.locator('[data-folder-oauth] [name=clientSecret]').locator('input').fill('override-secret');
  await panel.locator('[data-folder-oauth] [name=redirectUri]').locator('input').fill(redirectUri);
  await panel.getByRole('button', { name: 'Save OAuth configuration', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.oauthSource === 'own');
  assert.equal(configureCalls.at(-1).body.target, 'folder');
  assert.match(await panel.locator('[data-oauth-source]').innerText(), /Custom \(this folder\)/);

  // 4. Revert to installation defaults deletes own.oauth and tokens
  await panel.getByRole('button', { name: 'Revert to installation defaults', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.oauthSource === 'inherited');
  assert.equal(resetCalls, 1);

  // 5. Switch to /app-a (own, connected, same clientId as /app-b): identical Disconnect UI & warning
  await page.evaluate(() => { document.querySelector('cr-play-panel').workspace = '/app-a'; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.oauthSource === 'own');
  assert.match(await panel.locator('[data-oauth-source]').innerText(), /Custom \(this folder\)/);
  assert.equal(await panel.locator('[data-disconnect-warning]').innerText(), inheritedWarning);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).isVisible(), true);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect and revoke access in Google', exact: true }).isVisible(), true);
  await panel.getByRole('button', { name: 'Disconnect and revoke access in Google', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.connected === false);
  assert.deepEqual(disconnectCalls.at(-1), { folder: '/app-a', body: { revoke: true } });

  // 6. Import target selector transmits chosen oauthTarget ('installation' and 'folder') and shows partial result
  await panel.getByText('Import from server', { exact: true }).click();
  await pick(page, panel.locator('[name=importOauthTarget]'), 'installation');
  await panel.getByRole('button', { name: 'Preview import', exact: true }).click();
  await panel.locator('[data-import-review]').waitFor();
  assert.equal(previewCalls.at(-1).oauthTarget, 'installation');
  assert.match(await panel.locator('[data-import-review]').innerText(), /Target: installation defaults/);

  await pick(page, panel.locator('[name=importOauthTarget]'), 'folder');
  await panel.getByRole('button', { name: 'Preview import', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.importPreview?.previewId === 'p-2');
  assert.equal(previewCalls.at(-1).oauthTarget, 'folder');
  assert.match(await panel.locator('[data-import-review]').innerText(), /Target: this folder/);

  await panel.getByRole('button', { name: 'Approve import', exact: true }).click();
  await panel.locator('[data-import-partial]').waitFor();
  assert.match(await panel.locator('[data-import-partial]').innerText(), /Import completed partially/);
  assert.deepEqual(errors, []);
});

test('Play UI never approves a stale import preview after a target change or failed re-preview, and keeps disconnect for a stale token', { skip: !bundle, timeout: 60000 }, async t => {
  const redirectUri = 'https://cretli.example/api/devices/android/play/callback';
  const previews = [], applies = [], disconnects = [];
  let failPreview = false, holdPreview = null;
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true, configured: true, connected: false, reason: 'oauth-config-changed', oauthSource: 'inherited', clientId: 'new.apps.googleusercontent.com', redirectUri, installationOAuth: { clientId: 'new.apps.googleusercontent.com', redirectUri }, signingConfigured: true }));
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: null, notes: {}, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: true, oauthFile: true, apps: ['demo'] }));
  app.post('/api/devices/android/play/oauth/disconnect', (req, res) => { disconnects.push(req.body); res.json({ ok: true }); });
  app.post('/api/devices/android/play/import/preview', async (req, res) => {
    previews.push(req.body);
    if (holdPreview) await holdPreview;
    if (failPreview) return res.status(409).json({ error: 'import-source-changed' });
    res.json({ ok: true, previewId: `p-${previews.length}`, oauth: { clientId: 'c.apps.googleusercontent.com', redirectUri, target: req.body.oauthTarget, change: 'replace' }, signing: null });
  });
  app.post('/api/devices/android/play/import/apply', (req, res) => { applies.push(req.body.previewId); res.json({ ok: true, state: 'imported', oauth: { clientId: 'c' }, signing: null }); });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.importSources?.available);
  const panel = page.locator('cr-play-panel');

  // F5: a token issued for a previous client stays removable and revocable.
  assert.equal(await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).isDisabled(), false);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect and revoke access in Google', exact: true }).isDisabled(), false);
  assert.match(await panel.locator('[data-stale-token]').innerText(), /previous OAuth client/);
  assert.match(await panel.locator('[data-stale-token]').innerText(), /new\.apps\.googleusercontent\.com/);
  await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('cr-play-panel').s.busy);
  assert.deepEqual(disconnects, [{ revoke: false }]);

  await panel.getByText('Import from server', { exact: true }).click();
  const apply = panel.getByRole('button', { name: 'Approve import', exact: true });
  const preview = panel.getByRole('button', { name: 'Preview import', exact: true });

  // F1: changing the target drops the reviewed preview, so the old id cannot be approved.
  await pick(page, panel.locator('[name=importOauthTarget]'), 'installation');
  await preview.click();
  await panel.locator('[data-import-review]').waitFor();
  await pick(page, panel.locator('[name=importOauthTarget]'), 'folder');
  assert.equal(await apply.count(), 0);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.importPreview), null);

  // A failed re-preview must not leave the earlier preview approvable either.
  await pick(page, panel.locator('[name=importOauthTarget]'), 'installation');
  await preview.click();
  await panel.locator('[data-import-review]').waitFor();
  failPreview = true;
  await preview.click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.error === 'import-source-changed');
  assert.equal(await apply.count(), 0);

  // A target change while a preview request is pending discards that (now stale) result.
  failPreview = false;
  let release; holdPreview = new Promise(resolve => { release = resolve; });
  await preview.click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.busy);
  await pick(page, panel.locator('[name=importOauthTarget]'), 'folder');
  release(); holdPreview = null;
  await page.waitForFunction(() => !document.querySelector('cr-play-panel').s.busy);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.importPreview), null);
  assert.equal(await apply.count(), 0);

  // A fresh preview for the new target is approvable and only its own id is sent.
  await preview.click();
  await panel.locator('[data-import-review]').waitFor();
  await apply.click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.importPreview === null && !document.querySelector('cr-play-panel').s.busy);
  assert.equal(applies.length, 1);
  assert.equal(applies[0], `p-${previews.length}`);
  assert.deepEqual(previews.map(p => p.oauthTarget), ['installation', 'installation', 'installation', 'installation', 'folder']);
});

test('Play UI global connection works without a workspace folder and folders show the inherited source', { skip: !bundle, timeout: 60000 }, async t => {
  const redirectUri = 'https://cretli.example/api/devices/android/play/callback';
  let installation = { ok: true, installationOAuth: { clientId: 'shared.apps.googleusercontent.com', redirectUri }, connected: false };
  const folderStatus = () => ({ ok: true, configured: true, connected: installation.connected, tokenSource: installation.connected ? 'inherited' : 'none', installationConnected: installation.connected, oauthSource: 'inherited', clientId: 'shared.apps.googleusercontent.com', redirectUri, installationOAuth: installation.installationOAuth, signingConfigured: true });
  const calls = [];
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/installation-status', (_req, res) => res.json(installation));
  app.get('/api/devices/android/play/status', (_req, res) => res.json(folderStatus()));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false }));
  app.post('/api/devices/android/play/oauth/connect', (req, res) => { calls.push(['connect', req.query.workspaceFolder, req.body]); res.json({ ok: true, authorizationUrl: '/fake-google' }); });
  app.get('/fake-google', (_req, res) => res.send('Consent'));
  app.post('/api/devices/android/play/oauth/complete', (req, res) => { calls.push(['complete', req.query.workspaceFolder, req.body]); if (req.body.callbackUrl.includes('state=bad')) return res.status(400).json({ error: 'invalid-or-expired-oauth-state' }); installation = { ...installation, connected: true }; res.json({ ok: true, state: 'connected' }); });
  app.post('/api/devices/android/play/oauth/disconnect', (req, res) => { calls.push(['disconnect', req.query.workspaceFolder, req.body]); installation = { ...installation, connected: false }; res.json({ ok: true, revoked: false }); });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel mode="settings"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.installationOAuth);
  const panel = page.locator('cr-play-panel');
  await panel.locator('[data-installation-oauth] [slot=heading]').click();
  await panel.getByText('Global connection: not connected').waitFor();
  const popup = page.waitForEvent('popup');
  await panel.getByRole('button', { name: 'Connect to Google Play (global)', exact: true }).click();
  await (await popup).close();
  assert.deepEqual(calls.at(-1), ['connect', undefined, { target: 'installation' }]);
  const paste = panel.locator('[name=installCallbackUrl] input');
  await paste.fill(`${redirectUri}?state=bad&code=c`);
  await panel.getByRole('button', { name: 'Finish global connection', exact: true }).click();
  await panel.locator('[data-global-callback-error]').waitFor();
  assert.match(await panel.locator('[data-global-callback-error]').innerText(), /global connection attempt/);
  assert.equal(await paste.inputValue(), '');
  await paste.fill(`${redirectUri}?state=s&code=c`);
  await panel.getByRole('button', { name: 'Finish global connection', exact: true }).click();
  await panel.getByText('Global connection: connected').waitFor();
  assert.deepEqual(calls.at(-1), ['complete', undefined, { target: 'installation', callbackUrl: `${redirectUri}?state=s&code=c` }]);
  assert.equal(await paste.inputValue(), '');
  assert.match(await panel.locator('[data-global-disconnect-warning]').innerText(), /every folder without its own connection/);
  await panel.getByRole('button', { name: 'Disconnect globally', exact: true }).click();
  await panel.getByText('Global connection: not connected').waitFor();
  assert.deepEqual(calls.at(-1), ['disconnect', undefined, { target: 'installation', revoke: false }]);
  // A folder without its own tokens shows the inherited connection and cannot drop it.
  installation = { ...installation, connected: true };
  await page.evaluate(() => { document.querySelector('cr-play-panel').workspace = '/app-x'; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.status?.tokenSource === 'inherited');
  assert.match(await panel.locator('[data-token-source]').innerText(), /inherited from global/i);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect locally', exact: true }).isDisabled(), true);
  assert.equal(await panel.getByRole('button', { name: 'Disconnect and revoke access in Google', exact: true }).isDisabled(), true);
});

test('Play UI auto-approval: counter, "Turn off now" during busy, unconfirmed change, trusted build folders', { skip: !bundle, timeout: 60000 }, async t => {
  let auto = { packageName: 'pl.example.app', mode: 'off', active: false, used: 0, limit: 10, log: [], trustedFolders: 1, serverTime: Date.now() };
  let folders = [{ slot: 0, path: '/work/release', worktrees: true, addedAt: Date.now() }, { slot: 3, corrupt: true }];
  const bodies = [];
  let failPut = null, failTrust = null, failTrustDelete = false;
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true, configured: true, connected: true, signingConfigured: true }));
  app.get('/api/devices/android/play/projects', (_req, res) => res.json({ ok: true, projects: [{ folder: '/second', packageName: 'pl.example.second' }] }));
  app.get('/api/devices/android/play/release-defaults', (req, res) => res.json({ ok: true, packageName: req.query.workspaceFolder === '/second' ? 'pl.example.second' : 'pl.example.app', notes: {}, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false }));
  app.get('/api/devices/android/play/auto-approve', (_req, res) => res.json({ ok: true, ...auto, serverTime: Date.now() }));
  app.put('/api/devices/android/play/auto-approve', (req, res) => {
    bodies.push(['PUT', req.body]);
    if (failPut) return res.status(failPut).json({ ok: false, error: 'secret-store-write-unconfirmed' });
    auto = { ...auto, mode: ['permanent', 'prepare5s'].includes(req.body.mode) ? req.body.mode : 'timed', active: true, expiresAt: Date.now() + 30 * 60 * 1000 };
    res.json({ ok: true, ...auto, serverTime: Date.now() });
  });
  app.delete('/api/devices/android/play/auto-approve', (req, res) => { bodies.push(['DELETE', req.body]); auto = { ...auto, mode: 'off', active: false, expiresAt: undefined }; res.json({ ok: true, ...auto, serverTime: Date.now() }); });
  app.get('/api/devices/android/play/auto-approve/build-folders', (_req, res) => res.json({ ok: true, folders }));
  app.put('/api/devices/android/play/auto-approve/build-folders', (req, res) => {
    bodies.push(['TRUST', req.body]);
    if (failTrust) return res.status(400).json({ ok: false, error: failTrust });
    folders = [...folders, { slot: 4, path: req.body.path, worktrees: req.body.worktrees, addedAt: Date.now() }];
    res.json({ ok: true, folders });
  });
  app.delete('/api/devices/android/play/auto-approve/build-folders', (req, res) => { bodies.push(['UNTRUST', req.body]); if (failTrustDelete) return res.status(409).json({ ok: false, error: 'trust-slot-unreadable' }); folders = folders.filter((row) => (req.body.slot !== undefined ? row.slot !== req.body.slot : row.path !== req.body.path)); res.json({ ok: true, folders }); });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel mode="settings" workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const panel = page.locator('cr-play-panel');
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.auto?.mode === 'off');
  const section = panel.locator('[data-auto-approve]');
  assert.equal(await section.getAttribute('data-auto-state'), 'off');
  assert.match(await section.innerText(), /reconcile and production releases always need your manual approval/i);
  assert.match(await section.innerText(), /monorepo/i);
  assert.equal(await section.getByRole('button', { name: 'Turn off now' }).isDisabled(), true);

  assert.equal(await panel.locator('select').count(), 0);
  assert.equal(await panel.locator('cr-play-stats').count(), 0);
  await panel.locator('.play-views [value=global]').click();
  assert.equal(await section.isVisible(), false);
  assert.equal(await panel.locator('[data-play-view=global]').isVisible(), true);
  await panel.locator('.play-views [value=project]').click();
  const picker = panel.locator('button[name=playProject]');
  await pick(page, picker, '/second');
  await page.waitForFunction(() => document.querySelector('[name=autoPackage]').value === 'pl.example.second');
  await pick(page, picker, '/project');
  await page.waitForFunction(() => document.querySelector('[name=autoPackage]').value === 'pl.example.app');
  assert.equal(bodies.length, 0);
  assert.equal(await section.locator('[name=autoMode]').evaluate(el => el.value), 'prepare5s');
  await section.getByRole('button', { name: 'Turn on auto-approval' }).click();
  await section.getByText(/Publication requires separate approval/).waitFor();
  assert.deepEqual(bodies.at(-1), ['PUT', { packageName: 'pl.example.app', mode: 'prepare5s' }]);
  await pick(page, section.locator('[name=autoMode]'), '30m');
  await section.getByRole('button', { name: 'Turn on auto-approval' }).click();
  await section.locator('[data-auto-counter]').waitFor();
  assert.deepEqual(bodies.at(-1), ['PUT', { packageName: 'pl.example.app', mode: '30m' }]);
  assert.match(await section.locator('[data-auto-counter]').innerText(), /until \d{1,2}:\d{2}.*remaining \d{2}:\d{2}/);
  assert.match(await section.locator('[data-auto-used]').innerText(), /0 of 10/);

  // "Turn off now" must work while another call keeps the panel busy.
  await page.evaluate(() => { const p = document.querySelector('cr-play-panel'); p.s.busy = true; p.requestUpdate(); });
  assert.equal(await section.getByRole('button', { name: 'Turn off now' }).isDisabled(), false);
  await section.getByRole('button', { name: 'Turn off now' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off');
  assert.deepEqual(bodies.at(-1), ['DELETE', { packageName: 'pl.example.app' }]);
  await page.evaluate(() => { const p = document.querySelector('cr-play-panel'); p.s.busy = false; p.requestUpdate(); });

  // Permanent shows its warning.
  await pick(page, section.locator('[name=autoMode]'), 'permanent');
  await section.getByRole('button', { name: 'Turn on auto-approval' }).click();
  await section.locator('[data-auto-permanent-warning]').waitFor();
  await section.getByRole('button', { name: 'Turn off now' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off');

  // An unconfirmed write is neither active nor off, and warns about a restart.
  failPut = 503;
  await section.getByRole('button', { name: 'Turn on auto-approval' }).click();
  await section.locator('[data-auto-unconfirmed]').waitFor();
  assert.equal(await section.getAttribute('data-auto-state'), 'unconfirmed');
  const message = await section.locator('[data-auto-unconfirmed]').innerText();
  assert.match(message, /not confirmed, try again/); assert.match(message, /restarts/);
  assert.equal(await section.locator('[data-auto-counter]').count(), 0);
  assert.equal(await section.locator('[data-auto-off]').count(), 0);
  assert.equal(await section.getByRole('button', { name: 'Turn off now' }).isDisabled(), false, 'the owner can retry the removal');
  failPut = null;

  // Trusted build folders: list incl. a corrupt slot, add, validation error, remove while busy.
  const trust = panel.locator('[data-auto-trust]');
  await trust.locator('[data-trust-slot="0"]').waitFor();
  assert.match(await trust.innerText(), /\/work\/release/);
  assert.equal(await trust.locator('[data-trust-slot="3"][data-corrupt]').count(), 1);
  assert.match(await trust.innerText(), /gradlew and Gradle scripts without a card/);
  await trust.locator('[name=trustPath]').locator('input').fill('/work/another');
  await trust.locator('input[name=trustWorktrees]').check();
  await trust.getByRole('button', { name: 'Add folder' }).click();
  await trust.locator('[data-trust-slot="4"]').waitFor();
  assert.deepEqual(bodies.at(-1), ['TRUST', { path: '/work/another', worktrees: true }]);
  failTrust = 'trust-list-full';
  await trust.locator('[name=trustPath]').locator('input').fill('/work/eleventh');
  await trust.getByRole('button', { name: 'Add folder' }).click();
  await trust.locator('[data-trust-error]').waitFor();
  assert.match(await trust.locator('[data-trust-error]').innerText(), /full \(10\)/);
  await page.evaluate(() => { const p = document.querySelector('cr-play-panel'); p.s.busy = true; p.requestUpdate(); });
  failTrustDelete = true;
  await trust.locator('[data-trust-slot="3"]').getByRole('button', { name: 'Remove' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.trustError === 'trust-slot-unreadable');
  assert.equal(await trust.locator('[data-trust-slot="3"][data-corrupt]').count(), 1, '409 preserves the repair row');
  assert.match(await trust.locator('[data-trust-error]').innerText(), /Refresh/);
  assert.deepEqual(bodies.at(-1), ['UNTRUST', { slot: 3 }]);
  failTrustDelete = false;
  await trust.locator('[data-trust-slot="3"]').getByRole('button', { name: 'Remove' }).click();
  await page.waitForFunction(() => !document.querySelector('cr-play-panel').querySelector('[data-trust-slot="3"]'));
  assert.deepEqual(bodies.at(-1), ['UNTRUST', { slot: 3 }]);
  await trust.locator('[data-trust-path="/work/release"]').getByRole('button', { name: 'Remove', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-trust-path="/work/release"]'));
  assert.deepEqual(bodies.at(-1), ['UNTRUST', { path: '/work/release' }], 'active trust is revoked by path');

  // Changing the folder clears the setting, the counter and the list.
  await page.evaluate(() => { document.querySelector('cr-play-panel').workspace = ''; });
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.workspace === '');
  assert.deepEqual(await page.evaluate(() => { const s = document.querySelector('cr-play-panel').s; return [s.auto, s.trust, s.autoUnconfirmed, s.autoError, s.trustError]; }), [null, null, false, '', '']);
  assert.equal(await panel.locator('[data-auto-approve]').count(), 0);
  assert.deepEqual(errors, []);
});

test('Play UI auto-approval fixes: package binding, stale GET, slot-only 503, expiry refresh, history details', { skip: !bundle, timeout: 60000 }, async t => {
  const base = { limit: 10, used: 0, trustedFolders: 0, log: [] };
  let auto = { ...base, packageName: 'pl.example.app', mode: 'timed', active: true, expiresAt: Date.now() + 600000 };
  let releaseSlowGet = () => {}, slowGet = false, getCount = 0, unconfirmedGetPackage = '';
  let folders = [{ slot: 0, path: '/work/release', worktrees: false, addedAt: 1 }];
  let failTrustPut = false, failTrustDelete = false, failAutoDelete = false, failPackageGet = false;
  const deletes = [];
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true, configured: true, connected: true, signingConfigured: true }));
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: 'pl.example.app', notes: {}, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false }));
  app.get('/api/devices/android/play/auto-approve', async (req, res) => {
    getCount++;
    if (failPackageGet && req.query.packageName === 'pl.example.other') return res.status(503).json({ ok: false, error: 'temporarily-unavailable' });
    const snapshot = { ...auto, ...(req.query.packageName === unconfirmedGetPackage ? { mode: 'unconfirmed', active: false, unconfirmed: true } : {}), packageName: req.query.packageName, serverTime: Date.now() };
    if (slowGet && req.query.packageName === 'pl.example.app') { slowGet = false; await new Promise((resolve) => { releaseSlowGet = resolve; }); }
    res.json({ ok: true, ...snapshot });
  });
  app.delete('/api/devices/android/play/auto-approve', (req, res) => { deletes.push(req.body.packageName); if (failAutoDelete) return res.status(503).json({ ok: false, error: 'secret-store-write-unconfirmed' }); if (req.body.packageName === unconfirmedGetPackage) unconfirmedGetPackage = ''; auto = { ...auto, packageName: req.body.packageName, mode: 'off', active: false, expiresAt: undefined }; res.json({ ok: true, ...auto, serverTime: Date.now() }); });
  app.get('/api/devices/android/play/auto-approve/build-folders', (_req, res) => res.json({ ok: true, folders }));
  app.put('/api/devices/android/play/auto-approve/build-folders', (req, res) => {
    if (failTrustPut) { folders = [...folders, { slot: 1, path: req.body.path, worktrees: false, addedAt: 2, unconfirmed: true }]; return res.status(503).json({ ok: false, error: 'secret-store-write-unconfirmed' }); }
    res.json({ ok: true, folders });
  });
  app.delete('/api/devices/android/play/auto-approve/build-folders', (req, res) => {
    if (failTrustDelete) { folders = folders.map((row) => (row.slot === req.body.slot ? { slot: row.slot, empty: true, unconfirmed: true } : row)); return res.status(503).json({ ok: false, error: 'secret-store-write-unconfirmed' }); }
    folders = folders.filter((row) => row.slot !== req.body.slot); res.json({ ok: true, folders });
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel mode="settings" workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { releaseSlowGet(); server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(), errors = []; page.on('pageerror', e => errors.push(e.message)); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const panel = page.locator('cr-play-panel'), section = panel.locator('[data-auto-approve]');
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.auto?.mode === 'timed');

  // F7: typed package differs from the shown one; "Turn off now" hits the SHOWN package.
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.other');
  assert.match(await section.locator('[data-auto-package]').innerText(), /pl\.example\.app/);
  assert.match(await section.locator('[data-auto-package]').innerText(), /Load setting/);
  await section.getByRole('button', { name: 'Turn off now' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off');
  assert.deepEqual(deletes, ['pl.example.app']);

  // F7: an older GET that finishes after a DELETE must not overwrite its result.
  auto = { ...base, packageName: 'pl.example.app', mode: 'timed', active: true, expiresAt: Date.now() + 600000 };
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.app');
  slowGet = true;
  await page.evaluate(() => { window.slowGet = document.querySelector('cr-play-panel').s.loadAuto('pl.example.app'); });
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.autoSeq >= 1);
  await page.evaluate(() => document.querySelector('cr-play-panel').s.disableAuto('pl.example.app'));
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off');
  releaseSlowGet();
  await page.evaluate(() => window.slowGet);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.auto.mode), 'off');
  assert.equal(await section.getAttribute('data-auto-state'), 'off');

  // F7: after an unconfirmed operation for A, a failed load for B must keep the retry bound to A.
  auto = { ...base, packageName: 'pl.example.app', mode: 'timed', active: true, expiresAt: Date.now() + 600000 };
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.app');
  await section.getByRole('button', { name: 'Load setting' }).click();
  failAutoDelete = true;
  await section.getByRole('button', { name: 'Turn off now' }).click();
  await section.locator('[data-auto-unconfirmed]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.autoUnconfirmedPackage), 'pl.example.app');
  failPackageGet = true;
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.other');
  await section.getByRole('button', { name: 'Load setting' }).click();
  await section.locator('[data-auto-error]').waitFor();
  await section.getByRole('button', { name: 'Turn off now' }).click();
  assert.equal(deletes.at(-1), 'pl.example.app');
  failAutoDelete = false;
  await section.getByRole('button', { name: 'Turn off now' }).click();
  assert.equal(deletes.at(-1), 'pl.example.app');

  // F6: a slot 503 is a slot-only state; the package message is not shown and the slot can be retried by number.
  const trust = panel.locator('[data-auto-trust]');
  failTrustPut = true;
  await trust.locator('[name=trustPath]').locator('input').fill('/work/new');
  await trust.getByRole('button', { name: 'Add folder' }).click();
  await trust.locator('[data-trust-unconfirmed]').waitFor();
  assert.match(await trust.locator('[data-trust-unconfirmed]').innerText(), /Use of all trusted build folders is paused/);
  assert.equal(await section.locator('[data-auto-unconfirmed]').count(), 0);
  assert.equal(await section.getAttribute('data-auto-state'), 'off');
  await trust.locator('[data-trust-slot="1"][data-unconfirmed]').waitFor();
  failTrustPut = false; failTrustDelete = true;
  await trust.locator('[data-trust-slot="1"]').getByRole('button', { name: 'Retry removal' }).click();
  await trust.locator('[data-trust-slot="1"][data-empty]').waitFor();
  failTrustDelete = false;
  await trust.locator('[data-trust-slot="1"]').getByRole('button', { name: 'Retry removal' }).click();
  await page.waitForFunction(() => !document.querySelector('cr-play-panel').querySelector('[data-trust-slot="1"]'));

  // F8: at the time boundary the panel refetches instead of showing an enabled 00:00.
  auto = { ...base, packageName: 'pl.example.app', mode: 'timed', active: true, expiresAt: Date.now() + 1500 };
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.app');
  await section.getByRole('button', { name: 'Load setting' }).click();
  await section.locator('[data-auto-counter]').waitFor();
  const before = getCount;
  auto = { ...auto, mode: 'off', active: false, expiresAt: undefined };
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off', null, { timeout: 8000 });
  assert.ok(getCount > before);
  assert.equal(await section.locator('[data-auto-counter]').count(), 0);

  // F9: history shows package, folder and the full hash.
  auto = { ...base, packageName: 'pl.example.app', mode: 'off', active: false, log: [{ at: Date.now(), action: 'publish_draft', packageName: 'pl.example.app', version: '12', state: 'done', hash: 'ab'.repeat(32), folder: '/project', buildFolder: '/work/release' }] };
  await section.getByRole('button', { name: 'Load setting' }).click();
  await section.locator('[data-auto-log-entry]').waitFor();
  const entry = await section.locator('[data-auto-log-entry]').innerText();
  assert.match(entry, /pl\.example\.app/); assert.match(entry, /\/project/); assert.match(entry, /\/work\/release/);
  assert.equal(await section.locator('[data-auto-log-hash]').innerText(), 'ab'.repeat(32));

  // F15: reopening learns the uncertain identity from GET; it never migrates to another package.
  unconfirmedGetPackage = 'pl.example.app'; failPackageGet = false;
  await page.reload();
  await section.locator('[data-auto-unconfirmed]').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.autoUnconfirmedPackage), 'pl.example.app');
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.other');
  await section.getByRole('button', { name: 'Load setting' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.packageName === 'pl.example.other');
  assert.equal(await section.locator('[data-auto-unconfirmed]').count(), 0);
  assert.equal(await section.getAttribute('data-auto-state'), 'off');
  await section.locator('[name=autoPackage]').locator('input').fill('pl.example.app');
  await section.getByRole('button', { name: 'Load setting' }).click();
  await section.locator('[data-auto-unconfirmed]').waitFor();
  await section.getByRole('button', { name: 'Turn off now' }).click();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.auto?.mode === 'off');
  assert.equal(deletes.at(-1), 'pl.example.app');
  assert.equal(await section.locator('[data-auto-unconfirmed]').count(), 0);
  assert.equal(await page.evaluate(() => document.querySelector('cr-play-panel').s.autoUnconfirmedPackages.has('pl.example.app')), false);

  // GET also binds repair warnings to individual slots; deleting one leaves the other identity uncertain.
  folders = [{ slot: 2, empty: true, unconfirmed: true }, { slot: 3, path: '/work/uncertain', unconfirmed: true }];
  await page.evaluate(() => document.querySelector('cr-play-panel').s.loadTrust());
  assert.deepEqual(await page.evaluate(() => document.querySelector('cr-play-panel').s.trustUnconfirmedSlots), [2, 3]);
  await trust.locator('[data-trust-slot="2"]').getByRole('button', { name: 'Retry removal' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-trust-slot="2"]'));
  assert.deepEqual(await page.evaluate(() => document.querySelector('cr-play-panel').s.trustUnconfirmedSlots), [3]);
  assert.equal(await trust.locator('[data-trust-unconfirmed]').count(), 1);
  await trust.locator('[data-trust-slot="3"]').getByRole('button', { name: 'Retry removal' }).click();
  await page.waitForFunction(() => !document.querySelector('[data-trust-slot="3"]'));
  assert.equal(await trust.locator('[data-trust-unconfirmed]').count(), 0);
  assert.deepEqual(errors, []);
});

test('Play UI keeps the trust restart warning after a 503 until a read succeeds (two failing reads)', { skip: !bundle, timeout: 60000 }, async t => {
  let failGets = 0, getCount = 0, folders = [];
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true, configured: true, connected: true, signingConfigured: true }));
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: 'pl.example.app', notes: {}, notesTooLong: [] }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false }));
  app.get('/api/devices/android/play/auto-approve', (req, res) => res.json({ ok: true, packageName: req.query.packageName, mode: 'off', active: false, used: 0, limit: 10, log: [], trustedFolders: 0, serverTime: Date.now() }));
  app.get('/api/devices/android/play/auto-approve/build-folders', (_req, res) => { getCount++; if (failGets > 0) { failGets--; return res.status(500).json({ ok: false, error: 'play-operation-failed' }); } res.json({ ok: true, folders, repairSlots: [] }); });
  app.put('/api/devices/android/play/auto-approve/build-folders', (_req, res) => res.status(503).json({ ok: false, error: 'secret-store-write-unconfirmed' }));
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel mode="settings" workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000);
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const trust = page.locator('cr-play-panel [data-auto-trust]');
  await page.waitForFunction(() => document.querySelector('cr-play-panel')?.s?.trust);
  failGets = 2; // the automatic reload after the 503 and the next manual refresh both fail
  await trust.locator('[name=trustPath]').locator('input').fill('/work/new');
  await trust.getByRole('button', { name: 'Add folder' }).click();
  await trust.locator('[data-trust-unconfirmed]').waitFor();
  await page.waitForFunction(() => document.querySelector('cr-play-panel').s.trustSeq >= 3);
  assert.equal(failGets, 1, 'the automatic reload failed once');
  assert.equal(await trust.locator('[data-trust-unconfirmed]').count(), 1, 'warning stays after the first failing read');
  await page.evaluate(() => document.querySelector('cr-play-panel').s.loadTrust());
  assert.equal(failGets, 0, 'the second read failed too');
  assert.equal(await trust.locator('[data-trust-unconfirmed]').count(), 1, 'and after the second');
  await page.evaluate(() => document.querySelector('cr-play-panel').s.loadTrust());
  await page.waitForFunction(() => !document.querySelector('cr-play-panel').querySelector('[data-trust-unconfirmed]'));
});

test('R9-F1: owner recovers blocked trust using only GET data and panel DELETE controls after the folder vanishes', { skip: !bundle, timeout: 60000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'play-ui-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'vault'), keyFile = path.join(root, 'master');
  fs.mkdirSync(directory, { mode: 0o700 }); fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const vault = new PlayVault({ directory, keyFile });
  const auto = new AutoApprove({ vault }); t.after(() => auto.close());
  const scope = 'owner\n/project', vanished = path.join(root, 'vanished');
  vault.write(trustScope(scope, 0), { path: vanished, worktrees: false, addedAt: 1 });
  vault.write(trustScope(scope, 1), { path: vanished, worktrees: true, addedAt: 2 });
  fs.writeFileSync(vault.file(trustScope(scope, 0)), randomBytes(64), { mode: 0o600 });
  const deletes = [], errors = [];
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/status', (_req, res) => res.json({ ok: true }));
  app.get('/api/devices/android/play/release-defaults', (_req, res) => res.json({ ok: true, packageName: 'pl.example.app' }));
  app.get('/api/devices/android/play/import/sources', (_req, res) => res.json({ ok: true, available: false }));
  app.get('/api/devices/android/play/auto-approve', (_req, res) => res.json({ ok: true, ...auto.status(scope, 'pl.example.app') }));
  app.get('/api/devices/android/play/auto-approve/build-folders', (_req, res) => res.json({ ok: true, ...auto.listTrust(scope) }));
  app.delete('/api/devices/android/play/auto-approve/build-folders', (req, res) => {
    deletes.push(req.body);
    try { res.json({ ok: true, ...auto.removeTrust(scope, req.body) }); }
    catch (error) { res.status(error.status || 500).json({ ok: false, error: error.code }); }
  });
  app.use('/bundle', express.static(bundle));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><link rel="stylesheet" href="/bundle/android.css"><cr-play-panel mode="settings" workspace="/project"></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); }));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); page.setDefaultTimeout(5000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  const trust = page.locator('[data-auto-trust]'), blocked = trust.locator('[data-trust-blocked]');
  await blocked.waitFor();
  assert.match(await blocked.innerText(), /blocked and grant no trust/);
  assert.match(await blocked.innerText(), /with worktrees/);
  assert.equal(await trust.locator('[data-trust-path]').count(), 0, 'blocked entries never appear as active trust');
  assert.equal(auto.status(scope, 'pl.example.app').trustedFolders, 0);
  assert.deepEqual(auto.trustEntries(scope), []);
  assert.equal(auto.covers(scope, '/project', vanished).ok, false);
  await trust.locator('[data-trust-slot="0"]').getByRole('button', { name: 'Remove', exact: true }).click();
  await trust.locator('[data-trust-error]').waitFor();
  assert.equal(await blocked.count(), 1, 'a rejected early repair preserves the recovery path');
  await blocked.getByRole('button', { name: 'Remove blocked path', exact: true }).click();
  await blocked.waitFor({ state: 'detached' });
  assert.deepEqual(auto.trustEntries(scope), []);
  await trust.locator('[data-trust-slot="0"]').getByRole('button', { name: 'Remove', exact: true }).click();
  await trust.locator('[data-trust-slot]').waitFor({ state: 'detached' });
  assert.deepEqual(deletes, [{ slot: 0 }, { path: vanished }, { slot: 0 }]);
  assert.deepEqual(await page.locator('cr-play-panel').evaluate(panel => panel.s.trust), { ok: true, folders: [], blockedFolders: [], repairSlots: [] });
  assert.equal(auto.covers(scope, '/project', vanished).ok, false, 'repair never widens trust');
  assert.equal(await trust.locator('[data-trust-error]').count(), 0);
  assert.deepEqual(errors, []);
});
