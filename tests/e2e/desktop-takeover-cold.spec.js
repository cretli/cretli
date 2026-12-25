import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

/**
 * T1 / R2A1-G1: "Take over" from a chat while the lazily loaded Desktop panel does not exist yet. The panel is a
 * separate chunk imported only after the click; it must open on the Desktop tab and request the owner session once.
 */
const built = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `import './app_front/features/devices/desktopAgentBanner.js';
      import { setSharedSpaNavigation } from './app_front/app/appShell/spaNavigationBridge.js';
      setSharedSpaNavigation({ async navigate({ panel }) {
        if (panel !== 'desktop') throw new Error('Expected the standalone desktop panel');
        document.getElementById('desktop-panel').classList.add('active');
        await import('./app_front/features/devices/desktopPanel.js');
      } });`,
  },
  bundle: true, write: false, splitting: true, format: 'esm', platform: 'browser', outdir: '/out', loader: { '.scss': 'empty' },
}).outputFiles;

test.use({ serviceWorkers: 'block' });

for (const [name, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  test(`${name}: takeover from a chat opens a cold Desktop panel and starts the session once`, async ({ page }) => {
    await page.setViewportSize(viewport);
    const posts = [];
    const active = { ok: true, active: true, lock: 'active', otherChat: false, consent: { id: 'dag-1', chatId: 'chat-1', level: 'control', paused: false, ending: false, remainingMs: 600000, actionsUsed: 0, actionsLimit: 200, actionsLeft: 200 } };
    let agentState = active;
    await page.route('**/__cold', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>
      <cr-desktop-agent-banner chat-id="chat-1"></cr-desktop-agent-banner>
      <div id="desktop-panel" class="panel"><cr-desktop-panel></cr-desktop-panel></div>
      <script type="module" src="/__cold/stdin.js"></script></body></html>` }));
    for (const file of built) {
      const rel = file.path.replace(/^\/out\//, '');
      await page.route(`**/__cold/${rel}`, (route) => route.fulfill({ contentType: 'text/javascript', body: file.text.replace(/from "\.\/(chunk-[^"]+)"/g, 'from "/__cold/$1"').replace(/import\("\.\/(chunk-[^"]+)"\)/g, 'import("/__cold/$1")') }));
    }
    await page.route('**/api/desktop/agent/**', async (route) => {
      if (route.request().method() === 'GET') return route.fulfill({ json: agentState });
      posts.push(route.request().url().split('/').at(-1));
      agentState = { ok: true, active: false, lock: 'inactive', consent: null, otherChat: false };
      return route.fulfill({ json: agentState });
    });
    await page.route('**/api/desktop/**', async (route) => {
      const url = route.request().url();
      if (url.includes('/agent/')) return route.fallback();
      const action = url.split('/').at(-1);
      if (action === 'status') return route.fulfill({ json: { session: 'none', enabled: true, supported: true, platform: 'windows', stream: false, video: {}, secure: {} } });
      posts.push(`desktop:${action}`);
      if (action === 'start') return route.fulfill({ json: { id: 'sess-1', secure: false } });
      return route.fulfill({ json: { ok: true, display: { displays: [] } } });
    });
    await page.route('**/api/auth-status**', (route) => route.fulfill({ json: { ok: true, csrfToken: 'csrf' } }));
    await page.route('**/api/devices**', (route) => route.fulfill({ json: { ok: true, devices: [], runs: [], consents: [] } }));
    await page.goto('/__cold');
    const banner = page.locator('cr-desktop-agent-banner');
    await expect(banner.locator('[data-action="takeover"]')).toBeVisible({ timeout: 10_000 });
    expect(await page.evaluate(() => !!customElements.get('cr-desktop-panel'))).toBe(false);
    await banner.locator('[data-action="takeover"]').click();
    await expect(page.locator('#desktop-panel.active cr-desktop-panel:defined')).toBeAttached({ timeout: 15_000 });
    await expect.poll(() => posts.filter((p) => p === 'desktop:start').length).toBe(1);
    await page.waitForTimeout(500);
    expect(posts.filter((p) => p === 'desktop:start').length).toBe(1);
    expect(posts.filter((p) => p === 'takeover').length).toBe(1);
  });
}
