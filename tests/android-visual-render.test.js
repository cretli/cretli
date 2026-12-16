import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import webpack from 'webpack';
import express from 'express';
import { chromium } from 'playwright-core';
import config from '../app_front/webpack.dev.js';

test('visual report renders overall reason, failed execution and before/after/diff in a real DOM', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-visual-render-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const compiler = webpack({ ...config, mode: 'development', watch: false, cache: false,
    entry: { render: path.resolve('tests/fixtures/android-visual-render-entry.js') },
    output: { ...config.output, path: dir, publicPath: '/bundle/' },
    plugins: config.plugins.filter(plugin => plugin.constructor.name !== 'BuildMdiSubsetPlugin'),
  });
  await new Promise((resolve, reject) => compiler.run((error, stats) => compiler.close(() => error || stats.hasErrors() ? reject(error || new Error(stats.toString({ all: false, errors: true }))) : resolve())));
  const app = express(); app.use('/bundle', express.static(dir));
  app.get('/', (_req, res) => res.send('<!doctype html><main></main><script src="/bundle/vendor.bundle.js"></script><script src="/bundle/render.bundle.js"></script>'));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage(); await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => typeof window.renderAndroidComparison === 'function');
  await page.evaluate(() => window.renderAndroidComparison({ status: 'equal', rows: [{ deviceKey: 'phone', status: 'equal', changedPixels: 0, execution: { beforeStatus: 'passed', afterStatus: 'failed', crashes: 1, anrs: 0 }, before: { runId: 'old', name: 'home.png' }, after: { runId: 'new', name: 'home.png' }, diff: { runId: 'new', name: 'diff.png' } }] }));
  assert.ok((await page.locator('[data-android-visual-execution]').textContent()).includes(await page.evaluate(() => window.androidFailedLabel)));
  assert.equal(await page.locator('article img').count(), 3);
  assert.ok(await page.locator('[data-android-visual-summary]').isVisible());
  await page.evaluate(() => window.renderAndroidComparison({ status: 'skipped', reason: 'compare-no-screenshots', rows: [] }));
  assert.match(await page.locator('[data-android-visual-reason]').textContent(), /compare-no-screenshots/);
  assert.equal(await page.locator('article img').count(), 0);
});
