import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

const harness = buildSync({
  stdin: { resolveDir: process.cwd(), contents: "import { mountAdminSetup } from './app_front/features/settings/adminSetup.js'; mountAdminSetup();" },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test.use({ serviceWorkers: 'block' });

test('the Admin settings page finds a waiting phone by itself and leaves a frame in use alone', async ({ page }) => {
  let phone = '';
  let loads = 0;
  await page.route('**/__admin-setup', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body style="margin:0"><button id="outside">x</button><div id="admin-setup-root"></div><script src="/__admin-setup.js"></script>' }));
  await page.route('**/__admin-setup.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('https://cretli-admin.local:9443/setup', (route) => {
    loads += 1;
    return route.fulfill({ contentType: 'text/html', body: `<body><main><input id="field"><p id="phone">${phone}</p></main><script>
      parent.postMessage({ type: 'cretli-admin-ready' }, '*'); parent.postMessage({ type: 'cretli-admin-height', height: 220 }, '*');</script>` });
  });
  await page.goto('/__admin-setup');
  const frames = page.locator('[data-frame] iframe');
  const shown = page.frameLocator('[data-frame] iframe').first();
  await expect(shown.locator('#field')).toBeVisible();
  await expect(frames).toHaveCSS('height', '220px');

  // Typing keeps the focus in the frame: nothing reloads under the owner's hands.
  await shown.locator('#field').fill('123');
  await page.mouse.move(0, 0);
  phone = 'abcd ef01 2345';
  const before = loads;
  await page.waitForTimeout(5000);
  expect(loads).toBe(before);
  await expect(shown.locator('#field')).toHaveValue('123');

  await page.locator('#outside').click();
  await expect(shown.locator('#phone')).toHaveText('abcd ef01 2345', { timeout: 10000 });
  await expect(frames).toHaveCount(1);
  await expect(frames).toHaveCSS('opacity', '1');
  await expect(frames).toHaveCSS('height', '220px');
});
