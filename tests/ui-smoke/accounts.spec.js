import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen, searchableSelectTrigger } from '../e2e/chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath } from '../e2e/spa-route-helpers.js';

const caps = { login: true, logout: true, run: true, status: true, models: true };
const profile = (id, label, extra = {}) => ({ id, label, harness: 'claude', legacy: false, status: 'active', identityGeneration: 1, authMethod: 'claude-cli-config-dir', state: 'ready', usable: true, capabilities: caps, ...extra });

test('rendered accounts: Settings capabilities, selected new-chat request, header and explicit account fork', async ({ page }, testInfo) => {
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const listing = {
    ok: true, enabled: true, defaults: { claude: 'profile:b' },
    adapters: { claude: { managed: true, methods: [{ method: 'claude-cli-config-dir', capabilities: caps }] }, codex: { managed: true, methods: [] }, antigravity: { managed: false, methods: [] } },
    profiles: [profile('profile:a', 'Work'), profile('profile:b', 'Home', { isDefault: true }), profile('profile:off', 'Disconnected', { state: 'disconnected', usable: false }), profile('profile:unverified', 'Unverified', { state: 'unverified', usable: false, capabilities: {} }), profile('legacy:antigravity', 'Legacy', { harness: 'antigravity', legacy: true, state: 'legacy', isDefault: true })],
  };
  await page.route('**/api/integration-profiles', route => route.fulfill({ json: listing }));
  const scopedReads = [];
  const modelReads = [];
  const hostLockout = { harness: 'claude', model: 'claude-test', code: 'usage_limit', resetAt: new Date(Date.now() + 3600000).toISOString() };
  await page.route('**/api/claude/status*', route => {
    const url = new URL(route.request().url());
    scopedReads.push(url.href);
    const managed = !!url.searchParams.get('credentialProfileId');
    return route.fulfill({ json: { ok: true, ready: managed, sdkAvailable: true, credentialsConfigured: managed } });
  });
  await page.route('**/api/claude/models*', route => {
    const url = new URL(route.request().url());
    modelReads.push(url.href);
    const managed = !!url.searchParams.get('credentialProfileId');
    return route.fulfill({ json: { ok: true, models: [{ id: managed ? 'claude-test' : 'host-only-model', name: managed ? 'Claude Test' : 'Host inventory' }] } });
  });
  await page.route('**/api/usage/plan-limits*', route => {
    const id = new URL(route.request().url()).searchParams.get('credentialProfileId');
    return route.fulfill({ json: { ok: true, lockouts: id ? [] : [hostLockout] } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'accounts'));
  await expect(page.locator('#accounts-root .accounts-row')).toHaveCount(5);
  const disconnected = page.locator('[data-account-id="profile:off"]');
  await expect(disconnected.locator('.accounts-state')).toHaveText('Signed out');
  await expect(disconnected.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
  await expect(page.locator('[data-account-id="profile:unverified"]').getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
  await expect(page.locator('.accounts-card[data-harness="antigravity"]').getByRole('button')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('accounts-settings.png') });
  // Use the real rendered sidebar and model picker; only provider/network boundaries are mocked.
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'chat'));
  await ensureSidebarOpen(page);
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const modal = page.locator('#chat-new-modal');
  await expect(modal).toBeVisible();
  await searchableSelectTrigger(modal.locator('#chat-new-agent-model')).click();
  const dropdown = page.locator('.cr-searchable-select-modal:not([hidden])');
  await dropdown.getByRole('button', { name: 'All models', exact: true }).click();
  await dropdown.locator('input').fill('claude-test');
  await dropdown.getByRole('option', { name: /test/i }).click();
  const account = modal.locator('#chat-new-account');
  await expect(account).toBeVisible();
  await expect(account).toHaveJSProperty('value', 'profile:b');
  await account.getByRole('button').click();
  await expect(page.locator('[role="option"][data-value="profile:off"]')).toHaveAttribute('aria-disabled', 'true');
  await page.locator('[role="option"][data-value="profile:a"]').click();
  await expect(account).toHaveJSProperty('value', 'profile:a');
  await account.getByRole('button').click();
  await page.locator('[role="option"][data-value="profile:b"]').click();
  await expect(account).toHaveJSProperty('value', 'profile:b');
  let createBody;
  let chat;
  await page.route(/\/api\/chats(?:\/|\?|$)/, async route => {
    if (route.request().method() !== 'POST' || new URL(route.request().url()).pathname !== '/api/chats') return route.continue();
    createBody = route.request().postDataJSON();
    const response = await route.fetch();
    const data = await response.json();
    expect(data.ok).toBe(true);
    chat = data.chat;
    expect(chat.credentialProfileId).toBe('profile:b');
    await route.fulfill({ json: { ok: true, chat } });
  });
  await modal.locator('#chat-new-create').click();
  await expect.poll(() => createBody?.credentialProfileId).toBe('profile:b');
  expect(createBody.credentialProfileGeneration).toBe(1);
  expect(modelReads.some(url => new URL(url).searchParams.get('credentialProfileId') === 'profile:b')).toBe(true);
  expect(modelReads.some(url => !new URL(url).searchParams.has('credentialProfileId'))).toBe(false);
  await expect.poll(() => scopedReads.some(url => new URL(url).searchParams.get('credentialProfileId') === 'profile:b')).toBe(true);
  await expect(modal).toBeHidden();
  await expect(page.locator('#chat-account-badge')).toContainText('Home');
  await ensureSidebarOpen(page);
  await page.locator(`.sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
  await expect(page.locator('#chat-account-badge')).toContainText('Home');
  // A transient listing outage cannot discard the pinned account and read host data.
  await page.route('**/api/integration-profiles', route => route.fulfill({ status: 503, json: { ok: false } }));
  await page.locator('#chat-toolbar-more-btn').click();
  await page.locator('#chat-fork-account-btn').click();
  await expect(modal).toBeVisible();
  await expect(account).toHaveJSProperty('value', 'profile:b');
  await account.getByRole('button').click();
  await page.locator('[role="option"][data-value="profile:a"]').click();
  let forkBody;
  await page.route('**/api/chats/*/fork', async route => {
    forkBody = route.request().postDataJSON();
    await route.fulfill({ status: 409, json: { ok: false, code: 'profile_disconnected' } });
  });
  await modal.locator('#chat-new-create').click();
  await expect.poll(() => forkBody?.credentialProfileId).toBe('profile:a');
  expect(forkBody.credentialProfileGeneration).toBe(1);
  const errorDialog = page.locator('cr-dialog[open]').filter({ hasText: 'This account is signed out.' });
  await expect(errorDialog).toBeVisible();
  await expect(errorDialog).not.toContainText('profile_disconnected');
  await expect(modal).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('account-fork-error.png') });
  expect(pageErrors).toEqual([]);
});


test('first Harness statistics entry renders the managed profile without Accounts navigation', async ({ page }, testInfo) => {
  const reads = [];
  await page.route('**/api/integration-profiles', route => route.fulfill({ json: {
    ok: true, enabled: true, profiles: [profile('profile:b', 'Home', { isDefault: true })],
  } }));
  await page.route('**/api/harnesses/health*', route => {
    const url = new URL(route.request().url());
    const scoped = url.searchParams.get('credentialProfileId') === 'profile:b';
    reads.push(url.href);
    return route.fulfill({ json: { ok: true, harnesses: { claude: {
      runs: scoped ? 7 : 99, okRuns: scoped ? 7 : 0,
      activeLimit: { model: scoped ? 'managed-visible' : 'host-hidden', resetAt: new Date(Date.now() + 3600000).toISOString() },
    } } } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'harness-claude-stats'));
  const card = page.locator('[data-settings-tab="harness-claude-stats"] [data-role="harness-statistics"]');
  await expect(card).toContainText('managed-visible');
  await expect(card).not.toContainText('host-hidden');
  await expect(card.locator('.harness-health-loading')).toHaveCount(0);
  expect(reads.some(url => url.includes('credentialProfileId=profile%3Ab'))).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('harness-first-managed.png') });
});

test('Accounts refresh failures preserve the managed health scope until a current listing succeeds', async ({ page }) => {
  const listing = {
    ok: true,
    enabled: true,
    defaults: { claude: 'profile:a' },
    adapters: { claude: { managed: true, methods: [{ method: 'claude-cli-config-dir', capabilities: caps }] } },
    profiles: [profile('profile:a', 'Work', { isDefault: true })],
  };
  let failureMode = 0;
  await page.route('**/api/integration-profiles', async route => {
    if (failureMode === 1) {
      failureMode = 0;
      return route.fulfill({ status: 503, json: { ok: false } });
    }
    if (failureMode === 2) {
      failureMode = 0;
      return route.abort('failed');
    }
    return route.fulfill({ json: listing });
  });
  const healthReads = [];
  await page.route('**/api/harnesses/health*', route => {
    const url = new URL(route.request().url());
    healthReads.push(url.href);
    return route.fulfill({ json: { ok: true, harnesses: { claude: { runs: 1, okRuns: 1 } } } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'accounts'));
  await expect(page.locator('[data-account-id="profile:a"]')).toBeVisible();

  failureMode = 1;
  await page.locator('#accounts-refresh').click();
  await expect(page.locator('.accounts-status[data-tone="error"]')).toBeVisible();
  await expect(page.locator('[data-account-id="profile:a"]')).toBeVisible();
  failureMode = 2;
  await page.locator('#accounts-refresh').click();
  await expect(page.locator('.accounts-status[data-tone="error"]')).toBeVisible();
  await expect(page.locator('[data-account-id="profile:a"]')).toBeVisible();
  expect(healthReads).toEqual([]);

  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'harness-claude-stats'));
  await expect(page.locator('[data-settings-tab="harness-claude-stats"] [data-role="harness-statistics"]')).toBeVisible();
  await expect.poll(() => healthReads.length).toBeGreaterThan(0);
  expect(healthReads.some(url => new URL(url).searchParams.get('credentialProfileId') === 'profile:a')).toBe(true);
  expect(healthReads.some(url => !new URL(url).searchParams.has('credentialProfileId'))).toBe(true);
});

for (const outcome of ['success', 'error']) {
  test(`Accounts refresh settles its own loading state after Harness supersedes it (${outcome})`, async ({ page }) => {
    const listing = (id) => ({
      ok: true,
      enabled: true,
      defaults: { claude: id },
      adapters: { claude: { managed: true, methods: [{ method: 'claude-cli-config-dir', capabilities: caps }] } },
      profiles: [profile('profile:a', 'Work', { isDefault: id === 'profile:a' }), profile('profile:b', 'Home', { isDefault: id === 'profile:b' })],
    });
    await ensureMockNewChatEnvironment(page);
    const scope = await ensureScopedRouteContext(page.request);
    const navigateToSettingsTab = async tab => page.evaluate(path => {
      history.pushState({}, '', path);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', tab));
    let activeSettingsTab = 'accounts';
    let accountListingPhase = 'stale';
    const pendingAccountsListings = [];
    await page.route('**/api/integration-profiles', async route => {
      if (activeSettingsTab === 'accounts') {
        const phase = accountListingPhase;
        let release;
        const pending = new Promise(resolve => { release = resolve; });
        pendingAccountsListings.push(async () => {
          if (phase === 'stale' && outcome === 'error') await route.abort('failed');
          else await route.fulfill({ json: listing(phase === 'stale' ? 'profile:a' : 'profile:b') });
          release();
        });
        await pending;
        return;
      }
      return route.fulfill({ json: listing('profile:b') });
    });
    const healthReads = [];
    const clearBodies = [];
    await page.route('**/api/harnesses/health*', route => {
      const url = new URL(route.request().url());
      healthReads.push(url.href);
      const scoped = url.searchParams.get('credentialProfileId') === 'profile:b';
      return route.fulfill({ json: { ok: true, harnesses: { claude: {
        runs: scoped ? 4 : 99,
        okRuns: scoped ? 4 : 0,
        activeLimit: { model: scoped ? 'managed-lock' : 'host-lock', code: 'usage_limit', resetAt: new Date(Date.now() + 3600000).toISOString() },
      } } } });
    });
    await page.route('**/api/harnesses/claude/usage-limit/clear', async route => {
      clearBodies.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true, removed: 1 } });
    });

    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'accounts'));
    await expect.poll(() => pendingAccountsListings.length).toBeGreaterThan(0);
    await expect(page.locator('#accounts-root')).toContainText('Loading accounts…');
    const staleAccountsCount = pendingAccountsListings.length;

    activeSettingsTab = 'harness';
    await navigateToSettingsTab('harness-claude-stats');
    const card = page.locator('[data-settings-tab="harness-claude-stats"] [data-role="harness-statistics"]');
    await expect(card).toContainText('managed-lock');
    expect(healthReads.some(url => new URL(url).searchParams.get('credentialProfileId') === 'profile:b')).toBe(true);

    activeSettingsTab = 'accounts';
    accountListingPhase = 'current';
    await navigateToSettingsTab('accounts');
    await expect.poll(() => pendingAccountsListings.length).toBeGreaterThan(staleAccountsCount);
    await expect(page.locator('#accounts-root')).toContainText('Loading accounts…');
    for (const finish of pendingAccountsListings.slice(0, staleAccountsCount)) await finish();
    await expect(page.locator('#accounts-root')).toContainText('Loading accounts…');
    for (const finish of pendingAccountsListings.slice(staleAccountsCount)) await finish();
    await expect(page.locator('[data-account-id="profile:b"]')).toBeVisible();
    await expect(page.locator('#accounts-root')).not.toContainText('Loading accounts…');

    activeSettingsTab = 'harness';
    await navigateToSettingsTab('harness-claude-stats');
    await card.locator('[data-action="unlock"]').click();
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
    await expect.poll(() => clearBodies.length).toBe(1);
    expect(clearBodies[0]).toEqual({ model: 'managed-lock', credentialProfileId: 'profile:b', credentialProfileGeneration: 1 });

  });
}
