import './helpers/isolated-data-dir.js';
import './helpers/default-optional-harnesses.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { emptyUsageTokens } from '../lib/usage/usage-event.js';
import { loadUsageSummary, recordUsage } from '../lib/usage/usage-ledger.ts';
import { readUsageEvents } from '../lib/persist/usage-persist.js';
import { beginHarnessRun, buildHarnessDeltaUsage, buildHarnessRunUsage } from '../lib/usage/harness-usage.ts';
import { stageRunProfile, runLimitScope, profileUsageFields } from '../lib/usage/run-profile.js';
import {
  filterLockoutRowsForProfiles,
  lockoutAppliesToScope,
  resolvePinnedProfileScopes,
} from '../lib/usage/profile-scope.js';
import { fingerprintBillingCredential } from '../lib/usage/billing-account-fingerprint.ts';
import {
  linkProfileToBillingAccount,
  resolveBillingAccountForUsage,
  upsertBillingAccount,
} from '../lib/usage/billing-account-registry.ts';
import { loadBillingAccountsDocument } from '../lib/persist/billing-accounts-persist.js';
import {
  getHarnessUsageLimit,
  listHarnessUsageLimits,
  noteHarnessUsageLimit,
  noteHarnessStartupFailureLockout,
} from '../lib/harness-usage-limits.js';
import { armChatUsageLimitPause, buildPauseRecord, normalizePauseRecord } from '../lib/usage-limit-paused.js';
import { parseLimitsProfileSelector } from '../lib/routes/usage-routes.js';

const SECRET = 'b'.repeat(64);
const SECRET_ID = 'profile-scope-secret';
const ENDPOINT = 'https://api.anthropic.com';
const FUTURE = () => new Date(Date.now() + 3 * 3600 * 1000).toISOString();

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-profile-scope-'));
  const ctx = {
    dataDir: dir,
    accountsFilePath: path.join(dir, 'billing-accounts.json'),
    secretFilePath: path.join(dir, 'billing-hmac.json'),
    hmac: { secret: SECRET, secretId: SECRET_ID },
    autoRegister: true,
  };
  return { dir, ctx };
}

const snap = (id, accountId = '', generation = 1) => ({ id, harness: 'claude', identityGeneration: generation, authMethod: 'claude-cli-config-dir', endpoint: ENDPOINT, accountId });
const tokens = (n) => ({ ...emptyUsageTokens(), textInput: n });

function registerAccount(ctx, accountId, profiles, credential = 'cred-one') {
  upsertBillingAccount({
    accountId,
    provider: 'anthropic',
    endpoint: ENDPOINT,
    billingClass: 'subscription_quota',
    keyFingerprint: fingerprintBillingCredential({ secret: SECRET, provider: 'anthropic', endpoint: ENDPOINT, credentialMaterial: credential }),
    fingerprintSecretId: SECRET_ID,
    bindings: profiles.map((profileKey) => ({ harness: 'claude', profileKey, endpoint: ENDPOINT })),
  }, { filePath: ctx.accountsFilePath, hmac: ctx.hmac });
}

test('delayed usage of run A after the default moved to B stays attributed to A', () => {
  const room = { chatId: 'c1', transport: 'claude' };
  stageRunProfile(room, snap('prof-a', 'acct-a'));
  beginHarnessRun(room, { runId: 'run-a' });
  // The default switches to B and a new run starts on the same room.
  stageRunProfile(room, snap('prof-b', 'acct-b'));
  beginHarnessRun(room, { runId: 'run-b' });
  const late = buildHarnessDeltaUsage(room, 'claude', tokens(5), { runId: 'run-a' });
  assert.equal(late.credentialProfileId, 'prof-a');
  assert.equal(late.billingProfileKey, 'prof-a');
  assert.equal(late.accountId, 'acct-a');
  const current = buildHarnessDeltaUsage(room, 'claude', tokens(5), {});
  assert.equal(current.credentialProfileId, 'prof-b');
  const endEvent = buildHarnessRunUsage(room, 'claude', { runId: 'run-a', status: 'completed' });
  assert.equal(endEvent.credentialProfileId, 'prof-a');
  assert.deepEqual(runLimitScope(room, 'run-a'), { credentialProfileId: 'prof-a', accountId: 'acct-a', credentialProfileGeneration: 1, authMethod: 'claude-cli-config-dir' });
  // A run with no staged snapshot never borrows the current profile.
  beginHarnessRun(room, { runId: 'run-none' });
  assert.deepEqual(profileUsageFields(buildHarnessDeltaUsage(room, 'claude', tokens(1), { runId: 'run-none' })).credentialProfileId, undefined);
});

