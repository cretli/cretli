import { isIntegrationProfilesEnabled, isLegacyProfileId } from '../integration-profiles/contract.js';
import { loadProfileRegistry } from '../integration-profiles/registry.js';
import { noteHarnessPlanLimit, readHarnessPlanLimits } from './harness-health.ts';
import { listHarnessUsageLimits } from '../harness-usage-limits.js';
import { isInfrastructureLockoutRow } from './profile-scope.js';

export function planAccountRegistry() {
  if (!isIntegrationProfilesEnabled()) return { profiles: [], defaults: {} };
  return loadProfileRegistry();
}

export function accountScope(profile) {
  return {
    credentialProfileId: profile.id,
    credentialProfileGeneration: profile.identityGeneration,
    authMethod: profile.authMethod,
    accountId: profile.billingAccountId,
  };
}

// A shared billing wallet can affect scheduling across profiles. Display each
// provider measurement only under the login that actually produced it.
export function accountReadings(dataDir, profile = null, now = undefined) {
  const scope = profile && accountScope(profile);
  const profiles = scope ? { [profile.harness]: scope } : undefined;
  const belongs = row => scope
    ? row.credentialProfileId === profile.id && row.harness === profile.harness
      && (!row.credentialProfileGeneration || row.credentialProfileGeneration === profile.identityGeneration)
    : !row.credentialProfileId || isLegacyProfileId(row.credentialProfileId);
  // Legacy runs may have been stored with or without an explicit legacy id.
  // Readings are newest first. Carry percentages only within the same reset.
  const windows = new Map();
  const planLimits = readHarnessPlanLimits(profile?.harness || '', { dataDir, profiles, now })
    .filter(belongs)
    .map(({ accountId, credentialProfileId, credentialProfileGeneration, authMethod, ...row }) => row)
    .filter(row => {
      if (!row.rateLimitType || row.scopeMismatch) return true;
      const key = JSON.stringify([row.harness, row.authMode, row.rateLimitType]);
      const latest = windows.get(key);
      if (!latest) {
        windows.set(key, row);
        return true;
      }
      if (latest.resetsAt && latest.resetsAt === row.resetsAt && latest.utilization == null && row.utilization != null) {
        latest.utilization = row.utilization;
        latest.remainingPercent = row.remainingPercent;
        latest.utilizationObservedAt = row.utilizationObservedAt || row.observedAt;
        latest.stale ||= row.stale;
      }
      return false;
    });
  const lockouts = listHarnessUsageLimits(dataDir).filter(row => isInfrastructureLockoutRow(row) ? !profile : belongs(row))
    .map(({ harness, model, resetAt, code, resetSource, rateLimitType, quotaPool }) => ({ harness, model, resetAt, code, resetSource, rateLimitType, quotaPool }));
  return { planLimits, lockouts };
}

export function planAccountOverview(dataDir, registry = planAccountRegistry()) {
  const accounts = [];
  const localLabels = {};
  for (const profile of registry.profiles) {
    if (profile.status !== 'active') continue;
    if (isLegacyProfileId(profile.id)) {
      if (profile.label && profile.label !== 'Legacy') localLabels[profile.harness] = profile.label;
      continue;
    }
    const readings = accountReadings(dataDir, profile);
    if (!['claude', 'codex'].includes(profile.harness) && !readings.planLimits.length && !readings.lockouts.length) continue;
    accounts.push({
      harness: profile.harness, label: profile.label || profile.id,
      credentialProfileId: profile.id, credentialProfileGeneration: profile.identityGeneration,
      isDefault: registry.defaults[profile.harness] === profile.id,
      ...readings,
    });
  }
  return { ok: true, accounts, localLabels, ...accountReadings(dataDir) };
}

export async function refreshPlanAccount(dataDir, profile, force = false) {
  const scope = accountScope(profile);
  if (profile.harness === 'claude') {
    const { refreshClaudeAccountLimits } = await import('../claude/claude-plan-limits.ts');
    return { status: await refreshClaudeAccountLimits(scope, dataDir, force) };
  }
  if (profile.harness !== 'codex') return { status: 'unavailable' };
  const { resolveCodexProfileContext, acquireCodexProfileLock, hasCodexProfileCredentials,
    CODEX_CHATGPT_PROFILE_METHOD, assertCodexProfileLive } = await import('../codex/codex-profile.ts');
  const ctx = resolveCodexProfileContext(scope);
  if (ctx.legacy) return { status: 'unavailable' };
  if (ctx.authMethod !== CODEX_CHATGPT_PROFILE_METHOD) return { status: 'api-key' };
  const release = await acquireCodexProfileLock(ctx, AbortSignal.timeout(250)).catch(() => null);
  if (!release) return { status: 'busy' };
  try {
    if (!hasCodexProfileCredentials(ctx)) return { status: 'login-required' };
    const { buildCodexProcessEnv } = await import('../codex/codex-api-key.ts');
    const { readCodexRateLimits, normalizeCodexPlanLimits } = await import('../codex/codex-plan-limits.ts');
    const env = buildCodexProcessEnv({ credentialProfile: scope });
    const codex = normalizeCodexPlanLimits(await readCodexRateLimits({ env }));
    assertCodexProfileLive(ctx);
    for (const row of codex.windows) noteHarnessPlanLimit({ ...row, ...scope, dataDir });
    return { status: 'ok', codex };
  } catch {
    return { status: 'unavailable' };
  } finally {
    release();
  }
}
