import { isIntegrationProfilesEnabled } from '../integration-profiles/contract.js';
/**
 * Claude subscription plan quotas in the same payload shape as Codex plan limits.
 * A live session is asked through the SDK usage request; otherwise the stored
 * rate-limit snapshots (from `rate_limit_event`) are returned.
 */
import { getClaudeAuthMode } from './claude-auth-mode.ts';
import { acquireClaudeProfileRunLock, resolveClaudeProfileContext, type ClaudeProfileRef } from './claude-profile.ts';
import { loadClaudeSdk } from './claude-sdk.ts';
import { ensureWslWindowsMountHealthy } from './claude-wsl-mount.ts';
import { noteHarnessPlanLimit, readHarnessPlanLimits } from '../usage/harness-health.ts';

const READ_TIMEOUT_MS = 6000;
const WINDOW_TYPES = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_oauth_apps'];

interface UsageWindowRaw { utilization?: unknown; resets_at?: unknown }
/** Loose view of `SDKControlGetUsageResponse` (only the fields read here). */
export interface ClaudeUsageResponse {
  rate_limits_available?: unknown;
  rate_limits?: Record<string, UsageWindowRaw | null | undefined> | null;
  subscription_type?: unknown;
}

interface ClaudeLimitWindow {
  harness: string;
  authMode: string;
  source: string;
  observedAt: string;
  rateLimitType: string;
  utilization?: number;
  resetsAt?: string;
}

export interface ClaudeUsageLimits {
  available: true;
  observedAt: string;
  windows: ClaudeLimitWindow[];
  planType: string | null;
}

/** Live query handle: only the experimental usage request is read here. */
interface ClaudeUsageQuery {
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: unknown;
}

function validPercent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

/**
 * @param response `SDKControlGetUsageResponse`
 */
export function normalizeClaudeUsageLimits(
  response: ClaudeUsageResponse | null | undefined,
  observedAt: string = new Date().toISOString(),
): ClaudeUsageLimits | null {
  if (!response || response.rate_limits_available !== true || !response.rate_limits) return null;
  const windows: ClaudeLimitWindow[] = [];
  for (const type of WINDOW_TYPES) {
    const window = response.rate_limits[type];
    if (!window || typeof window !== 'object') continue;
    const utilization = validPercent(window.utilization);
    const reset = Date.parse(window.resets_at as string);
    windows.push({
      harness: 'claude', authMode: 'subscription', source: 'claude-sdk-usage', observedAt, rateLimitType: type,
      ...(utilization === undefined ? {} : { utilization }),
      ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
    });
  }
  return {
    available: true, observedAt, windows,
    planType: typeof response.subscription_type === 'string' ? response.subscription_type : null,
  };
}

/**
 * Ask a live query for plan limits; never throws and never outlives the timeout.
 * Resolves `reason` to explain a null result.
 */
async function readQueryUsageLimits(query: ClaudeUsageQuery | null | undefined): Promise<{ limits: ClaudeUsageLimits | null; reason: string }> {
  if (!query) return { limits: null, reason: 'no-session' };
  const read = query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
  if (typeof read !== 'function') return { limits: null, reason: 'unsupported' };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      (read as (this: ClaudeUsageQuery, options: { skipBehaviors: boolean }) => unknown).call(query, { skipBehaviors: true }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), READ_TIMEOUT_MS); }),
    ]);
    const limits = normalizeClaudeUsageLimits(response as ClaudeUsageResponse | null | undefined);
    return { limits, reason: limits ? 'ok' : 'unavailable' };
  } catch (error) {
    return { limits: null, reason: (error as { message?: unknown } | null)?.message === 'timeout' ? 'timeout' : 'error' };
  } finally {
    clearTimeout(timer);
  }
}

