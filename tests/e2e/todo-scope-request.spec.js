import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';

const item = {
  id: '33333333-3333-4333-8333-333333333333',
  title: 'Leaf with a scope request',
  status: 'ready',
  updatedAt: '2026-01-01T10:00:00.000Z',
  createdAt: '2026-01-01T10:00:00Z',
  scopeRequest: { files: ['lib/b.js', 'lib/c.js'], reason: 'needs b and c', at: '2026-01-01T09:00:00Z' },
};

async function mountCard(page, { autoDone = true } = {}) {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureAuthenticatedPage(page);
  await page.evaluate(async ({ item, autoDone }) => {
    await customElements.whenDefined('cr-todo-card');
    await customElements.whenDefined('cr-todo-scope-request');
    const style = document.createElement('style');
    style.textContent = 'body > :not(#scope-fixture) { display:none!important }';
    document.head.appendChild(style);
    const fixture = document.createElement('div');
    fixture.id = 'scope-fixture';
    const card = document.createElement('cr-todo-card');
    card.item = item;
    card.activeTab = 'overview';
    window.scopeEvents = [];
    card.addEventListener('todo-scope-request', (event) => { window.scopeEvents.push({ ...event.detail, done: undefined }); if (autoDone) event.detail.done?.(); });
    fixture.appendChild(card);
    document.body.appendChild(fixture);
    await card.updateComplete;
  }, { item, autoDone });
  return page.locator('#scope-fixture cr-todo-card');
}

test('Scope request section lists files and Accept all emits the decision', async ({ page }) => {
  const card = await mountCard(page);
  const section = card.locator('.todo-scope-request');
  await expect(section).toContainText('needs b and c');
  await expect(section.locator('code')).toHaveText(['lib/b.js', 'lib/c.js']);
  await section.locator('.todo-scope-request-accept-all').click();
  expect(await page.evaluate(() => window.scopeEvents)).toEqual([
    { id: item.id, revision: item.updatedAt, action: 'accept' },
  ]);
  // The server clears the proposal on accept; the refreshed item has none, so the section is gone.
  await card.evaluate(async (el) => { el.item = { ...el.item, scopeRequest: undefined }; await el.updateComplete; });
  await expect(card.locator('.todo-scope-request')).toHaveCount(0);
});

test('Accept selected sends only checked files; Reject emits and the section disappears afterwards', async ({ page }) => {
  const card = await mountCard(page);
  const section = card.locator('.todo-scope-request');
  await section.locator('input[type=checkbox]').nth(1).uncheck();
  await section.locator('.todo-scope-request-accept-selected').click();
  await section.locator('.todo-scope-request-reject').click();
  expect(await page.evaluate(() => window.scopeEvents)).toEqual([
    { id: item.id, revision: item.updatedAt, action: 'accept', files: ['lib/b.js'] },
    { id: item.id, revision: item.updatedAt, action: 'reject' },
  ]);
  await card.evaluate(async (el) => { el.item = { ...el.item, scopeRequest: undefined }; await el.updateComplete; });
  await expect(card.locator('.todo-scope-request')).toHaveCount(0);
});

test('Controls are disabled while a decision is in flight, so a double click sends one request', async ({ page }) => {
  const card = await mountCard(page, { autoDone: false });
  const section = card.locator('.todo-scope-request');
  await section.locator('.todo-scope-request-accept-all').dblclick();
  await expect(section.locator('input[type=checkbox]').first()).toBeDisabled();
  await expect(section.locator('.todo-scope-request-reject')).toHaveAttribute('disabled', '');
  expect(await page.evaluate(() => window.scopeEvents.length)).toBe(1);
});
