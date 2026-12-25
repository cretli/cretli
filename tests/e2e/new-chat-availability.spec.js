import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen, searchableSelectTrigger } from './chat-e2e-helpers.js';

test('new chat: limits block only the affected model and reopening preserves the form', async ({ page }) => {
  let lockouts = [{ harness: 'codex', model: 'model-a', code: 'usage_limit', resetAt: new Date(Date.now() + 3600000).toISOString(), resetSource: 'provider' }];
  await page.route('**/api/usage/plan-limits*', (route) => route.fulfill({ json: { ok: true, lockouts } }));
  await page.route('**/api/codex/status', (route) => route.fulfill({ json: { ok: true, ready: true, sdkAvailable: true, cliFound: true } }));
  await page.route('**/api/codex/models*', (route) => route.fulfill({ json: { ok: true, models: [{ id: 'model-a', name: 'Model A' }, { id: 'model-b', name: 'Model B' }] } }));
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  await expect(page.locator('.sidebar-workspace-new-btn').first()).toBeVisible();
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const modal = page.locator('#chat-new-modal');
  await expect(modal).toBeVisible();
  await expect(modal.locator('#chat-new-plan-reviewer-row')).toBeHidden();
  const picker = modal.locator('#chat-new-agent-model');
  await searchableSelectTrigger(picker).click();
  const dropdown = page.locator('.cr-searchable-select-modal:not([hidden])');
  // The new-chat picker opens on "Available models", which hides blocked rows; switch to
  // "All models" to assert that a limited model stays listed but disabled.
  await dropdown.getByRole('button', { name: 'All models' }).click();
  const search = dropdown.locator('input');
  await search.fill('codex');
  const blocked = dropdown.getByRole('option', { name: /^Codex · Model A/ });
  await expect(blocked).toHaveAttribute('aria-disabled', 'true');
  await blocked.click({ force: true });
  await expect(dropdown).toBeVisible();
  await search.fill('model-b');
  await expect(dropdown.getByRole('option')).toHaveCount(1);
  await expect(dropdown.getByRole('option')).toHaveAttribute('aria-disabled', 'false');
  await search.press('Enter');
  await expect(dropdown).toBeHidden();
  await expect(modal.locator('#chat-new-create')).toBeEnabled();
  await expect(picker).toContainText('Model B');
  await expect(picker).toContainText('Codex');
  await modal.locator('#chat-new-name-toggle').click();
  await modal.locator('#chat-new-title-input').fill('My chat');
  lockouts = [];
  await searchableSelectTrigger(picker).click();
  await expect(dropdown).toBeVisible();
  await expect(modal.locator('#chat-new-create')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(dropdown).toBeHidden();
  await expect(modal.locator('#chat-new-harness-select')).toHaveValue('codex');
  await expect(modal.locator('#chat-new-model-select')).toHaveValue('model-b');
  await expect(modal.locator('#chat-new-title-input')).toHaveValue('My chat');
  await modal.locator('#chat-new-cancel').click();
  await expect(modal).toBeHidden();
});


test('new chat: a warm list survives closing and stepping through models without rebuilding rows', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const timings = await page.evaluate(async () => {
    const picker = document.createElement('cr-searchable-select');
    document.body.append(picker);
    picker.options = Array.from({ length: 500 }, (_, i) => ({ value: String(i), label: 'Model ' + i }));
    picker.value = '0';
    await picker.updateComplete;
    const start = performance.now();
    picker.openDropdown();
    const first = performance.now() - start;
    const row = picker._listEl.querySelector('[role=option]');
    picker.closeDropdown();
    for (const value of ['1', '2', '0']) {
      picker.value = value;
      await picker.updateComplete;
    }
    const before = performance.now();
    picker.openDropdown();
    const warm = performance.now() - before;
    const reused = !!row && row === picker._listEl.querySelector('[role=option]');
    picker._listEl.querySelector('[data-value="2"]').click();
    const value = picker.value;
    picker.remove();
    return { first, warm, reused, value };
  });
  console.log(timings);
  expect(timings.reused).toBe(true);
  expect(timings.value).toBe('2');
});

test('new chat: an interactive OpenCode chat opens while the workspace health check is pending', async ({ page }) => {
  // The direct path: used by harnesses without operation support and after opting out of the outbox.
  await page.addInitScript(() => localStorage.setItem('cretli-chat-outbox-create', '0'));
  // Fresh installs can hide OpenCode when no local binary is detected.
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, enabledHarnesses: ['codex', 'opencode'] } });
  });
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const modal = page.locator('#chat-new-modal');
  await searchableSelectTrigger(modal.locator('#chat-new-agent-model')).click();
  const dropdown = page.locator('.cr-searchable-select-modal:not([hidden])');
  await dropdown.locator('input').fill('opencode/mock-model');
  await dropdown.getByRole('option').first().click();
  await expect(modal.locator('#chat-new-harness-select')).toHaveValue('opencode');
  await expect(modal.locator('#chat-new-open-toggle')).toHaveAttribute('aria-checked', 'true');
  let checked = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/api/opencode/status*', async route => {
    checked = true;
    await gate;
    await route.fulfill({ json: { ok: true, opencodeReady: true, opencodeCredentialsEffective: true } });
  });
  const result = page.waitForResponse(response => response.url().endsWith('/api/chats') && response.request().method() === 'POST');
  try {
    await modal.locator('#chat-new-create').click();
    const response = await result;
    expect(response.request().postDataJSON().deferRuntimeHealth).toBe(true);
    expect((await response.json()).ok).toBe(true);
    await expect(modal).toBeHidden();
    await expect.poll(() => checked).toBe(true);
  } finally {
    release();
  }
});

