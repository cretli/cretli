import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { compile } from 'sass';

/**
 * C1: watching an agent's screen, closing the view and coming back, and taking over, with a mocked server and a
 * fake `/ws-desktop` socket (no real desktop), on a computer and on a phone viewport.
 */
const harness = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "import './app_front/features/devices/desktopAgentBanner.js'; import { DESKTOP_TAKEOVER_EVENT } from './app_front/features/devices/desktopTakeover.js'; window.__takeoverEvent = DESKTOP_TAKEOVER_EVENT;",
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

const panelCss = ['desktop-panel', 'desktop-agent-bar', 'android-live-actions'].map((name) => compile(`app_front/features/devices/${name}.scss`).css).join('\n')
  + '.panel-toolbar{display:flex;align-items:center;gap:6px;padding:4px 8px}.panel-toolbar>*{flex-shrink:0}';

test.use({ serviceWorkers: 'block' });

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<style>:root{--cr-space-1:4px;--cr-space-2:8px;--cr-space-3:12px;--cr-text:#eee;--cr-text-muted:#aaa;--cr-surface:#222;--cr-border-strong:#555;--cr-radius-md:6px;--cr-radius-sm:4px;--cr-font-size-sm:14px;--cr-font-size-xs:12px;--cr-warn-bg:#3a3218;--cr-warn-border:#6b5e2b;--cr-error:#f55;--cr-toolbar-control-height:36px;--cr-control-height:36px}body{background:#111;color:#eee;font-family:sans-serif;margin:0;padding:8px}${panelCss}</style>
</head><body><cr-desktop-agent-banner chat-id="chat-1"></cr-desktop-agent-banner><script src="/__observe-test.js"></script></body></html>`;

// 1x1 JPEG, so the <img> really decodes.
const JPEG_B64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

async function fixture(page) {
  const calls = [];
  const view = { state: { ok: true, active: true, lock: 'active', otherChat: false, consent: {
    id: 'dag-1', chatId: 'chat-1', level: 'control', paused: false, ending: false, remainingMs: 900000, actionsUsed: 1, actionsLimit: 200, actionsLeft: 199,
  } } };
  await page.addInitScript((jpeg) => {
    // A fake owner stream: answers `hello { observe }` with ready and a header + JPEG frame.
    window.__sockets = [];
    window.__takeovers = 0;
    window.addEventListener('cretli:desktop-takeover', () => { window.__takeovers += 1; });
    window.WebSocket = class {
      constructor(url) {
        this.url = url; this.readyState = 0; this.sent = []; this.binaryType = 'blob';
        window.__sockets.push(this);
        setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 5);
      }
      send(data) {
        const msg = JSON.parse(data);
        this.sent.push(msg);
        if (msg.type !== 'hello') return;
        setTimeout(() => {
          this.onmessage?.({ data: JSON.stringify({ type: 'ready', observe: true }) });
          const body = Uint8Array.from(atob(jpeg), (c) => c.charCodeAt(0));
          const frame = new Uint8Array(20 + body.length);
          frame[0] = 1; frame[1] = 1; frame.set(body, 20);
          this.onmessage?.({ data: frame.buffer });
          // Later frames with a cursor position in the whole picture.
          window.__cursor = (x, y) => {
            const next = frame.slice();
            new DataView(next.buffer).setFloat32(8, x, true); new DataView(next.buffer).setFloat32(12, y, true);
            this.onmessage?.({ data: next.buffer });
          };
        }, 5);
      }
      close() { this.readyState = 3; this.closed = true; }
    };
  }, JPEG_B64);
  await page.route('**/__observe-test', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.route('**/__observe-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/agent/**', async (route) => {
    const action = route.request().url().split('/').at(-1);
    if (route.request().method() === 'GET') return route.fulfill({ json: view.state });
    calls.push(action);
    if (action === 'takeover') view.state = { ok: true, active: false, lock: 'inactive', consent: null, otherChat: false };
    return route.fulfill({ json: view.state });
  });
  await page.route('**/api/auth-status**', (route) => route.fulfill({ json: { ok: true, csrfToken: 'csrf' } }));
  await page.goto('/__observe-test');
  return { calls, view };
}

for (const [name, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  test.describe(name, () => {
    test.use({ viewport });

    test('watch, close the view, watch again; the agent is never stopped', async ({ page }) => {
      const { calls } = await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await expect(banner.locator('[data-desktop-agent-banner]')).toBeVisible({ timeout: 10_000 });
      const watch = banner.locator('[data-action="observe"]');
      await watch.click();
      const image = banner.locator('img[data-agent-observer]');
      await expect(image).toBeVisible();
      await expect.poll(() => image.evaluate((el) => el.naturalWidth)).toBeGreaterThan(0);
      // The socket only sent a read-only hello.
      expect(await page.evaluate(() => window.__sockets[0].sent)).toEqual([{ type: 'hello', observe: true, settings: { fps: 15, quality: 90, maxSize: 3840 } }]);
      // The picture fits the viewport on a phone.
      const box = await image.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1);
      const screen = banner.locator('.desktop-screen');
      await banner.getByRole('button', { name: /^(Zoom in|Powiększ)/ }).click();
      await expect(screen).toHaveAttribute('style', /scale\(1.3\)/);
      await banner.getByRole('button', { name: /^(Fit|Dopasuj)/ }).click();
      await expect(screen).toHaveAttribute('style', /scale\(1\)/);
      const full = banner.locator('[data-remote-fullscreen]');
      await full.click();
      await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
      // The agent's controls stay at hand in full screen.
      await expect(banner.locator('[data-dock-control]')).toBeVisible();
      await banner.locator('.desktop-fs-dock [data-action="pause"]').click();
      expect(calls.splice(0)).toEqual(['pause']);
      await banner.locator('[data-dock-exit]').click();
      await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);
      await page.evaluate(() => window.__sockets[0].onmessage({ data: JSON.stringify({ type: 'state', state: 'locked' }) }));
      await expect(image).toHaveCount(0);
      // Closing the view drops the socket and the picture, and does not call stop, pause or takeover.
      await watch.click();
      await expect(image).toHaveCount(0);
      expect(await page.evaluate(() => window.__sockets[0].closed)).toBe(true);
      expect(calls).toEqual([]);
      await expect(banner.locator('[data-desktop-agent-banner]')).toBeVisible();
      await watch.click();
      await expect(banner.locator('img[data-agent-observer]')).toBeVisible();
      expect(await page.evaluate(() => window.__sockets.length)).toBe(2);
    });

    test('follow keeps the cursor in the middle, a hand-moved picture waits, and the monitor changes with the cursor', async ({ page }) => {
      await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await banner.locator('[data-action="observe"]').click();
      await expect(banner.locator('img[data-agent-observer]')).toBeVisible();
      await page.evaluate(() => window.__cursor(0.6, 0.4));
      await banner.locator('[data-action="follow"]').click();
      const screen = banner.locator('.desktop-screen');
      await expect(screen).toHaveAttribute('style', /scale\(2\)/);
      /** Where the cursor is drawn, as a fraction of the visible picture. */
      const seen = (x, y) => page.evaluate(([cx, cy]) => {
        const box = document.querySelector('.desktop-viewport'), m = new DOMMatrix(document.querySelector('.desktop-screen').style.transform);
        return [cx * m.a + m.e / box.clientWidth, cy * m.a + m.f / box.clientHeight].map((n) => Math.round(n * 100) / 100);
      }, [x, y]);
      await expect.poll(() => seen(0.6, 0.4)).toEqual([0.5, 0.5]);
      await page.evaluate(() => window.__cursor(0.3, 0.7));
      await expect.poll(() => seen(0.3, 0.7)).toEqual([0.5, 0.5]);
      const box = await banner.locator('.desktop-viewport').boundingBox();
      await page.mouse.move(box.x + 60, box.y + 40);
      await page.mouse.down(); await page.mouse.move(box.x + 100, box.y + 40); await page.mouse.up();
      const dragged = await seen(0.3, 0.7);
      expect(dragged[0]).toBeGreaterThan(0.5);
      await page.evaluate(() => window.__cursor(0.3, 0.7));
      expect(await seen(0.3, 0.7)).toEqual(dragged);
      await page.evaluate(() => window.__sockets[0].onmessage({ data: JSON.stringify({ type: 'monitors', monitors: [{ id: 'A', x: 0, y: 0, w: 0.5, h: 1 }, { id: 'B', x: 0.5, y: 0, w: 0.5, h: 1 }] }) }));
      // The source already has full detail, so changing monitors needs no new connection.
      expect(await page.evaluate(() => window.__sockets.length)).toBe(1);
      await expect.poll(() => page.evaluate(() => window.__sockets.at(-1).sent[0]?.settings?.maxSize)).toBe(3840);
      await expect(banner.locator('.desktop-status')).toHaveAttribute('data-state', 'live');
      await page.evaluate(() => window.__cursor(0.8, 0.5));
      await expect(banner.locator('img[data-agent-observer]')).toHaveAttribute('style', /left:-100%/);
      await expect.poll(() => seen(0.6, 0.5)).toEqual([0.5, 0.5]);
    });

    test('the live picture has a frame and marks what the agent does', async ({ page }) => {
      const { view } = await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await banner.locator('[data-action="observe"]').click();
      const glow = banner.locator('[data-agent-glow]');
      await expect(glow).toHaveAttribute('data-tone', 'agent');
      await page.evaluate(() => window.__sockets[0].onmessage({ data: JSON.stringify({ type: 'action', action: { op: 'click', x: 0.25, y: 0.5, name: 'Save', box: [0.2, 0.45, 0.1, 0.1] } }) }));
      await expect(banner.locator('.android-action-ring')).toHaveAttribute('style', /left:25\.000%;top:50\.000%/);
      await expect(banner.locator('.android-action-box')).toHaveCount(1);
      await expect(glow).toContainText(/^\s*(Click|Klik): Save\s*$/);
      // The marks leave on their own, the frame stays and turns yellow with a pause.
      await expect(banner.locator('.android-action-ring')).toHaveCount(0);
      await expect(glow).toHaveText(/^\s*$/);
      view.state = { ...view.state, consent: { ...view.state.consent, paused: true, pausedBy: 'owner' } };
      await expect(glow).toHaveAttribute('data-tone', 'waiting');
      // One toolbar row on every screen width.
      const bar = await banner.locator('[data-desktop-agent-banner]').boundingBox();
      expect(bar.height).toBeLessThan(56);
      expect(await banner.locator('[data-desktop-agent-banner]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    });

    test('without the Fullscreen API the view covers the page', async ({ page }) => {
      await page.addInitScript(() => { Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }); });
      await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await banner.locator('[data-action="observe"]').click();
      await expect(banner.locator('img[data-agent-observer]')).toBeVisible();
      await banner.locator('[data-remote-fullscreen]').click();
      const box = await banner.locator('.desktop-session.filled').boundingBox();
      expect([Math.round(box.width), Math.round(box.height)]).toEqual([viewport.width, viewport.height]);
      // Fitted the picture is centred; zoomed it covers the display instead of staying in its own strip.
      const place = () => banner.locator('.desktop-screen').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: innerWidth - r.right, bottom: innerHeight - r.bottom };
      });
      const fitted = await place();
      expect(Math.abs(fitted.left - fitted.right) + Math.abs(fitted.top - fitted.bottom)).toBeLessThan(2);
      await page.evaluate(() => document.querySelector('cr-desktop-agent-view').gestures.zoom(5));
      await expect.poll(async () => Math.max(...Object.values(await place()))).toBeLessThanOrEqual(1);
      await banner.locator('[data-dock-exit]').click();
      await expect(banner.locator('.desktop-session.filled')).toHaveCount(0);
      await expect(banner.locator('img[data-agent-observer]')).toBeVisible();
    });

    test('Take over is one button: it calls the owner route once and announces the takeover', async ({ page }) => {
      const { calls } = await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await expect(banner.locator('[data-desktop-agent-banner]')).toBeVisible({ timeout: 10_000 });
      await banner.locator('[data-action="observe"]').click();
      await expect(banner.locator('img[data-agent-observer]')).toBeVisible();
      const take = banner.locator('[data-action="takeover"]');
      const box = await take.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      await take.click();
      await expect(banner.locator('[data-desktop-agent-banner]')).toHaveCount(0);
      expect(calls).toEqual(['takeover']);
      expect(await page.evaluate(() => window.__takeovers)).toBe(1);
      expect(await page.evaluate(() => window.__sockets[0].closed)).toBe(true);
    });
  });
}
