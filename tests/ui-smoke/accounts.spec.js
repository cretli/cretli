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
    const params = new URL(route.request().url()).searchParams;
    const id = params.get('credentialProfileId');
    const weekly = (utilization) => [{ harness: 'claude', rateLimitType: 'seven_day', utilization, resetsAt: new Date(Date.now() + 86400000).toISOString() }];
    const usage = { 'profile:a': 95, 'profile:b': 20 };
    if (params.get('scope') === 'accounts') {
      return route.fulfill({ json: id ? { ok: true, status: 'ok', planLimits: weekly(usage[id]), lockouts: [] } : {
        ok: true, planLimits: [], lockouts: [], localLabels: {},
        accounts: Object.entries(usage).map(([credentialProfileId, value]) => ({ harness: 'claude', credentialProfileId, credentialProfileGeneration: 1, planLimits: weekly(value), lockouts: [] })),
      } });
    }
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
  await expect(page.locator('.accounts-card[data-harness="antigravity"] cr-bar-button:not([data-role="open-harness-settings"])')).toHaveCount(0);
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
  // Two usable accounts: one group each, the default first, with its own weekly usage.
  const headings = dropdown.locator('.cr-searchable-select-group');
  await expect(headings).toHaveText([/Home\s*20%/, /Work\s*95%/]);
  await expect(headings.nth(1).locator('.cr-usage-meter')).toHaveAttribute('data-tone', 'danger');
  await page.screenshot({ path: testInfo.outputPath('picker-accounts.png') });
  await dropdown.getByRole('option', { name: /Work.*test/i }).click();
  await expect(modal.locator('#chat-new-account')).toHaveJSProperty('value', 'profile:a');
  await searchableSelectTrigger(modal.locator('#chat-new-agent-model')).click();
  await dropdown.locator('input').fill('claude-test');
  await dropdown.getByRole('option', { name: /Home.*test/i }).click();
  const account = modal.locator('#chat-new-account');
  await expect(account).toBeHidden();
  await expect(searchableSelectTrigger(modal.locator('#chat-new-agent-model'))).toContainText('Home');
  await page.evaluate(() => {
    localStorage.setItem('cretli-picker-split-accounts', '0');
    document.dispatchEvent(new CustomEvent('cretli-picker-split-accounts-change'));
  });
  await expect(account).toBeVisible();
  await expect(account).toHaveJSProperty('value', 'profile:b');
  await account.getByRole('button').click();
  await expect(page.locator('[role="option"][data-value="profile:off"]')).toHaveAttribute('aria-disabled', 'true');
  await page.locator('[role="option"][data-value="profile:a"]').click();
  await expect(account).toHaveJSProperty('value', 'profile:a');
  await account.getByRole('button').click();
  await page.locator('[role="option"][data-value="profile:b"]').click();
  await expect(account).toHaveJSProperty('value', 'profile:b');
  await page.evaluate(() => {
    localStorage.removeItem('cretli-picker-split-accounts');
    document.dispatchEvent(new CustomEvent('cretli-picker-split-accounts-change'));
  });
  await expect(account).toBeHidden();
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
  await expect(page.locator('#chat-account-badge')).toBeHidden();
  await ensureSidebarOpen(page);
  await page.locator(`.sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
  await expect(page.locator('#chat-account-badge')).toBeHidden();
  // The toolbar lists the same accounts; another one needs a new chat, so it asks first.
  await page.setViewportSize({ width: 390, height: 844 });
  // A reload closes the sidebar, which covers the toolbar at this width.
  await page.reload();
  const modelTrigger = page.locator('cr-sdk-mode-bar .combined-picker .trigger');
  const more = page.locator('#chat-toolbar-more-btn');
  const strip = page.locator('#sidebar-content-modes .strip');
  await ensureSidebarOpen(page);
  for (const zoom of [1.25, 1]) {
    await page.evaluate(scale => {
      document.documentElement.style.zoom = String(scale);
      window.dispatchEvent(new Event('resize'));
    }, zoom);
    const reference = (await strip.boundingBox()).height;
    expect(reference).toBeGreaterThan(30);
    await expect.poll(async () => Math.abs((await modelTrigger.boundingBox()).height - reference)).toBeLessThan(0.05);
    expect((await more.boundingBox()).height).toBeCloseTo(reference, 1);
  }
  await page.reload();
  await modelTrigger.click();
  const searchHeight = (await dropdown.locator('input').boundingBox()).height;
  expect(searchHeight).toBe(34);
  expect((await modelTrigger.boundingBox()).height).toBe(searchHeight);
  expect((await more.boundingBox()).height).toBe(searchHeight);
  expect((await more.boundingBox()).width).toBe(searchHeight);
  await dropdown.getByRole('button', { name: 'All models', exact: true }).click();
  await dropdown.locator('input').fill('claude-test');
  await expect(headings).toHaveText([/Home\s*20%/, /Work\s*95%/]);
  await page.screenshot({ path: testInfo.outputPath('toolbar-accounts-mobile.png') });
  await dropdown.getByRole('option', { name: /Work.*test/i }).click();
  const switchDialog = page.locator('cr-dialog.cr-choice-dialog[open]');
  await expect(switchDialog.getByRole('heading', { name: 'Account change' })).toBeVisible();
  await switchDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.locator('#chat-account-badge')).toBeHidden();
  await page.setViewportSize({ width: 1280, height: 720 });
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
  // The host and profile requests may arrive in either order.
  await expect.poll(() => healthReads.map(url => new URL(url).searchParams.get('credentialProfileId')))
    .toEqual(expect.arrayContaining(['profile:a', null]));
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

test('quota comparison keeps Claude accounts separate at desktop and mobile widths', async ({ page }, testInfo) => {
  const account = (label, utilization) => ({
    harness: 'claude', credentialProfileId: label, credentialProfileGeneration: 1, label, lockouts: [],
    planLimits: ['five_hour', 'seven_day'].map((rateLimitType, i) => ({
      harness: 'claude', rateLimitType, utilization, observedAt: new Date().toISOString(),
      resetsAt: new Date(Date.now() + (i ? 120 : 3) * 3600000).toISOString(),
      resetInMs: (i ? 120 : 3) * 3600000, source: 'claude-sdk-usage',
    })),
  });
  const accounts = [account('Work', 80), account('Home', 10)];
  const reads = [];
  const initial = Promise.withResolvers();
  const manual = Promise.withResolvers();
  const forced = [];
  await page.route('**/api/usage/plan-limits*', async route => {
    const params = new URL(route.request().url()).searchParams;
    const id = params.get('credentialProfileId');
    if (!id && params.get('scope') === 'accounts') await initial.promise;
    if (id) reads.push(id);
    if (params.get('force') === '1') {
      forced.push(id || 'local');
      await manual.promise;
    }
    const data = id ? { ...accounts.find(row => row.label === id), status: 'ok' }
      : params.get('scope') === 'accounts' ? { accounts } : {};
    return route.fulfill({ json: { ok: true, lockouts: [], planLimits: [], ...data } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'usage-limits'), { waitUntil: 'domcontentloaded' });
  await expect(page.locator('#usage-plan-limits cr-skeleton').first()).toBeVisible();
  await expect(page.locator('#usage-plan-limits')).toHaveAttribute('aria-busy', 'true');
  initial.resolve();
  const groups = page.locator('#usage-plan-limits .usage-limit-group');
  await expect(groups).toHaveCount(2);
  await expect.poll(() => reads.includes('Work') && reads.includes('Home')).toBe(true);
  await expect(groups.first().locator('.chat-context-quota-bar i')).toHaveCount(6);
  await page.locator('#usage-show-hourly').click();
  for (const width of [1440, 360]) {
    await page.setViewportSize({ width, height: 844 });
    const backdrop = page.locator('#app-sidebar-backdrop');
    if (await backdrop.isVisible()) await backdrop.click({ position: { x: width - 5, y: 200 } });
    await expect(groups.first()).toBeVisible();
    await expect(groups.first()).toContainText('Work');
    await expect(groups.first().locator('[aria-valuenow="20"]')).toHaveCount(2);
    await expect(groups.last().locator('[aria-valuenow="90"]')).toHaveCount(2);
    await expect(groups.first().locator('.chat-context-quota-bar i')).toHaveCount(10);
    expect(await groups.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('quota-' + width + '.png') });
  }
  await groups.first().locator('.usage-account-refresh').click();
  await expect(groups.first().locator('cr-skeleton')).toBeVisible();
  await expect(groups.last().locator('cr-skeleton')).toHaveCount(0);
  await expect(groups.first().locator('[aria-valuenow="20"]')).toHaveCount(2);
  await expect.poll(() => forced.slice()).toEqual(['Work']);
  manual.resolve();
  await expect(groups.first()).toHaveAttribute('aria-busy', 'false');
  const count = reads.length;
  await page.locator('#usage-limits-reload').click();
  await expect.poll(() => reads.length).toBeGreaterThan(count);
  await expect.poll(() => forced.includes('local') && forced.includes('Home')).toBe(true);
});

test('Claude login email is consistent in account settings and refreshed plan limits', async ({ page }) => {
  const email = 'family.account@example.com';
  const host = profile('legacy:claude', 'Legacy', { legacy: true, loginEmail: email, state: 'legacy' });
  await page.route('**/api/integration-profiles', route => route.fulfill({ json: {
    ok: true, enabled: true, defaults: { claude: 'profile:b' }, adapters: { claude: { managed: true, methods: [] } },
    profiles: [host, profile('profile:b', 'Other', { isDefault: true })],
  } }));
  let refreshed = false;
  await page.route('**/api/usage/plan-limits*', route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('scope') === 'local' && params.get('harness') === 'claude' && params.get('force') === '1') refreshed = true;
    return route.fulfill({ json: {
      ok: true, localLabels: { claude: email }, claudeLoginEmail: email, accounts: [], lockouts: [],
      statuses: { claude: 'ok' }, planLimits: [
        { harness: 'claude', rateLimitType: 'seven_day', utilization: refreshed ? 40 : 30 },
        { harness: 'claude', rateLimitType: 'five_hour', expired: true },
      ],
    } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  const go = tab => page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', tab));
  await go('accounts');
  await expect(page.locator('[data-account-id="legacy:claude"] .accounts-row-name')).toHaveText(email);
  await go('usage-limits');
  const group = page.locator('#usage-plan-limits .usage-limit-group');
  await expect(group.locator('.usage-account-label')).toHaveText(email);
  await expect(group.locator('.usage-limit-card:visible')).toHaveCount(1);
  await group.locator('.usage-account-refresh').click();
  await expect(group.locator('.usage-limit-percent')).toContainText('60%');
  await expect(group.locator('.usage-account-label')).toHaveText(email);
  await expect(group.locator('summary')).toHaveCount(0);
  await page.locator('#usage-show-hourly').click();
  const summary = group.locator('details.cr-disclosure > summary');
  await expect(summary).toHaveCSS('list-style-type', 'none');
  await summary.press('Enter');
  await expect(group.locator('.usage-limit-card:visible')).toHaveCount(2);
  await summary.press('Space');
  await expect(group.locator('.usage-limit-card:visible')).toHaveCount(1);
  await page.locator('#usage-show-hourly').click();
  await expect(summary).toHaveCount(0);
  const advanced = page.locator('.usage-resume-advanced.cr-disclosure > summary');
  await expect(advanced).toHaveCSS('list-style-type', 'none');
  await expect(advanced).toHaveCSS('display', 'flex');
  await advanced.click();
  await expect(page.locator('#usage-resume-margin')).toBeVisible();
  await advanced.click();
  await expect(page.locator('#usage-resume-margin')).toBeHidden();
});

test('limits switch is immediate and only resume edits need the pinned footer', async ({ page }, testInfo) => {
  let saves = 0;
  await page.route('**/api/usage/plan-limits*', route => route.fulfill({ json: {
    ok: true, accounts: [], lockouts: [], statuses: { claude: 'ok' },
    planLimits: [{ harness: 'claude', rateLimitType: 'seven_day', utilization: 30 }],
  } }));
  await page.route('**/api/usage/limit-resume/settings', route => {
    const patch = route.request().method() === 'PATCH';
    if (patch) saves++;
    return route.fulfill({ json: { ok: true, settings: patch ? route.request().postDataJSON() : { enabled: false } } });
  });
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'usage-limits'));
  const toggle = page.getByRole('switch').and(page.locator('#usage-show-hourly input'));
  const save = page.locator('#usage-resume-save');
  await expect(toggle).not.toBeChecked();
  await toggle.press('Space');
  await expect(toggle).toBeChecked();
  await expect(save).toBeHidden();
  await toggle.press('Space');
  await page.setViewportSize({ width: 360, height: 740 });
  const backdrop = page.locator('#app-sidebar-backdrop');
  if (await backdrop.isVisible()) await backdrop.click({ position: { x: 355, y: 200 } });
  const head = page.locator('#usage-view-limits .usage-view-head').first();
  expect(await head.evaluate(el => el.nextElementSibling.getBoundingClientRect().top - el.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(6);
  for (const selector of ['#usage-limits-reload', '.usage-account-refresh']) {
    await expect(page.locator(selector).first()).toBeVisible();
    expect((await page.locator(selector).first().boundingBox()).height).toBeLessThan(28);
  }
  const enabled = page.locator('#usage-resume-enabled');
  await enabled.click();
  await expect(save).toBeVisible();
  await enabled.click();
  await expect(save).toBeHidden();
  await enabled.click();
  await toggle.scrollIntoViewIfNeeded();
  await expect(save).toBeInViewport();
  await page.screenshot({ path: testInfo.outputPath('limits-footer.png') });
  await save.click();
  await expect.poll(() => saves).toBe(1);
  await expect(save).toBeHidden();
  await expect(enabled.locator('input')).toBeChecked();
});

test('Polish account dialog labels focus the named controls on mobile', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-theme', 'light');
  });
  const methods = ['codex-cli-chatgpt', 'codex-cli-api-key'].map(method => ({ method, capabilities: caps }));
  await page.route('**/api/integration-profiles', route => route.fulfill({ json: {
    ok: true, enabled: true, adapters: { codex: { managed: true, methods } }, profiles: [],
  } }));
  await ensureMockNewChatEnvironment(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'accounts'));
  await page.locator('.accounts-card[data-harness="codex"]').getByRole('button', { name: 'Dodaj konto' }).click();
  await page.setViewportSize({ width: 320, height: 640 });
  const dialog = page.locator('cr-dialog:has(#accounts-create-label)');
  const surface = dialog.getByRole('dialog', { name: 'Dodaj konto' });
  await expect(surface).toBeVisible();
  await dialog.locator('label[for="accounts-create-label"]').click();
  await expect(dialog.getByRole('textbox', { name: 'Nazwa konta' })).toBeFocused();
  await dialog.locator('label[for="accounts-create-method"]').click();
  await expect(dialog.getByRole('button', { name: 'Sposób logowania' })).toBeFocused();
  const gap = await dialog.locator('cr-form-field').evaluateAll(([first, second]) =>
    second.getBoundingClientRect().top - first.getBoundingClientRect().bottom);
  expect(gap).toBeGreaterThanOrEqual(8);
  await surface.screenshot({ path: testInfo.outputPath('account-pl.png') });
  await dialog.getByRole('button', { name: 'Anuluj' }).click();
  await expect(dialog).toBeHidden();
});
