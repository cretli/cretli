import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

/**
 * A12: consent card and Stop / Pause / Resume banner of an agent that controls the desktop,
 * with a mocked server (no real desktop), on a computer and on a phone viewport.
 */
const harness = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: "import './app_front/features/chat/widgets/consent/cr-consent-widget.js'; import './app_front/features/devices/desktopAgentBanner.js'; import './app_front/features/chat/widgets/cr-chat-widget.js'; import { initMobileBridge } from './app_front/core/mobileBridge.js'; window.initMobileBridge = initMobileBridge;",
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test.use({ serviceWorkers: 'block' });

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<style>:root{--cr-space-1:4px;--cr-space-2:8px;--cr-space-3:12px;--cr-space-4:16px;--cr-text:#eee;--cr-text-muted:#aaa;--cr-bg:#111;--cr-surface:#222;--cr-border-strong:#555;--cr-radius-md:6px;--cr-radius-sm:4px;--cr-font-size-sm:14px;--cr-font-size-xs:12px;--cr-warn-bg:#3a3218;--cr-warn-border:#6b5e2b;--cr-error:#f55;--cr-toolbar-control-height:36px;--cr-control-height:36px;--cr-accent:#59f}body{background:#111;color:#eee;font-family:sans-serif;margin:0;padding:8px}</style>
</head><body><cr-desktop-agent-banner chat-id="chat-1"></cr-desktop-agent-banner><div id="card"></div><script src="/__agent-test.js"></script></body></html>`;

async function fixture(page) {
  const calls = [];
  const view = { state: { ok: true, active: false, lock: 'inactive', consent: null, otherChat: false } };
  const consent = (patch = {}) => ({
    id: 'dag-1', chatId: 'chat-1', level: 'control', paused: false, ending: false, remainingMs: 15 * 60 * 1000,
    actionsUsed: 3, actionsLimit: 200, actionsLeft: 197, ...patch,
  });
  await page.route('**/__agent-test', (route) => route.fulfill({ contentType: 'text/html', body: PAGE }));
  await page.route('**/__agent-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/agent/**', async (route) => {
    const url = route.request().url();
    const action = url.split('/').at(-1);
    if (route.request().method() === 'GET') return route.fulfill({ json: view.state });
    const body = route.request().postDataJSON();
    calls.push({ action, body });
    if (url.includes('/consents/')) {
      view.state = { ok: true, active: true, lock: 'active', consent: consent({ level: body.level, actionsLimit: body.actions, actionsLeft: body.actions }), otherChat: false };
      return route.fulfill({ json: { ok: true, decision: 'grant' } });
    }
    if (action === 'pause') view.state = { ...view.state, lock: 'inactive', consent: { ...view.state.consent, paused: true } };
    if (action === 'resume') view.state = { ...view.state, lock: 'active', consent: { ...view.state.consent, paused: false } };
    if (action === 'stop') view.state = { ok: true, active: false, lock: 'inactive', consent: null, otherChat: false };
    return route.fulfill({ json: view.state });
  });
  await page.route('**/api/auth-status**', (route) => route.fulfill({ json: { ok: true, csrfToken: 'csrf' } }));
  await page.goto('/__agent-test');
  return { calls, view, consent };
}

for (const [name, viewport] of [['computer', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
  test.describe(name, () => {
    test.use({ viewport });

    test('the card asks for access, time and limit and sends the choice to the owner route', async ({ page }) => {
      const { calls } = await fixture(page);
      const showCard = (id, requestedLevel) => page.evaluate(async ({ id, requestedLevel }) => {
        const card = document.createElement('cr-consent-widget');
        card.item = { id: 'w1', chatId: 'chat-1', state: 'live', type: 'consent', props: { kind: 'desktop_agent', consent_id: id },
          consent: { canChooseSource: true, askOnce: true, requestedLevel, workspaceLabel: 'P', levels: ['view', 'control'], minutes: [5, 15, 30], actions: [50, 200, 500], expiresAt: Date.now() + 60000 } };
        const item = card.item;
        card.item = { ...item, consent: null };
        document.getElementById('card').replaceChildren(card);
        await card.updateComplete;
        card.item = item;
      }, { id, requestedLevel });
      await showCard('dag-1', 'control');
      const card = page.locator('cr-consent-widget');
      await expect(card.locator('[data-consent-kind="desktop_agent"]')).toBeVisible();
      await expect(card).toContainText(/provider|dostawc/i);
      await expect(card.locator('[data-agent-portal-hint]')).toContainText('60');
      for (const [field, value] of [['minutes', '30'], ['actions', '500']]) {
        await card.locator(`cr-bar-select[data-agent-field="${field}"] .trigger`).click();
        await page.locator(`.cr-bar-select-modal:not([hidden]) [data-value="${value}"]`).click();
      }
      await card.locator('[data-agent-options] .header').click();
      await card.locator('[data-agent-field="chooseSource"] input').check();
      await expect(card.locator('[data-agent-field="wireframe"] input')).not.toBeChecked();
      await card.locator('[data-agent-field="wireframe"] input').check();
      await card.locator('[data-agent-field="remember"] input').check();
      await card.locator('[data-agent-field="keepAwake"] input').uncheck();
      await page.evaluate(() => { window.saved = new Promise(resolve => window.addEventListener('cr-chat-widget-changed', () => resolve(true), { once: true })); });
      await card.getByRole('button', { name: /Allow|Zezwól/ }).click();
      await expect.poll(() => calls.find((c) => c.action === 'dag-1')?.body).toMatchObject({ decision: 'grant', level: 'control', minutes: 30, actions: 500, wireframe: true, chooseSource: true, chatId: 'chat-1' });
      await page.evaluate(() => window.saved);
      await page.reload();
      await showCard('dag-2', 'view');
      await expect(card.locator('[data-agent-field="level"]')).toHaveJSProperty('value', 'view');
      await expect(card.locator('[data-agent-field="minutes"]')).toHaveJSProperty('value', '30');
      await expect(card.locator('[data-agent-field="actions"]')).toHaveJSProperty('value', '500');
      await expect(card.locator('[data-agent-field="wireframe"] input')).toBeChecked();
      await expect(card.locator('[data-agent-field="chooseSource"] input')).toBeChecked();
      await expect(card.locator('[data-agent-field="keepAwake"] input')).not.toBeChecked();
      await expect(card.locator('[data-agent-field="remember"] input')).not.toBeChecked();
      expect(calls).toHaveLength(1);
    });

    test('Allow on a locked screen opens the signing step by itself, an unexpected Admin card does not', async ({ page }) => {
      const answers = [];
      await page.route('**/api/settings**', (route) => route.fulfill({ json: { adminParentOrigin: new URL(route.request().url()).origin } }));
      await page.route('**/api/admin/consents/**', (route) => {
        const action = new URL(route.request().url()).pathname.split('/').at(-1);
        answers.push(action);
        return route.fulfill({ json: action === 'review' ? { ok: false } : { ok: true, url: `https://cretli-admin.local:9443/#${'a'.repeat(64)}` } });
      });
      await page.route('https://cretli-admin.local:9443/embed', (route) => route.fulfill({ contentType: 'text/html', body: 'sign here' }));
      await fixture(page);
      const show = (kind, id, consent) => page.evaluate(async ({ kind, id, consent }) => {
        const card = document.createElement('cr-consent-widget');
        card.item = { id: `w-${id}`, chatId: 'chat-1', state: 'live', type: 'consent', props: { kind, consent_id: id }, consent: { ...consent, expiresAt: Date.now() + 60000 } };
        document.getElementById('card').replaceChildren(card);
        await card.updateComplete;
      }, { kind, id, consent });
      const unlock = { description: 'root', ref: 'r1', purpose: 'desktop_unlock' };
      const frame = page.locator('cr-consent-widget iframe.admin-frame');

      await show('admin_run', 'early', unlock);
      await page.waitForTimeout(500);
      await expect(frame).toHaveCount(0);

      let release;
      const ticket = new Promise((resolve) => { release = resolve; });
      await page.route('**/api/desktop/agent/consents/**', async (route) => {
        await ticket;
        await route.fulfill({ json: { ok: true, decision: 'pending', unlock: { id: 'unlock', ref: 'r1', expiresAt: Date.now() + 60000 } } });
      });
      await show('desktop_agent', 'dag-1', { locked: true, requestedLevel: 'control', workspaceLabel: 'P', canChooseSource: true });
      if (process.env.UNLOCK_SHOTS) await page.screenshot({ path: `${process.env.UNLOCK_SHOTS}/${name}-ask.png` });
      await page.getByRole('button', { name: /Allow and unlock|Zezwól i odblokuj/ }).click();
      // The click is visible at once, before the server has an answer.
      await expect(page.locator('cr-consent-widget .progress')).toBeVisible();
      await expect(page.locator('cr-consent-widget button[data-option-id="grant"]')).toBeDisabled();
      if (process.env.UNLOCK_SHOTS) await page.screenshot({ path: `${process.env.UNLOCK_SHOTS}/${name}-busy.png` });
      release();

      // The same card turns into the signing step; no second widget is needed.
      await expect(frame).toBeVisible();
      await expect(page.locator('#card > cr-consent-widget')).toHaveCount(1);
      await expect(page.locator('[data-unlock-step]')).toContainText(/unlock the screen|odblokowanie ekranu/);
      if (process.env.UNLOCK_SHOTS) await page.screenshot({ path: `${process.env.UNLOCK_SHOTS}/${name}-sign.png` });

      // Signed: the card re-reads itself and shows that sharing starts.
      await page.evaluate(() => {
        const card = document.querySelector('#card > cr-consent-widget');
        window.addEventListener('cr-chat-widget-changed', () => {
          const { unlock, ...consent } = card.item.consent;
          card.item = { ...card.item, consent: { ...consent, stage: 'starting' } };
        }, { once: true });
      });
      await expect(page.locator('[data-unlock-stage="starting"]')).toBeVisible();
      await expect(frame).toHaveCount(0);

      // Another root command of the agent never opens by itself, even right after the consent.
      await show('admin_run', 'other', { description: 'root', ref: 'r2' });
      await page.waitForTimeout(500);
      await expect(frame).toHaveCount(0);
      expect(answers.filter((action) => action !== 'review')).toEqual(['unlock']);
    });

    test('the phone app lets the owner choose how to sign the unlock and then remembers it', async ({ page }) => {
      await page.addInitScript(() => {
        window.sent = [];
        window.cretliMobileTransport = { postMessage(raw) {
          const { id, command, url, pair } = JSON.parse(raw);
          if (command === 'adminPhone' || command === 'openExternal') window.sent.push({ command, url, pair });
          const answer = { id, protocol: 1, platform: 'android', origin: location.origin, ok: true, ...(command === 'activate' ? { adminPhone: true, adminProgress: true, features: ['openExternal', 'adminPhone'] } : {}) };
          setTimeout(() => this.onmessage?.({ data: JSON.stringify(answer) }));
        } };
      });
      await page.route('https://cretli.test/api/**', (route) => route.fulfill({ json: { ok: true } }));
      await page.route('**/api/admin/consents/**', (route) => route.fulfill({ json: { ok: true, url: `https://cretli-admin.local:9443/#${'a'.repeat(64)}` } }));
      await fixture(page);
      // The app shows Cretli over HTTPS only.
      await page.goto('https://cretli.test/__agent-test');
      await page.evaluate(() => window.initMobileBridge().settled());
      await page.route('**/api/desktop/agent/consents/**', (route) => route.fulfill({ json: { ok: true, decision: 'pending', unlock: { id: 'unlock', ref: 'r1', expiresAt: Date.now() + 60000 } } }));
      const sent = () => page.evaluate(() => window.sent);
      const ask = async (id) => {
        await page.evaluate(async (id) => {
          const card = document.createElement('cr-consent-widget');
          card.item = { id: `w-${id}`, chatId: 'chat-1', state: 'live', type: 'consent', props: { kind: 'desktop_agent', consent_id: id }, consent: { locked: true, requestedLevel: 'control', workspaceLabel: 'P', canChooseSource: true, expiresAt: Date.now() + 60000 } };
          document.getElementById('card').replaceChildren(card);
          await card.updateComplete;
        }, id);
        await page.getByRole('button', { name: /Allow and unlock|Zezwól i odblokuj/ }).click();
      };
      await ask('dag-1');
      const step = page.locator('[data-unlock-step]');
      await expect(step.locator('button[data-option-id="phone"]')).toBeEnabled();
      await page.waitForTimeout(300);
      expect(await sent()).toEqual([]);
      await step.locator('button[data-option-id="once"]').click();
      await expect.poll(async () => (await sent()).map((item) => item.command)).toEqual(['openExternal']);
      expect((await sent())[0].url).toContain('https://cretli-admin.local:9443/#');
      await ask('dag-2');
      await expect.poll(async () => (await sent()).map((item) => item.command)).toEqual(['openExternal', 'openExternal']);
      await step.locator('button[data-option-id="phone"]').click();
      await expect.poll(async () => (await sent()).at(-1).command).toBe('adminPhone');
    });

    test('an ended session names the reason and the lock state and can be asked for again', async ({ page }) => {
      await fixture(page);
      const asked = [];
      await page.route('**/api/desktop/agent/consents/*/again', async (route) => {
        asked.push(route.request().postDataJSON());
        await route.fulfill({ json: { ok: true } });
      });
      const show = (end) => page.evaluate((end) => {
        const card = document.createElement('cr-chat-widget');
        Object.assign(card, { chatId: 'chat-1', item: { id: 'w1', chatId: 'chat-1', type: 'consent', state: 'done', props: { kind: 'desktop_agent', consent_id: 'dag-1' },
          resolution: { decision: 'grant', summary: 'control · 15 min · 200', decidedAt: new Date().toISOString(), end } } });
        document.querySelector('#card').replaceChildren(card);
      }, end);
      const card = page.locator('cr-chat-widget');
      const again = card.locator('[data-action="desktop-again"]');

      await show(undefined);
      await expect(card.locator('[data-widget-result]')).toBeVisible();
      await expect(card.locator('[data-desktop-end]')).toHaveCount(0);
      await expect(again).toHaveCount(0);

      await show({ reason: 'released-by-agent', locked: true });
      await expect(card.locator('[data-desktop-end]')).toContainText(/locked again|znowu zablokowany/);
      await expect(again).toHaveCount(0);

      await show({ reason: 'sharing-ended', locked: false });
      await expect(card.getByRole('alert')).toContainText(/Could not confirm|Nie udało się potwierdzić/);
      if (process.env.UNLOCK_SHOTS) await page.screenshot({ path: `${process.env.UNLOCK_SHOTS}/${name}-end.png` });
      await again.click();
      await expect(card.getByRole('status').last()).toContainText(/new card|Nowa karta/);
      await expect(again).toHaveCount(0);
      expect(asked).toEqual([{ chatId: 'chat-1' }]);
      const box = await card.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    });

    test('the banner shows the session and offers Pause, Resume and Stop', async ({ page }) => {
      const { calls, view, consent } = await fixture(page);
      const banner = page.locator('cr-desktop-agent-banner');
      await expect(banner.locator('[data-desktop-agent-banner]')).toHaveCount(0);
      view.state = { ok: true, active: true, lock: 'active', consent: consent(), otherChat: false };
      await expect(banner.locator('[data-desktop-agent-banner]')).toBeVisible({ timeout: 10_000 });
      await expect(banner).toContainText(/197/);
      await expect(banner).toContainText(/14:5|15:00|14:4/);
      await banner.getByRole('button', { name: /^(Pause|Wstrzymaj)$/ }).click();
      await expect(banner.locator('[data-paused="true"]')).toBeVisible();
      await expect(banner.getByRole('button', { name: /^(Resume|Wznów)$/ })).toBeVisible();
      await expect(banner.getByRole('button', { name: /^(Pause|Wstrzymaj)$/ })).toHaveCount(0);
      await banner.getByRole('button', { name: /^(Resume|Wznów)$/ }).click();
      await expect(banner.locator('[data-paused="false"]')).toBeVisible();
      // Buttons stay inside the viewport on a phone.
      const box = await banner.getByRole('button', { name: /^Stop$|^Stop/ }).boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      await banner.getByRole('button', { name: /Stop/ }).click();
      await expect(banner.locator('[data-desktop-agent-banner]')).toHaveCount(0);
      expect(calls.map((c) => c.action)).toEqual(['pause', 'resume', 'stop']);
    });

    test('a banner of another chat stays hidden', async ({ page }) => {
      const { view, consent } = await fixture(page);
      view.state = { ok: true, active: true, lock: 'active', consent: consent({ chatId: 'chat-2' }), otherChat: false };
      await page.waitForTimeout(1500);
      await expect(page.locator('cr-desktop-agent-banner [data-desktop-agent-banner]')).toHaveCount(0);
    });
  });
}