test('legacy snapshot keeps host billing resolution (no billingProfileKey)', () => {
  const fields = profileUsageFields({ id: 'legacy:claude', identityGeneration: 1, endpoint: '', accountId: '' });
  assert.equal(fields.credentialProfileId, 'legacy:claude');
  assert.equal(fields.billingProfileKey, undefined);
});

test('profile run: confirmed account from the snapshot, pending identity never guessed, rotation creates no wallet', () => {
  const { ctx } = tmp();
  registerAccount(ctx, 'acct-a', ['prof-a']);
  const confirmed = recordUsage({ harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r1', billingMode: 'subscription', tokens: tokens(10), ...profileUsageFields(snap('prof-a', 'acct-a')) }, ctx);
  assert.equal(confirmed.accountId, 'acct-a');
  assert.equal(confirmed.credentialProfileId, 'prof-a');
  assert.equal(confirmed.billingClass, 'subscription_quota');
  assert.equal(confirmed.usd, null, 'a subscription never gets an invented API cost');
  const before = loadBillingAccountsDocument({ filePath: ctx.accountsFilePath }).accounts.length;
  // Profile with no confirmed account (expired / rotated token): pending, no new wallet.
  const pending = recordUsage({ harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r2', billingMode: 'subscription', tokens: tokens(10), ...profileUsageFields(snap('prof-x', '')) }, ctx);
  assert.equal(pending.accountId, undefined);
  assert.equal(pending.billingAccountIdentityStatus, 'pending_identity');
  // Snapshot names an account the registry does not hold: still not trusted.
  const unknown = recordUsage({ harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r3', billingMode: 'subscription', tokens: tokens(10), ...profileUsageFields(snap('prof-y', 'acct-ghost')) }, ctx);
  assert.equal(unknown.accountId, undefined);
  assert.equal(loadBillingAccountsDocument({ filePath: ctx.accountsFilePath }).accounts.length, before, 'no wallet auto-registered for a profile run');
});

test('two profiles link to one wallet only with a confirmed credential fingerprint', () => {
  const { ctx } = tmp();
  registerAccount(ctx, 'acct-w', ['prof-1']);
  const bindingTwo = { harness: 'claude', profileKey: 'prof-2', endpoint: ENDPOINT };
  assert.equal(linkProfileToBillingAccount('acct-w', bindingTwo, {}, ctx).linked, false);
  const wrong = fingerprintBillingCredential({ secret: SECRET, provider: 'anthropic', endpoint: ENDPOINT, credentialMaterial: 'someone-else' });
  assert.equal(linkProfileToBillingAccount('acct-w', bindingTwo, { observedFingerprint: wrong }, ctx).linked, false);
  const proof = fingerprintBillingCredential({ secret: SECRET, provider: 'anthropic', endpoint: ENDPOINT, credentialMaterial: 'cred-one' });
  assert.equal(linkProfileToBillingAccount('acct-w', bindingTwo, { observedFingerprint: proof }, ctx).linked, true);
  // A link cannot retroactively confirm a run; confirmation must be frozen before start.
  for (const profile of ['prof-1', 'prof-2']) {
    const resolved = resolveBillingAccountForUsage({ harness: 'claude', billingMode: 'subscription', ...profileUsageFields(snap(profile, '')) }, ctx);
    assert.equal(resolved.accountId, undefined);
    assert.equal(resolveBillingAccountForUsage({ harness: 'claude', billingMode: 'subscription', ...profileUsageFields(snap(profile, 'acct-w')) }, ctx).accountId, 'acct-w');
  }
});

test('shared wallet: a limit on profile 1 blocks profile 2 of the same account, independent profile is free', () => {
  const { dir } = tmp();
  assert.equal(noteHarnessUsageLimit({
    harness: 'claude', model: 'sonnet', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour',
    resetAt: FUTURE(), credentialProfileId: 'prof-1', accountId: 'acct-w', dataDir: dir,
  }), true);
  const q = (credentialProfileId, accountId) => getHarnessUsageLimit({ harness: 'claude', model: 'sonnet', dataDir: dir, credentialProfileId, accountId });
  assert.ok(q('prof-1', 'acct-w'), 'same profile is blocked');
  assert.ok(q('prof-2', 'acct-w'), 'same confirmed wallet through another profile is blocked');
  assert.equal(q('prof-3', 'acct-z'), null, 'an independent account is not blocked');
  assert.equal(q('prof-4', ''), null, 'pending identity is not guessed into the wallet');
  assert.ok(getHarnessUsageLimit({ harness: 'claude', model: 'sonnet', dataDir: dir }), 'no selector keeps the unscoped view');
  // Picker/watcher/delegation lists use the frozen per-harness scope map.
  const rows = listHarnessUsageLimits(dir, Date.now(), { claude: { credentialProfileId: 'prof-3', accountId: 'acct-z' } });
  assert.equal(rows.length, 0);
  assert.equal(listHarnessUsageLimits(dir, Date.now(), { claude: { credentialProfileId: 'prof-2', accountId: 'acct-w' } }).length, 1);
  assert.equal(listHarnessUsageLimits(dir, Date.now(), { codex: { credentialProfileId: 'x' } }).length, 1, 'other harness entry does not scope claude rows');
});

test('two profiles keep separate lockout rows for the same incident', () => {
  const { dir } = tmp();
  const reset = FUTURE();
  for (const profile of ['p-a', 'p-b']) {
    noteHarnessUsageLimit({ harness: 'claude', source: 'rate-limit-event', status: 'rejected', rateLimitType: 'five_hour', resetAt: reset, credentialProfileId: profile, dataDir: dir });
  }
  assert.equal(listHarnessUsageLimits(dir).length, 2);
});

test('legacy / ambiguous rows stay conservative; infrastructure rows ignore the profile', () => {
  const legacy = { harness: 'claude', model: '', resetAt: FUTURE() };
  assert.equal(lockoutAppliesToScope(legacy, { credentialProfileId: 'p', accountId: 'a' }), true);
  const accountOnly = { harness: 'claude', model: '', accountId: 'acct-1', resetAt: FUTURE() };
  assert.equal(lockoutAppliesToScope(accountOnly, { credentialProfileId: 'p', accountId: '' }), true, 'unknown identity cannot prove independence');
  assert.equal(lockoutAppliesToScope(accountOnly, { credentialProfileId: 'p', accountId: 'acct-2' }), false);
  assert.equal(lockoutAppliesToScope({ harness: 'claude', credentialProfileId: 'other', code: 'startup_failure' }, { credentialProfileId: 'p', accountId: 'a' }), true);
  assert.equal(filterLockoutRowsForProfiles([legacy], {}).length, 1);
  const { dir } = tmp();
  noteHarnessStartupFailureLockout({ harness: 'claude', model: 'sonnet', workspaceFolder: '/tmp/ws-a', dataDir: dir, error: 'spawn failed' });
  const startup = listHarnessUsageLimits(dir);
  for (const row of startup) assert.equal(lockoutAppliesToScope(row, { credentialProfileId: 'any', accountId: 'any' }), true);
});

test('pinned scopes come from the frozen pin and registry account, never from defaults', () => {
  const registry = { profiles: [{ id: 'p1', billingAccountId: 'acct-1' }, { id: 'p2', billingAccountId: '' }], defaults: { claude: 'p2' } };
  const scopes = resolvePinnedProfileScopes({ credentialProfileId: 'p1', credentialProfileMap: { codex: 'p2' } }, { transport: 'claude', registry });
  assert.deepEqual(scopes.claude, { credentialProfileId: 'p1', accountId: 'acct-1' });
  assert.deepEqual(scopes.codex, { credentialProfileId: 'p2', accountId: '' });
});

test('usage-limit pause keeps the frozen profile and never rotates accounts', () => {
  const calls = [];
  const deps = {
    getLimit: (input) => { calls.push(input); return { resetAt: FUTURE(), model: '', code: 'usage_limit', resetSource: 'provider' }; },
    resolveContext: () => ({ context: 'legacy_ad_hoc' }),
    settings: { usageLimitResume: { enabled: true } },
    dataDir: tmp().dir,
  };
  const record = armChatUsageLimitPause({
    chat: { id: 'chat-1' }, harness: 'claude', model: 'sonnet', credentialProfileId: 'prof-a', accountId: 'acct-a',
  }, deps);
  assert.equal(calls[0].credentialProfileId, 'prof-a');
  assert.equal(calls[0].accountId, 'acct-a');
  assert.equal(record.credentialProfileId, 'prof-a');
  assert.equal(normalizePauseRecord(record).accountId, 'acct-a');
  const built = buildPauseRecord({ subjectType: 'chat', subjectId: 'c', harness: 'claude', resetAt: FUTURE(), credentialProfileId: 'prof-a' });
  assert.equal(built.credentialProfileId, 'prof-a');
  assert.equal(buildPauseRecord({ subjectType: 'chat', subjectId: 'c', harness: 'claude' }).credentialProfileId, undefined);
});

test('profiled limits selector: partial selectors fail closed, harness comes from the profile', () => {
  assert.deepEqual(parseLimitsProfileSelector({}), { none: true });
  assert.equal(parseLimitsProfileSelector({ credentialProfileId: 'legacy:claude' }).error.status, 400);
  assert.equal(parseLimitsProfileSelector({ credentialProfileGeneration: '1' }).error.status, 400);
  assert.equal(parseLimitsProfileSelector({ credentialProfileId: 'nope-profile', credentialProfileGeneration: '1' }).error.status, 404);
  assert.equal(parseLimitsProfileSelector({ credentialProfileId: 'legacy:codex', credentialProfileGeneration: '2' }).error.code, 'profile_identity_generation_stale');
  const codex = parseLimitsProfileSelector({ credentialProfileId: 'legacy:codex', credentialProfileGeneration: '1' });
  assert.equal(codex.harness, 'codex');
  assert.equal(parseLimitsProfileSelector({ credentialProfileId: 'legacy:claude', credentialProfileGeneration: '1' }).harness, 'claude');
});

test('ledger headline sums are identical with and without profile/account attribution (history untouched)', () => {
  const plain = tmp();
  const attributed = tmp();
  registerAccount(attributed.ctx, 'acct-a', ['prof-a']);
  const base = [
    { harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r-own', reportedUsd: 0.5, billingClass: 'api_metered', accountingScope: 'own', tokens: tokens(100) },
    { harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r-cons', reportedUsd: 1.25, billingClass: 'api_metered', accountingScope: 'consolidated', tokens: tokens(40) },
    { harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', runId: 'r-sub', billingMode: 'subscription', accountingScope: 'own', tokens: tokens(7) },
  ];
  for (const partial of base) {
    recordUsage(partial, plain.ctx);
    recordUsage({ ...partial, ...profileUsageFields(snap('prof-a', 'acct-a')) }, attributed.ctx);
  }
  const pick = (s) => ({
    totalUsd: s.totalUsd, estimatedUsd: s.estimatedUsd, unpricedEvents: s.unpricedEvents, tokens: s.tokens,
    tokensByScope: s.tokensByScope, usdByScope: s.usdByScope, estimatedUsdByScope: s.estimatedUsdByScope,
    eventsByScope: s.eventsByScope, mixed: s.mixed,
  });
  const a = pick(loadUsageSummary({ dataDir: plain.dir }));
  const b = pick(loadUsageSummary({ dataDir: attributed.dir }));
  assert.deepEqual(b, a, 'attribution must not move own/consolidated/usd headline totals');
  assert.equal(a.usdByScope.own, 0.5);
  assert.equal(a.usdByScope.consolidated, 1.25);
  assert.equal(a.eventsByScope.own, 2);
  assert.equal(a.eventsByScope.consolidated, 1);
  // Events recorded before attribution keep no profile stamp.
  assert.ok(readUsageEvents({ dataDir: plain.dir }).every((e) => e.credentialProfileId === undefined && e.accountId === undefined));
});

test('usage-limit resume checks the lockout of the paused profile only (no rotation)', async () => {
  const { createUsageLimitResumeKind } = await import('../lib/usage-limit-resume-executor.js');
  const seen = [];
  const kind = createUsageLimitResumeKind({
    getLimit: (input) => { seen.push(input); return null; },
    estimateCostTier: () => 2,
    loadChat: (id) => ({ id }),
    getTransport: () => 'claude',
    hasChatRunAdapter: () => true,
    startChatRun: async () => ({ accepted: true }),
    lookupChatRunRequest: () => null,
    probeChatRunLiveness: () => ({ known: true, busy: false }),
    getDelegation: () => null,
    retryDelegation: async () => ({ ok: true }),
  });
  await kind.prepare({
    subjectType: 'chat', subjectId: 'c1', harness: 'claude', model: '', subjectModel: 'sonnet',
    credentialProfileId: 'prof-a', accountId: 'acct-a',
  });
  assert.equal(seen[0].credentialProfileId, 'prof-a');
  assert.equal(seen[0].accountId, 'acct-a');
});

test('late recordUsage never upgrades a pending run after a link, or moves confirmed A after binding B', () => {
  const { ctx } = tmp();
  const pendingSnapshot = profileUsageFields(snap('prof-late'));
  registerAccount(ctx, 'acct-a', ['prof-late']);
  const confirmedSnapshot = profileUsageFields(snap('prof-late', 'acct-a'));
  registerAccount(ctx, 'acct-b', ['prof-late'], 'cred-two');
  const event = (fields, runId) => recordUsage({ harness: 'claude', provider: 'anthropic', model: 'claude-sonnet-4', billingMode: 'subscription', runId, tokens: tokens(9), ...fields }, ctx);
  const latePending = event(pendingSnapshot, 'late-pending');
  assert.equal(latePending.accountId, undefined);
  assert.equal(latePending.billingAccountIdentityStatus, 'pending_identity');
  assert.equal(event(confirmedSnapshot, 'late-confirmed').accountId, 'acct-a');
  assert.equal(loadBillingAccountsDocument({ filePath: ctx.accountsFilePath }).accounts.length, 2);
});
