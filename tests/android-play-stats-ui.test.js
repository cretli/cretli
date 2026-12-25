import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import express from 'express';
import { chromium } from 'playwright-core';

const bundle = process.env.CRETLI_ANDROID_UI_BUNDLE, shots = process.env.CRETLI_PLAY_STATS_SHOTS, css = process.env.CRETLI_PLAY_STATS_CSS;
const BASE = '/api/devices/android/play/stats';
const days = Array.from({ length: 90 }, (_, i) => ({ date: new Date(Date.UTC(2026, 8, 21 + i)).toISOString().slice(0, 10), active: i === 70 ? null : 10 + Math.round(i / 3), installs: i === 63 ? null : i % 5, uninstalls: i % 2, upgrades: i % 3 }));

test('Play statistics: setup steps, apps with and without data, details and a narrow screen', { skip: !bundle, timeout: 60000 }, async (t) => {
  const status = { clientConfigured: true, connected: false, reconnect: false, bucket: null };
  const app = express(); app.use(express.json());
  app.get('/api/auth-status', (_req, res) => res.json({ authenticated: true, csrfToken: 'ui-test' }));
  app.get('/api/devices/android/play/installation-status', (_req, res) => res.json({ ok: true }));
  app.get(BASE + '/status', (_req, res) => res.json({ ok: true, ...status }));
  app.post(BASE + '/complete', (req, res) => { assert.equal(req.body.callbackUrl, 'https://localhost/cb?state=s&code=c'); status.connected = true; res.json({ ok: true }); });
  app.post(BASE + '/bucket', (req, res) => { if (!req.body.bucket.startsWith('gs://pubsite_prod')) return res.status(400).json({ error: 'invalid-reports-bucket' }); status.bucket = 'pubsite_prod_1'; return res.json({ ok: true }); });
  app.get(BASE + '/apps', (_req, res) => res.json({ ok: true, apps: [
    { packageName: 'pl.list', name: 'ShoppingList', overview: { date: '2026-12-19', active: 39 } },
    { packageName: 'pl.shot', name: 'CrejtShot', overview: { date: '2026-12-19', active: 3 } },
    { packageName: 'pl.bt', name: 'Crejt Bluetooth', overview: null, published: true },
    { packageName: 'pl.wake', name: 'CrejtWake', overview: null, published: false }] }));
  app.get(BASE + '/app', (req, res) => res.json({ ok: true, packageName: req.query.packageName,
    overview: { date: '2026-12-19', active: req.query.packageName === 'pl.shot' ? 3 : 39, days },
    versions: { date: '2026-12-19', items: [{ key: '14', name: '0.5.0', active: 30 }, { key: '6', active: 8 }], rest: 1 },
    countries: { date: '2026-12-19', items: [{ key: 'PL', active: 39 }], rest: 0 },
    devices: { date: '2026-12-19', items: [{ key: '<img src=x onerror=window.pwned=1>', active: 2 }], rest: 0 }, systems: null }));
  app.use('/bundle', express.static(bundle));
  if (css) app.use('/css', express.static(css));
  app.get('/', (_req, res) => res.type('html').send('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">' + (css ? '<link rel="stylesheet" href="/css/app.css">' : '') + '<link rel="stylesheet" href="/bundle/android.css"><body style="overflow:auto;height:auto"><cr-play-panel mode="settings" workspace=""></cr-play-panel><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/android.bundle.js"></script></body></html>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise((resolve) => server.once('listening', resolve)); t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 1400 } }), errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.locator('.play-views [value=stats]').click();
  const panel = page.locator('cr-play-stats'), shot = async (name) => { if (shots) await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }); };
  const theme = (light) => page.evaluate((on) => { if (on) document.documentElement.dataset.theme = 'light'; else delete document.documentElement.dataset.theme; document.body.classList.toggle('theme-light', on); }, light);
  // Setup: one active step at a time, paste field only on demand.
  await panel.locator('[data-stats-step="1"][data-state=active]').waitFor();
  assert.equal(await panel.locator('[data-stats-step="2"]').getAttribute('data-state'), 'next');
  assert.equal(await panel.locator('[name=statsBucket]').count(), 0);
  assert.equal(await panel.locator('[name=statsCallback]').isVisible(), false);
  await shot('ux-setup-1');
  await panel.locator('summary').click();
  await panel.locator('[name=statsCallback] input').fill('https://localhost/cb?state=s&code=c');
  await panel.locator('[data-stats-paste]').click();
  await panel.locator('[data-stats-step="2"][data-state=active]').waitFor();
  assert.equal(await panel.locator('[data-stats-step="1"]').getAttribute('data-state'), 'done');
  await panel.locator('[name=statsBucket] input').fill('https://example.com');
  await panel.getByRole('button', { name: 'Save address' }).click();
  await panel.getByRole('alert').filter({ hasText: 'gs://pubsite_prod' }).waitFor();
  await shot('ux-setup-2');
  await panel.locator('[name=statsBucket] input').fill('gs://pubsite_prod_1/stats/installs/');
  await panel.getByRole('button', { name: 'Save address' }).click();
  await panel.locator('[data-stats-detail="pl.list"]').waitFor();
  assert.equal(await panel.locator('[data-stats-step]').count(), 0);
  assert.match(await panel.locator('[data-stats-empty]').innerText(), /CrejtWake/);
  assert.doesNotMatch(await panel.locator('[data-stats-empty]').innerText(), /Bluetooth/);
  assert.match(await panel.locator('[data-stats-pending="pl.bt"]').innerText(), /Crejt Bluetooth\s+waiting for Google's report/);
  assert.equal(await panel.locator('[data-stats-pending="pl.bt"]').isDisabled(), true);
  assert.match(await panel.locator('[data-stats-breakdown=versions]').innerText(), /0\.5\.0 \(14\)\s+30 77%\s+6\s+8 21%\s+Other\s+1 3%/);
  assert.match(await panel.locator('[data-stats-breakdown=countries]').innerText(), /Poland/);
  assert.equal(await panel.locator('[data-stats-breakdown=systems]').count(), 0);
  // 30 days by default; an unknown day and zero days draw no bar.
  const month = days.slice(-30), tile = panel.locator('[data-stats-metric=installs]');
  assert.equal(await panel.locator('.play-stats-bar').count(), month.filter((day) => day.installs).length);
  assert.match(await tile.innerText(), /New installs\s+57\s+-3 vs previous period/);
  const plot = panel.locator('.play-stats-plot');
  await plot.focus(); await page.keyboard.press('Home'); await page.keyboard.press('ArrowRight');
  assert.equal(await panel.locator('.play-stats-tip').innerText(), 'Nov 21: 1');
  await shot('ux-dark');
  await theme(true); await page.waitForTimeout(250); await shot('ux-light'); await theme(false);
  await panel.locator('[data-stats-period="90"]').click();
  assert.equal(await panel.locator('.play-stats-tip').count(), 0);
  assert.match(await tile.innerText(), /no comparison/);
  await panel.locator('[data-stats-metric=active]').click();
  await panel.locator('[data-stats-chart=active] .play-stats-line').waitFor();
  assert.equal(await panel.locator('.play-stats-bar').count(), 0);
  const box = /** @type {any} */ (await plot.boundingBox());
  await page.mouse.move(box.x + box.width - 1, box.y + 20);
  assert.equal(await panel.locator('.play-stats-tip').innerText(), 'Dec 19: 40');
  const [tip, title] = /** @type {any[]} */ (await Promise.all([panel.locator('.play-stats-tip').boundingBox(), panel.locator('figcaption').boundingBox()]));
  assert.ok(tip.x + tip.width <= box.x + box.width + 1 && tip.y >= title.y + title.height, 'the tip fits next to its day');
  await shot('ux-line');
  await panel.locator('[data-stats-app="pl.shot"]').click();
  await panel.locator('[data-stats-detail="pl.shot"]:not([data-stale])').waitFor();
  assert.equal(await panel.locator('[data-stats-period="90"]').getAttribute('aria-pressed'), 'true', 'the period survives an app change');
  await page.setViewportSize({ width: 360, height: 800 });
  await panel.locator('.play-stats-table summary').click();
  await panel.locator('.play-stats-connection summary').click();
  await panel.getByRole('button', { name: 'Disconnect statistics' }).waitFor();
  await shot('ux-narrow');
  assert.ok(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth), 'no horizontal overflow at 360 px');
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).pwned), undefined);
  assert.deepEqual(errors, []);
});
