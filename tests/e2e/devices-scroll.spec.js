import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { compile } from 'sass';

const harness = buildSync({
  stdin: { resolveDir: process.cwd(), contents: "import { initDevicesPanel } from './app_front/features/devices/devicesPanel.js'; initDevicesPanel();" },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;
const styles = ['app_front/css/tokens.scss', 'app_front/css/cr-recipes.scss', 'app_front/features/devices/desktop-panel.scss', 'app_front/features/devices/devices-panel.scss']
  .map((path) => compile(path).css).join('\n');

test('actual devices shell scrolls from controls to the bottom of a portrait desktop', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/__devices-scroll', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <style>${styles}
    html, body { margin:0; height:100%; overflow:hidden }
    #devices-panel { display:flex; flex-direction:column; height:100%; min-height:0 }
    .panel-toolbar { flex:none; height:3rem }
    </style>
    <div id="devices-panel" class="panel active"><div class="cr-page">
      <div class="panel-toolbar">Test devices</div><div id="devices-root" class="cr-page-body"></div>
    </div></div><script src="/__devices-scroll.js"></script>` }));
  await page.route('**/__devices-scroll.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 108;
    canvas.height = 226;
    return canvas.toDataURL('image/jpeg').split(',')[1];
  });
  await page.route('**/api/desktop/**', (route) => {
    const action = route.request().url().split('/').at(-1);
    if (action === 'frame') return route.fulfill({ contentType: 'image/jpeg', body: Buffer.from(jpeg, 'base64') });
    return route.fulfill({ json: action === 'status' ? { enabled: true, supported: true }
      : action === 'start' ? { id: 'scroll-test' } : action === 'displays' ? { displays: [] } : { ok: true } });
  });
  await page.goto('/__devices-scroll');
  await page.locator('[data-tab="desktop"]').click();
  const panel = page.locator('cr-desktop-panel');
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.locator('cr-bar-button').getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect(panel.locator('.desktop-canvas')).toBeVisible();
  const root = page.locator('#devices-root');
  const before = await root.evaluate((el) => el.scrollTop);
  const cdp = await page.context().newCDPSession(page);
  const point = (y) => ({ id: 1, x: 382, y });
  for (let swipe = 0; swipe < 6; swipe++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(720)] });
    for (let step = 1; step <= 8; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(720 - step * 50)] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }
  await expect.poll(() => root.evaluate((el) => el.scrollTop)).toBeGreaterThan(before + 100);
  await expect.poll(() => panel.locator('.desktop-viewport').evaluate((el) => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(844);
});
