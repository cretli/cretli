/** One set of controls for every remote screen: the Desktop and Android tabs and their chat cards. */
import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { compile } from 'sass';
import sharp from 'sharp';

const css = ['app_front/css/tokens.scss', 'app_front/features/devices/desktop-panel.scss', 'app_front/features/devices/android-panel.scss'].map((file) => compile(file).css).join('\n')
  + (await import('node:fs')).readFileSync('node_modules/@mdi/font/css/materialdesignicons.css', 'utf8').replace(/@font-face\s*\{[^}]*\}/, "@font-face { font-family: 'Material Design Icons'; src: url('/__mdi.woff2') format('woff2'); }");
const script = buildSync({
  stdin: { resolveDir: process.cwd(), contents: ['devices/desktopPanel.js', 'devices/androidPanel.js', 'chat/widgets/desktop/cr-desktop-widget.js', 'chat/widgets/android/cr-android-widget.js'].map((file) => `import './app_front/features/${file}';`).join('') },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;
const picture = (width, height) => sharp({ create: { width, height, channels: 3, background: '#357' } }).png().toBuffer();
const desktopPng = await picture(384, 108), phonePng = await picture(108, 226);

test.use({ serviceWorkers: 'block' });

async function open(page, markup) {
  await page.addInitScript((png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const frame = new Uint8Array(bytes.length + 20); frame[0] = 1; frame.set(bytes, 20);
    window.sent = [];
    window.WebSocket = class {
      constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.(); this.onmessage?.({ data: '{"type":"ready"}' }); this.onmessage?.({ data: frame.buffer }); }); }
      send(message) { window.sent.push(JSON.parse(message)); }
      close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
    };
  }, desktopPng.toString('base64'));
  await page.route('**/__remote', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css} body { margin: 8px; background: var(--cr-surface); color: var(--cr-text); font-family: sans-serif; }</style></head><body>${markup}<script src="/__remote.js"></script></body></html>` }));
  await page.route('**/__remote.js', (route) => route.fulfill({ contentType: 'text/javascript', body: script }));
  await page.route('**/__mdi.woff2', (route) => route.fulfill({ path: 'node_modules/@mdi/font/fonts/materialdesignicons-webfont.woff2' }));
  await page.route('**/api/desktop/**', (route) => {
    const action = route.request().url().split('/').at(-1);
    const displays = { displays: [], monitors: [{ id: 'DP-1' }, { id: 'HDMI-1' }], monitor: route.request().postDataJSON()?.monitor || '' };
    return route.fulfill({ json: action === 'status' ? { enabled: true, supported: true, platform: 'linux', stream: true, session: 'none' } : action === 'start' ? { id: 'one' } : ['displays', 'monitor'].includes(action) ? displays : { ok: true } });
  });
  await page.route('**/api/devices/android/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/live/frame') || path.endsWith('/screenshot')) return route.fulfill({ contentType: 'image/png', body: phonePng, headers: { 'X-Android-Width': '1080', 'X-Android-Height': '2260' } });
    if (path.endsWith('/emulator/status')) return route.fulfill({ json: { avds: [], running: [{ serial: 'emulator-5554', avd: 'Pixel', ready: true }] } });
    return route.fulfill({ json: { id: 'live', devices: [], suites: [], runs: [] } });
  });
  await page.goto('/__remote');
}

const VIEWS = [
  ['desktop tab', '<section id="desktop-panel" class="panel active"><cr-desktop-panel></cr-desktop-panel></section>', 'cr-desktop-panel', true],
  ['desktop card', '<cr-desktop-widget></cr-desktop-widget>', 'cr-desktop-widget', true],
  ['android tab', '<cr-android-panel workspace="/app"></cr-android-panel>', 'cr-android-panel', false],
  ['android card', '<cr-android-widget serial="emulator-5554"></cr-android-widget>', 'cr-android-widget', false],
];
for (const width of [1100, 360]) {
  for (const [name, markup, tag, desktop] of VIEWS) {
    test(`${name} at ${width}px offers the shared controls without overflow`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 800 });
      await open(page, markup);
      const view = page.locator(tag), session = view.locator('.desktop-session');
      if (tag === 'cr-desktop-widget') await view.evaluate((el) => { el.props = { title: 'Click Save' }; });
      if (tag === 'cr-android-panel') await view.evaluate(async (el) => { while (!el.live.emulatorLoaded) await new Promise((resolve) => setTimeout(resolve, 20)); el.pick('emulator-5554'); });
      await view.locator('[data-remote-connect]').click();
      await expect(session.locator('canvas, img').first()).toBeVisible();
      for (const label of ['Zoom in', 'Zoom out', 'Fit screen', 'Full screen', 'Scroll page']) await expect(session.locator(`.desktop-toolbar cr-icon-button[aria-label="${label}"]`)).toHaveCount(1);
      await expect(session.locator('.desktop-toolbar .desktop-fps-select')).toHaveCount(1);
      await expect(session.locator('.desktop-monitor-select')).toHaveCount(desktop ? 1 : 0);
      await expect(session.locator('.desktop-status[data-state="live"]')).toHaveCount(1);
      await expect(session.locator('.desktop-bottom-dock')).toHaveCount(0);
      await view.locator('[data-remote-control]').click();
      await expect(session.locator('.desktop-bottom-dock')).toBeVisible();
      await session.locator('.desktop-bottom-dock cr-icon-button[aria-label="Keyboard"]').first().click();
      await expect(session.locator('.desktop-text-row')).toBeVisible();
      await session.locator('.desktop-toolbar cr-icon-button[aria-label="Zoom in"]').click();
      await expect(session.locator('.desktop-zoom').first()).toHaveText('130%');
      await session.locator('.desktop-toolbar cr-icon-button[aria-label="Fit screen"]').click();
      const overflow = await view.evaluate((el) => [...el.querySelectorAll('.desktop-session > *, .desktop-toolbar > *')].filter((node) => node.getClientRects().length && node.getBoundingClientRect().right > innerWidth + 1).map((node) => node.className || node.tagName));
      expect(overflow).toEqual([]);
      await info.attach('view', { body: await view.screenshot({ path: info.outputPath('view.png') }), contentType: 'image/png' });
      // Full screen: the same floating bar with the same order of buttons everywhere.
      await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false }));
      await session.locator('[data-remote-fullscreen]').click();
      await expect(view.locator('.desktop-session.filled')).toBeVisible();
      await view.locator('.desktop-fs-dock [aria-expanded]').click();
      await expect(view.locator('.desktop-fs-popover')).toBeVisible();
      const outside = await view.locator('.desktop-fs-popover').evaluate((el) => [el, ...el.querySelectorAll('cr-icon-button, cr-bar-select, cr-segmented-control')].filter((node) => { const box = node.getBoundingClientRect(); return box.left < 0 || box.right > innerWidth; }).length);
      expect(outside, 'tools stay on screen').toBe(0);
      await page.screenshot({ path: info.outputPath('full.png') });
      // The covering view closes on Escape unless the key belongs to the computer being controlled.
      await view.locator('.desktop-fs-dock [data-dock-exit]').focus();
      await page.keyboard.press('Escape');
      await expect(view.locator('.desktop-session.filled')).toHaveCount(0);
      await expect(view.locator('[data-remote-control]')).toBeVisible();
    });
  }
}

test('the desktop card switches monitors, types, right-clicks and gives control back', async ({ page }) => {
  await open(page, VIEWS[1][1]);
  const card = page.locator('cr-desktop-widget');
  await card.evaluate((el) => { el.props = { title: 'Card', region: { x: .5, y: 0, w: .5, h: 1 } }; });
  await card.locator('[data-remote-connect]').click();
  await card.locator('[data-remote-control]').click();
  await card.locator('canvas').click({ button: 'right' });
  const inputs = () => page.evaluate(() => window.sent.filter((m) => m.type === 'input').map((m) => m.event));
  await expect.poll(async () => (await inputs()).filter((e) => e.button === 2).map((e) => e.action)).toEqual(['down', 'up']);
  expect((await inputs()).find((e) => e.button === 2).x).toBeCloseTo(.75, 1);
  await card.locator('.desktop-viewport').focus(); await page.keyboard.press('a');
  await expect.poll(async () => (await inputs()).some((e) => e.type === 'text' && e.text === 'a')).toBe(true);
  await card.evaluate((el) => el.setMonitor('HDMI-1'));
  expect(await card.evaluate((el) => [el.monitor, el.region.w])).toEqual(['HDMI-1', 1]);
  await card.evaluate((el) => el.restore());
  expect(await card.evaluate((el) => [el.monitor, el.region.w])).toEqual(['', .5]);
  await expect(card.locator('[data-remote-control]')).toBeEnabled();
  await card.locator('[data-remote-control]').click();
  await expect(card.locator('.desktop-bottom-dock')).toHaveCount(0);
  await expect(card.locator('canvas')).toBeVisible();
});
