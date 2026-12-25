import { ISOLATED_DATA_DIR as dataDir } from './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { saveProfileRegistry } from '../lib/integration-profiles/registry.js';
import { registerUsageRoutes } from '../lib/routes/usage-routes.js';
import { claudeLoginEmail } from '../lib/claude/claude-login-email.js';
import { accountScope } from '../lib/usage/plan-accounts.js';
import { noteHarnessPlanLimit } from '../lib/usage/harness-health.ts';
import { noteHarnessUsageLimit } from '../lib/harness-usage-limits.js';
import { ensureClaudeProfileDir, resolveClaudeProfileContext } from '../lib/claude/claude-profile.ts';
import { setClaudeSdkForTests, resetClaudeSdkForTests } from '../lib/claude/claude-sdk.ts';

test('account panel isolates logins, generations, lockouts and live Claude readings', { skip: !['linux', 'win32'].includes(process.platform) }, async t => {
  process.env.CRETLI_INTEGRATION_PROFILES_ENABLED = '1';
  process.env.CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS = process.platform;
  process.env.CRETLI_CLAUDE_AUTH_MODE = 'subscription';
  const profiles = ['a', 'b', 'c', 'archived'].map(id => ({
    harness: 'claude', id, label: id, authMethod: 'claude-cli-config-dir', identityGeneration: 2,
    billingAccountId: 'shared-wallet', status: id === 'archived' ? 'archived' : 'active',
  }));
  saveProfileRegistry({ profiles, defaults: { claude: 'b' } });
  const calls = [];
  const usage = new Map();
  for (const [i, profile] of profiles.slice(0, 2).entries()) {
    const dir = ensureClaudeProfileDir(resolveClaudeProfileContext(accountScope(profile)));
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'test-only' } }));
    usage.set(dir, i ? 20 : 80);
  }
  setClaudeSdkForTests({ query({ options }) {
    const dir = options.env.CLAUDE_CONFIG_DIR;
    calls.push(dir);
    return { usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
      rate_limits_available: true, rate_limits: { five_hour: { utilization: usage.get(dir), resets_at: new Date(Date.now() + 3600000).toISOString() } },
    }) };
  } });
  t.after(resetClaudeSdkForTests);
  const routes = new Map();
  registerUsageRoutes({ get: (url, handler) => routes.set(url, handler), post() {} }, { dataDir, readClaudeLoginEmail: async () => 'home@example.com' });
  const read = async (profile, force = false) => {
    const query = { scope: 'accounts', force: force ? '1' : '0', ...(profile ? accountScope(profile) : {}) };
    const res = { json: body => body, status: () => res };
    return routes.get('/api/usage/plan-limits')({ query }, res);
  };
  const host = { dataDir, harness: 'claude', authMode: 'subscription', rateLimitType: 'five_hour', utilization: 99 };
  noteHarnessPlanLimit({ ...host, credentialProfileId: 'legacy:claude', utilization: 12, observedAt: new Date(Date.now() - 60000).toISOString() });
  noteHarnessPlanLimit(host);
  noteHarnessPlanLimit({ ...host, ...accountScope(profiles[0]), credentialProfileGeneration: 1 });
  noteHarnessUsageLimit({ dataDir, harness: 'claude', model: 'test', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: new Date(Date.now() + 3600000).toISOString(), ...accountScope(profiles[0]) });
  assert.equal((await read(profiles[0])).status, 'ok');
  assert.equal((await read(profiles[1])).status, 'ok');
  assert.equal((await read(profiles[2])).status, 'login-required');
  await read(profiles[0]);
  assert.deepEqual(calls, [...usage.keys()]);
  await read(profiles[0], true);
  assert.deepEqual(calls, [...usage.keys(), calls[0]]);
  const result = await read();
  assert.equal(result.localLabels.claude, 'home@example.com');
  assert.deepEqual(result.planLimits.map(row => row.utilization), [99]);
  assert.deepEqual(result.accounts.map(a => a.planLimits.map(row => row.utilization)), [[80], [20], []]);
  assert.equal(result.accounts[1].isDefault, true);
  assert.deepEqual(result.accounts.map(a => a.lockouts.length), [1, 0, 0]);
  assert.equal(result.lockouts.length, 0);
  assert.doesNotMatch(JSON.stringify(result), /shared-wallet|test-only|config-dir/);
});

test('manual local refresh selects one reader and reports unavailable stored data', async () => {
  const routes = new Map();
  let unrelated = 0;
  let forced = false;
  registerUsageRoutes({ get: (url, handler) => routes.set(url, handler), post() {} }, {
    dataDir, planLimitRefreshers: [async () => { unrelated++; }],
    readCodexPlanLimits: async options => {
      forced = options.force;
      return { available: true, stored: true, windows: [{ utilization: 12 }] };
    },
  });
  const result = await routes.get('/api/usage/plan-limits')({
    query: { scope: 'local', harness: 'codex', force: '1' },
  }, { json: body => body });
  assert.equal(unrelated, 0);
  assert.equal(forced, true);
  assert.deepEqual(result.statuses, { codex: 'unavailable' });
});

test('only signed-in Claude subscription metadata supplies a display address', () => {
  const valid = { loggedIn: true, authMethod: 'claude.ai', email: 'home@example.com', orgName: 'ignored' };
  assert.equal(claudeLoginEmail(valid), valid.email);
  assert.equal(claudeLoginEmail({ ...valid, loggedIn: false }), '');
  assert.equal(claudeLoginEmail({ ...valid, authMethod: 'api-key' }), '');
  assert.equal(claudeLoginEmail({ ...valid, email: 'invalid' }), '');
  assert.equal(claudeLoginEmail(null), '');
});