test('new chat: a managed model survives reload with the status endpoint pending', async ({ page }) => {
  const account = { id: 'profile:example', harness: 'claude', label: 'Example', identityGeneration: 1,
    usable: true, isDefault: true, status: 'active', state: 'ready' };
  await page.route('**/api/integration-profiles', route => route.fulfill({ json: {
    ok: true, enabled: true, defaults: { claude: account.id }, adapters: { claude: { managed: true } }, profiles: [account],
  } }));
  await page.route('**/api/claude/status*', route => route.fulfill({ json: { ok: true, sdkAvailable: true, ready: true } }));
  await page.route('**/api/claude/models*', route => route.fulfill({ json: {
    ok: true, models: [{ id: 'example-model', name: 'Example model' }],
  } }));
  await ensureMockNewChatEnvironment(page);
  await page.evaluate(() => localStorage.setItem('cretli-new-chat-last-executor',
    JSON.stringify({ harness: 'claude', model: 'example-model' })));
  const open = async () => {
    await page.locator('#header-new-chat-btn').click();
    await expect(page.locator('#chat-new-model-select')).toHaveValue('example-model');
    await expect(page.locator('#chat-new-create')).toBeEnabled();
  };
  await open();
  await page.locator('#chat-new-cancel').click();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const checks = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (/^\/api\/claude\/(status|models)$/.test(url.pathname) && url.searchParams.has('credentialProfileId')) {
      checks.push(url.pathname);
    }
  });
  await page.route('**/api/claude/status*', async route => {
    await gate;
    await route.fulfill({ json: { ok: true, sdkAvailable: true, ready: true } });
  });
  try {
    await page.reload();
    await open();
    await expect(page.locator('#chat-new-sdk-hint')).toHaveAttribute('data-tone', 'success');
    await page.locator('#chat-new-cancel').click();
    await open();
    expect(checks).toEqual([]);
  } finally {
    release();
  }
});

/** Opens the dialog on Z.AI with its models cached but the readiness no longer confirmed. */
async function openWithUnconfirmedReadiness(page, statusHandler) {
  await ensureMockNewChatEnvironment(page);
  await page.evaluate(() => localStorage.setItem('cretli-new-chat-last-executor',
    JSON.stringify({ harness: 'zai', model: 'glm-mock' })));
  const modal = page.locator('#chat-new-modal');
  await page.locator('#header-new-chat-btn').click();
  await expect(modal.locator('#chat-new-model-select')).toHaveValue('glm-mock');
  await modal.locator('#chat-new-cancel').click();
  await page.evaluate(() => {
    const key = 'cretli-new-chat-harness-cache-v1';
    const cache = JSON.parse(localStorage.getItem(key));
    delete cache.zai.ready;
    localStorage.setItem(key, JSON.stringify(cache));
  });
  await page.unroute('**/api/zai/status');
  await page.route('**/api/zai/status', statusHandler);
  await page.reload({ waitUntil: 'domcontentloaded' });
  const answered = page.waitForEvent('requestfinished', { predicate: (r) => r.url().endsWith('/api/zai/status') })
    .catch(() => null);
  const failed = page.waitForEvent('requestfailed', { predicate: (r) => r.url().endsWith('/api/zai/status') })
    .catch(() => null);
  await page.locator('#header-new-chat-btn').click();
  await expect(modal.locator('#chat-new-model-select')).toHaveValue('glm-mock');
  await Promise.race([answered, failed]);
  return modal;
}

test('new chat: a failed status check does not block Create and the tap shows progress at once', async ({ page }) => {
  const modal = await openWithUnconfirmedReadiness(page, (route) => route.abort());
  const create = modal.locator('#chat-new-create');
  await expect(modal.locator('#chat-new-sdk-hint')).not.toHaveText('');
  await expect(create).toHaveAttribute('aria-disabled', 'false');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  // Everything the create needs hangs, like on an overloaded server.
  await page.route(/\/api\/(chats|chat-operations\/scope)$/, async (route) => {
    if (route.request().method() === 'GET' && route.request().url().endsWith('/chats')) return route.fallback();
    await gate;
    await route.abort();
  });
  await create.click();
  await expect(create).toHaveAttribute('aria-busy', 'true', { timeout: 1000 });
  await expect(create).toHaveClass(/is-loading/);
  release();
  await expect(modal.locator('#chat-new-create-error')).toBeVisible();
  await expect(create).toBeEnabled();
});

test('new chat: a tap on a blocked Create shows why', async ({ page }) => {
  const modal = await openWithUnconfirmedReadiness(page, (route) => route.fulfill({
    json: { ok: true, ready: false, zaiApiKeyEffective: false, sdkAvailable: false },
  }));
  const create = modal.locator('#chat-new-create');
  await expect(create).toHaveAttribute('aria-disabled', 'true');
  // `force`: Playwright treats aria-disabled as not clickable, a finger does not.
  await create.click({ force: true });
  await expect(modal.locator('#chat-new-create-error')).toBeVisible();
  await expect(modal.locator('#chat-new-create-error')).not.toHaveText('');
});