/** Stored snapshots reshaped like a live read; marked as not freshly observed. */
export function buildStoredClaudePlanLimits({ dataDir }: { dataDir?: string } = {}) {
  const rows = readHarnessPlanLimits('claude', { dataDir }).filter((row) => row.rateLimitType && !row.scopeMismatch);
  if (!rows.length) return { available: false, reason: 'no-data' };
  return {
    available: true, stored: true,
    observedAt: rows.map((row) => row.observedAt).sort().pop() || null,
    planType: null,
    windows: rows.map((row) => ({
      rateLimitType: row.rateLimitType,
      ...(typeof row.utilization === 'number' ? { utilization: row.utilization } : {}),
      ...(row.resetsAt ? { resetsAt: row.resetsAt } : {}),
      ...(row.status ? { status: row.status } : {}),
      observedAt: row.observedAt,
    })),
  };
}

/** Successful ephemeral reads are reused briefly so repeated panel opens do not spawn the CLI each time. */
const EPHEMERAL_CACHE_MS = 30_000;
/**
 * A failed read (unavailable, timeout, error) is reused for longer. Without it every model_pick whose Claude
 * reading is stale spawned another full Claude CLI process (hundreds of MB RSS plus its own children) while the
 * usage endpoint kept answering `rate_limits_available: false`.
 */
const EPHEMERAL_FAILURE_CACHE_MS = 10 * 60_000;
let ephemeralCache: { at: number; limits: ClaudeUsageLimits } | null = null;
let ephemeralFailure: { at: number; reason: string } | null = null;
let ephemeralInFlight: Promise<{ limits: ClaudeUsageLimits | null; reason: string }> | null = null;

/** Test-only: forget cached ephemeral results. */
export function resetClaudePlanLimitsCacheForTests(): void {
  ephemeralCache = null;
  ephemeralFailure = null;
  ephemeralInFlight = null;
}

/**
 * Throwaway query options: the usage read needs only the CLI's auth. Filesystem settings (hooks, plugins),
 * MCP servers and a persisted transcript would only add child processes, MCP connections back to this server
 * and session files for every read.
 */
const EPHEMERAL_QUERY_OPTIONS = Object.freeze({
  settingSources: [],
  mcpServers: {},
  strictMcpConfig: true,
  persistSession: false,
});

/**
 * Reads plan limits without a chat session: starts a throwaway SDK query whose
 * prompt never yields (so no model call or tokens), asks it for usage and
 * closes it. Typically ~1 s. Concurrent callers share one read.
 */
function readEphemeralUsageLimits(force = false): Promise<{ limits: ClaudeUsageLimits | null; reason: string }> {
  const now = Date.now();
  if (!force && ephemeralCache && now - ephemeralCache.at < EPHEMERAL_CACHE_MS) {
    return Promise.resolve({ limits: ephemeralCache.limits, reason: 'ok' });
  }
  if (!force && ephemeralFailure && now - ephemeralFailure.at < EPHEMERAL_FAILURE_CACHE_MS) {
    return Promise.resolve({ limits: null, reason: ephemeralFailure.reason });
  }
  if (!ephemeralInFlight) {
    ephemeralInFlight = runEphemeralUsageRead().then((result) => {
      if (result.limits) {
        ephemeralCache = { at: Date.now(), limits: result.limits };
        ephemeralFailure = null;
      } else {
        ephemeralCache = null;
        ephemeralFailure = { at: Date.now(), reason: result.reason };
      }
      return result;
    }).finally(() => { ephemeralInFlight = null; });
  }
  return ephemeralInFlight;
}

async function runEphemeralUsageRead(env?: NodeJS.ProcessEnv): Promise<{ limits: ClaudeUsageLimits | null; reason: string }> {
  let release: () => void = () => {};
  const idle = new Promise<void>((resolve) => { release = resolve; });
  let query: (ClaudeUsageQuery & { close?: () => void }) | null = null;
  try {
    if (!env) env = (await import('./claude-api-key.ts')).buildClaudeProcessEnv({ authMode: 'subscription' });
    const sdk = await loadClaudeSdk();
    await ensureWslWindowsMountHealthy();
    query = sdk.query({
      // eslint-disable-next-line require-yield -- keeps the prompt stream open until the usage read is released
      prompt: (async function* () { await idle; })(),
      options: { cwd: process.cwd(), env, ...EPHEMERAL_QUERY_OPTIONS },
    });
    return await readQueryUsageLimits(query);
  } catch {
    return { limits: null, reason: 'error' };
  } finally {
    release();
    try { query?.close?.(); } catch { /* already closed */ }
  }
}

