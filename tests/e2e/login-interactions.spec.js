import { test, expect } from '@playwright/test';

test('login validates on submit, ignores composition and blocks disabled host clicks', async ({ page }) => {
  await page.route('**/api/auth-status', route => route.fulfill({
    json: { ok: true, configured: true, authRequired: true },
  }));
  await page.goto('/login');
  const input = page.locator('#cr-login-password input');
  await input.fill('abc');
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, composed: true });
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.locator('cr-login-app cr-bar-button').first().click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(input).toBeFocused();
  for (const tag of ['cr-bar-button', 'cr-icon-button']) {
    expect(await page.evaluate(async tag => {
      const button = document.createElement(tag);
      document.body.append(button);
      let clicks = 0;
      button.addEventListener('click', () => clicks++);
      button.disabled = true;
      await button.updateComplete;
      button.click();
      button.disabled = false;
      await button.updateComplete;
      button.click();
      return clicks;
    }, tag)).toBe(1);
  }
});
