import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

test('searchable select: grouped search, disabled choices and keyboard selection', async ({ page }) => {
  // The small login entry registers the shared picker without loading chat history.
  await page.goto('/login');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addStyleTag({ url: '/dist/app/index.css' });
  await page.evaluate(async () => {
    await customElements.whenDefined('cr-searchable-select');
    const picker = document.createElement('cr-searchable-select');
    picker.id = 'grouped-picker';
    picker.style.width = '300px';
    picker.searchThreshold = 0;
    picker.favoritesEnabled = true;
    picker.favoritesFilterEnabled = true;
    picker.availableFilterEnabled = true;
    picker.options = [
      { value: 'blocked', label: 'Model A', group: 'Alpha', disabled: true, status: 'Unavailable', description: 'Usage limit reached. Choose another model or harness. ' + 'long-message'.repeat(30) },
      { value: 'ready', label: 'Model B', group: 'Beta', status: 'Available' },
    ];
    document.body.replaceChildren(picker);
    await picker.updateComplete;
    // The new-chat modal moves to body after its Lit controls have already mounted.
    const modal = document.createElement('div');
    document.body.appendChild(modal);
    modal.appendChild(picker);
    await picker.updateComplete;
    window.selectedChoice = '';
    picker.addEventListener('cr-change', (event) => { window.selectedChoice = event.detail.value; });
    picker.addEventListener('cr-favorite-toggle', (event) => {
      picker.options = picker.options.map((row) => row.value === event.detail.value
        ? { ...row, favorite: !row.favorite } : row);
    });
  });
  const picker = page.locator('#grouped-picker');
  await picker.locator('button').click();
  const panel = page.locator('.cr-searchable-select-modal:not([hidden])');
  await expect(panel).toBeVisible({ timeout: 3000 });
  const standardHeight = await panel.evaluate((el) => {
    const probe = document.createElement('div');
    probe.style.cssText = 'position: absolute; height: var(--cr-standard-control-height)';
    el.append(probe);
    const height = probe.getBoundingClientRect().height;
    probe.remove();
    return height;
  });
  await expect(panel.locator('cr-bar-input input')).toHaveCSS('height', standardHeight + 'px');
  for (const filter of ['all', 'favorites', 'available']) {
    const button = panel.locator('cr-icon-button[data-filter="' + filter + '"] button');
    await expect(button).toHaveCSS('height', standardHeight + 'px');
    await expect(button).toHaveCSS('width', standardHeight + 'px');
  }
  await expect.poll(async () => {
    const triggerBounds = await picker.locator('button').boundingBox();
    const panelBounds = await panel.boundingBox();
    return Math.abs(panelBounds.width - triggerBounds.width);
  }).toBeLessThanOrEqual(1);
  expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await expect(panel.locator('.cr-searchable-select-group')).toHaveText(['Alpha', 'Beta']);
  const blocked = panel.getByRole('option', { name: /Alpha · Model A/ });
  await expect(blocked).toHaveAttribute('aria-disabled', 'true');
  await blocked.click({ force: true });
  expect(await page.evaluate(() => window.selectedChoice)).toBe('');
  await expect(panel).toBeVisible();
  const availableFilter = panel.getByRole('button', { name: 'Available models', exact: true });
  const favoritesFilter = panel.getByRole('button', { name: 'Favorites', exact: true });
  const allFilter = panel.getByRole('button', { name: 'All models', exact: true });
  await availableFilter.click();
  await expect(availableFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.getByRole('option')).toHaveCount(1);
  await expect(panel.getByRole('option')).toHaveAttribute('data-value', 'ready');
  await favoritesFilter.click();
  await expect(panel.getByRole('option')).toHaveCount(0);
  await expect(availableFilter).toHaveAttribute('aria-pressed', 'true');
  await expect(favoritesFilter).toHaveAttribute('aria-pressed', 'true');
  await allFilter.click();
  await expect(panel.getByRole('option')).toHaveCount(2);
  await expect(availableFilter).toHaveAttribute('aria-pressed', 'false');
  await expect(favoritesFilter).toHaveAttribute('aria-pressed', 'false');
  await panel.locator('input').fill('beta');
  await expect(panel.getByRole('option')).toHaveCount(1);
  const star = panel.getByRole('button', { name: /Add to favorites: Beta/ });
  await star.click();
  await expect(panel.getByRole('button', { name: /Remove from favorites: Beta/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(panel.locator('input')).toHaveValue('beta');
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => window.selectedChoice)).toBe('');
  await expect(panel.getByRole('button', { name: /Remove from favorites: Beta/ })).toBeFocused();
  await panel.getByRole('button', { name: 'Favorites', exact: true }).click();
  await expect(panel.locator('input')).toHaveValue('beta');
  await panel.locator('input').fill('');
  await expect(panel.getByRole('option')).toHaveCount(1);
  await expect(panel.getByRole('option')).toHaveAttribute('data-value', 'ready');
  await availableFilter.click();
  await expect(panel.getByRole('option')).toHaveCount(1);
  await expect(favoritesFilter).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('button', { name: 'All models', exact: true }).click();
  await expect(panel.getByRole('option')).toHaveCount(2);
  await panel.locator('input').fill('beta');
  await panel.getByRole('button', { name: /Remove from favorites: Beta/ }).press('Enter');
  await expect(panel.getByRole('button', { name: /Add to favorites: Beta/ })).toHaveAttribute('aria-pressed', 'false');
  await panel.locator('input').press('Enter');
  await expect(panel).toBeHidden();
  await expect(picker.locator('button')).toBeFocused();
  await expect(picker).toHaveAttribute('value', 'ready');
  expect(await page.evaluate(() => window.selectedChoice)).toBe('ready');
  await picker.locator('button').click();
  await expect(panel.locator('input')).toBeFocused();
  await panel.locator('input').press('ArrowDown');
  await expect(panel.getByRole('option', { name: /Beta · Model B/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await picker.locator('button').click();
  await panel.locator('input').press('Escape');
  await expect(picker.locator('button')).toBeFocused();
  await picker.locator('button').press('ArrowUp');
  await expect(panel.getByRole('option', { name: /Beta · Model B/ })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
});

test('searchable select: effort variants collapse into one row with chips', async ({ page }) => {
  await page.goto('/login');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addStyleTag({ url: '/dist/app/index.css' });
  await page.evaluate(async () => {
    await customElements.whenDefined('cr-searchable-select');
    const picker = document.createElement('cr-searchable-select');
    picker.id = 'variant-picker';
    picker.style.width = '300px';
    picker.searchThreshold = 0;
    const variant = (effort, rank, extra = {}) => ({
      value: `m::effort=${effort}`, label: `Model M · ${effort}`, name: 'Model M', tag: effort, group: 'Acme',
      variantOf: 'acme/m', variantLabel: effort, variantRank: rank, ...extra,
    });
    picker.options = [
      variant('high', 2),
      variant('low', 0, { disabled: true }),
      variant('medium', 1, { isDefault: true }),
      { value: 'solo', label: 'Solo', group: 'Acme' },
    ];
    document.body.replaceChildren(picker);
    await picker.updateComplete;
    window.selectedChoice = '';
    picker.addEventListener('cr-change', (event) => { window.selectedChoice = event.detail.value; });
  });
  const picker = page.locator('#variant-picker');
  await picker.locator('button').click();
  const panel = page.locator('.cr-searchable-select-modal:not([hidden])');
  await expect(panel).toBeVisible({ timeout: 3000 });
  // Three variants collapse into one option standing for the default variant.
  await expect(panel.getByRole('option')).toHaveCount(2);
  await expect(panel.getByRole('option').first()).toHaveAttribute('data-value', 'm::effort=medium');
  const chips = panel.locator('.cr-searchable-select-variant');
  await expect(chips).toHaveText(['low', 'medium', 'high']);
  await expect(chips.first()).toBeDisabled();
  expect(await panel.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await chips.nth(2).click();
  await expect(panel).toBeHidden();
  await expect(picker).toHaveAttribute('value', 'm::effort=high');
  expect(await page.evaluate(() => window.selectedChoice)).toBe('m::effort=high');
  // Reopened, the row follows the selected variant and its chip is pressed.
  await picker.locator('button').click();
  await expect(panel.getByRole('option').first()).toHaveAttribute('data-value', 'm::effort=high');
  await expect(chips.nth(2)).toHaveAttribute('aria-pressed', 'true');
});

test('searchable select: mobile model list keeps search and account usage visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/login');
  await page.addStyleTag({ url: '/dist/app/index.css' });
  await page.evaluate(async () => {
    await customElements.whenDefined('cr-searchable-select');
    const picker = document.createElement('cr-searchable-select');
    picker.style.width = '300px';
    picker.searchThreshold = 0;
    picker.favoritesEnabled = true;
    const account = { group: 'Acme · Personal', groupMeters: [{ percent: 84, title: 'Usage', tone: 'warn',
      pace: { state: 'behind', elapsed: 60, text: '+24 pts' } }] };
    picker.options = [
      ...['min', 'low', 'medium', 'high', 'max'].map((effort, rank) => ({
        ...account, value: effort, label: `Model · ${effort}`, name: 'Model with a very long display name',
        meta: 'acme/a-very-long-model-identifier', variantOf: 'acme/m', variantLabel: effort, variantRank: rank,
      })),
      ...Array.from({ length: 25 }, (_, i) => ({ ...account, value: String(i), label: `Solo ${i}` })),
    ];
    document.body.replaceChildren(picker);
    await picker.updateComplete;
  });
  await page.locator('cr-searchable-select button').click();
  const panel = page.locator('.cr-searchable-select-modal:not([hidden])');
  const list = panel.getByRole('listbox');
  const search = panel.getByRole('textbox');
  const usage = list.getByRole('img', { name: 'Usage' });
  await expect(usage).toContainText('84%');
  await expect(usage).toContainText('+24 pts');
  const row = list.locator('.has-variants');
  await expect(row.locator('.cr-searchable-select-variant')).toHaveCount(5);
  expect(await row.evaluate((el) => {
    const bounds = (selector) => el.querySelector(selector).getBoundingClientRect();
    const chips = bounds('.cr-searchable-select-variants');
    return bounds('.cr-searchable-select-option-text').right <= chips.left
      && chips.right <= bounds('.cr-searchable-select-favorite').left;
  })).toBe(true);
  expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const searchTop = (await search.boundingBox()).y;
  const usageTop = (await usage.boundingBox()).y;
  await list.evaluate((el) => { el.scrollTop = 300; });
  await expect(row).not.toBeInViewport();
  expect((await search.boundingBox()).y).toBe(searchTop);
  expect((await usage.boundingBox()).y).toBeCloseTo(usageTop, 0);
  await search.fill('Solo');
  await expect(list.getByRole('option')).toHaveCount(25);
  await expect(list).toHaveJSProperty('scrollTop', 0);
});

test('emoji search uses shared controls and returns focus after clearing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureMockNewChatEnvironment(page);
  await page.evaluate(() => document.body.replaceChildren(document.createElement('cr-emoji-picker')));
  const picker = page.locator('cr-emoji-picker');
  const input = picker.locator('cr-bar-input input');
  await input.fill('smile');
  const clear = picker.locator('cr-icon-button.search-clear button');
  await expect(clear).toBeVisible();
  expect((await clear.boundingBox()).height).toBe((await input.boundingBox()).height);
  await clear.click();
  await expect(input).toHaveValue('');
  await expect(input).toBeFocused();
  await expect(clear).toHaveCount(0);
});