export async function getClaudePlanLimits(
  { dataDir, query, allowEphemeral = false, force = false, credentialProfile }: { dataDir?: string; query?: ClaudeUsageQuery | null; allowEphemeral?: boolean; force?: boolean; credentialProfile?: ClaudeProfileRef | null } = {},
) {
  const explicitProfileId = String(credentialProfile?.credentialProfileId || '').trim();
  if (explicitProfileId && !explicitProfileId.startsWith('legacy:') && !isIntegrationProfilesEnabled()) {
    return { available: false, reason: 'profile-limits-unavailable' };
  }
  if (!resolveClaudeProfileContext(credentialProfile).legacy) {
    // Only the profile's own live session may answer: the ephemeral read and the stored snapshots
    // are process-wide and would report the host account's quota.
    const { limits } = await readQueryUsageLimits(query);
    return limits ? { ...limits, liveStatus: 'ok' } : { available: false, reason: 'profile-no-live-session' };
  }
  if (getClaudeAuthMode() !== 'subscription') return { available: false, reason: 'api-key' };
  let { limits, reason } = await readQueryUsageLimits(query);
  if (!limits && !query && allowEphemeral) ({ limits, reason } = await readEphemeralUsageLimits(force));
  if (limits) {
    for (const row of limits.windows) noteHarnessPlanLimit({ ...row, dataDir });
    return { ...limits, liveStatus: 'ok' };
  }
  // The stored events only carry a percentage near a threshold; say why the live read did not run.
  if (reason !== 'no-session') console.warn(`[claude-plan-limits] live read skipped: ${reason}`);
  return { ...buildStoredClaudePlanLimits({ dataDir }), liveStatus: reason };
}


// Only the account dashboard opts into a separate CLI process for a managed account.
// A busy profile must never hold up a chat or fall back to the host login.
export async function refreshClaudeAccountLimits(
  credentialProfile: { credentialProfileId: string; credentialProfileGeneration: number; authMethod: string; accountId: string },
  dataDir?: string,
  force = false,
) {
  const profile = resolveClaudeProfileContext(credentialProfile);
  if (profile.legacy) return 'unavailable';
  const release = await acquireClaudeProfileRunLock(profile, AbortSignal.timeout(250)).catch(() => null);
  if (!release) {
    // A streaming session can answer a read-only control request while the
    // profile lock prevents starting a competing process.
    const { getClaudeProfileQuery } = await import('./claude-agent-ws.ts');
    const { limits } = await readQueryUsageLimits(getClaudeProfileQuery(profile.key));
    if (!limits?.windows.length) return 'busy';
    if (resolveClaudeProfileContext(credentialProfile).key !== profile.key) return 'unavailable';
    for (const row of limits.windows) noteHarnessPlanLimit({ ...row, ...credentialProfile, dataDir });
    return 'ok';
  }
  try {
    const current = resolveClaudeProfileContext(credentialProfile);
    if (current.legacy) return 'unavailable';
    const { buildClaudeProcessEnv } = await import('./claude-api-key.ts');
    const env = buildClaudeProcessEnv({ profileContext: current });
    const rows = readHarnessPlanLimits('claude', { dataDir, profiles: { claude: credentialProfile } });
    if (!force && rows.some(row => row.credentialProfileId === profile.profileId && row.source === 'claude-sdk-usage'
      && !row.expired && Date.now() - Date.parse(row.observedAt) < EPHEMERAL_CACHE_MS)) return 'ok';
    const { limits } = await runEphemeralUsageRead(env);
    if (!limits?.windows.length) return 'unavailable';
    for (const row of limits.windows) noteHarnessPlanLimit({ ...row, ...credentialProfile, dataDir });
    return 'ok';
  } catch (error) {
    return (error as { code?: string }).code === 'claude_profile_not_authenticated' ? 'login-required' : 'unavailable';
  } finally {
    release();
  }
}
