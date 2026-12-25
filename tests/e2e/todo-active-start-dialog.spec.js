import fs from 'node:fs';
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';

const dialogsSource = fs
  .readFileSync(new URL('../../app_front/features/todo/views/todoDialogs.js', import.meta.url), 'utf8')
  .replace(/^import\b[\s\S]*?;\s*/gm, '')
  .replace(/^export /gm, '');

test('active todo start dialog renders styled chat card, aligned actions and resolves all choices across themes and widths', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-theme', 'dark');
  });
  await ensureAuthenticatedPage(page);

  // Install the real chooseActiveTodoStart implementation against live i18n and Lit primitives.
  await page.evaluate(async (source) => {
    await Promise.all(['cr-dialog', 'cr-bar-button', 'cr-badge'].map((tag) => customElements.whenDefined(tag)));
    const labels = {
      'common.close': 'Zamknij',
      'common.cancel': 'Anuluj',
      'todo.startAlreadyActiveTitle': 'Start todo już trwa',
      'todo.startAlreadyActiveMessage': 'Dla tego todo działa już czat planu lub realizacji. Otwórz go albo uruchom mimo to?',
      'todo.openActiveChat': 'Przejdź do czatu',
      'todo.startAnyway': 'Uruchom mimo to',
      'chatWidgets.todo.feedback.activeMode.plan': 'Rozpoczęto pisanie planu',
      'chatWidgets.todo.feedback.activeMode.refine': 'Rozpoczęto przegląd planu',
      'chatWidgets.todo.feedback.activeMode.full': 'Rozpoczęto realizację todo',
    };
    window.__openActiveStartDialog = new Function(
      't',
      `${source}\nreturn (chatId, details) => chooseActiveTodoStart(chatId, details);`,
    )((key) => labels[key] || key);
  }, dialogsSource);

  for (const { width, height, theme, details, shot } of [
    {
      width: 1280,
      height: 800,
      theme: 'dark',
      details: { mode: 'plan' },
      shot: 'active-start-dark-desktop.png',
    },
    {
      width: 1280,
      height: 800,
      theme: 'light',
      details: { mode: 'full', chatTitle: 'Plan: Poprawa układu modali i przycisków' },
      shot: 'active-start-light-desktop.png',
    },
    {
      width: 360,
      height: 640,
      theme: 'dark',
      details: { mode: 'plan' },
      shot: 'active-start-dark-mobile.png',
    },
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(({ theme: nextTheme, details: nextDetails }) => {
      document.documentElement.dataset.theme = nextTheme;
      document.body.classList.toggle('theme-light', nextTheme === 'light');
      window.__dialogChoice = 'pending';
      window.__openActiveStartDialog('42128e4d-1111-4222-8333-444455556666', nextDetails)
        .then((choice) => { window.__dialogChoice = choice; });
    }, { theme, details });

    const dialog = page.locator('cr-dialog.todo-active-start-dialog');
    const surface = dialog.locator('.dialog');
    await expect(surface).toBeVisible();
    await expect(dialog.locator('.heading-text')).toHaveText('Start todo już trwa');
    await expect(dialog.locator('.todo-active-chat-card')).toBeVisible();
    await expect(dialog.locator('.todo-active-chat-badge')).toHaveText('#42128e4d');
    await expect(dialog.locator('cr-bar-button[data-action="cancel"]')).toHaveText('Anuluj');
    await expect(dialog.locator('cr-bar-button[data-action="force"]')).toHaveText('Uruchom mimo to');
    await expect(dialog.locator('cr-bar-button[data-action="open"]')).toContainText('Przejdź do czatu');

    await surface.screenshot({ animations: 'disabled', path: testInfo.outputPath(shot) });

    const metrics = await dialog.evaluate((el) => {
      const panel = el.shadowRoot.querySelector('.dialog');
      const card = el.querySelector('.todo-active-chat-card');
      const buttons = [...el.querySelectorAll('cr-bar-button')].map((btn) =>
        btn.shadowRoot.querySelector('[part="control"]').getBoundingClientRect(),
      );
      return {
        panelWidth: panel.getBoundingClientRect().width,
        overflow: panel.scrollWidth - panel.clientWidth,
        cardBg: getComputedStyle(card).backgroundColor,
        buttonHeights: buttons.map((b) => Math.round(b.height)),
        buttonTops: buttons.map((b) => Math.round(b.top)),
      };
    });

    expect(metrics.overflow).toBeLessThanOrEqual(1);
    expect(metrics.panelWidth).toBeLessThanOrEqual(width);
    expect(new Set(metrics.buttonHeights).size).toBe(1);
    if (width >= 1280) {
      // On desktop all three footer actions stay on a single aligned row.
      expect(new Set(metrics.buttonTops).size).toBe(1);
    }

    await dialog.locator('cr-bar-button[data-action="cancel"]').click();
    await expect.poll(() => page.evaluate(() => window.__dialogChoice)).toBeNull();
  }

  // Verify the remaining resolution paths: card click -> 'open', primary -> 'open', force -> 'force', close X -> null.
  for (const [selector, expected] of [
    ['.todo-active-chat-card', 'open'],
    ['cr-bar-button[data-action="open"]', 'open'],
    ['cr-bar-button[data-action="force"]', 'force'],
    ['.close', null],
  ]) {
    await page.evaluate(() => {
      window.__dialogChoice = 'pending';
      window.__openActiveStartDialog('42128e4d-1111-4222-8333-444455556666', { mode: 'plan' })
        .then((choice) => { window.__dialogChoice = choice; });
    });
    const dialog = page.locator('cr-dialog.todo-active-start-dialog');
    await expect(dialog.locator('.dialog')).toBeVisible();
    await dialog.locator(selector).click();
    await expect.poll(() => page.evaluate(() => window.__dialogChoice)).toBe(expected);
  }
});
