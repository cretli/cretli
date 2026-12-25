import { isIntegrationProfilesEnabled } from '../integration-profiles/contract.js';
import { resolveCodexProfileContext, assertCodexProfileLive, type CodexProfileRef } from './codex-profile.ts';
/** Read ChatGPT plan quotas without starting an inference turn. */
import { spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import type { CodexAppServerChild, CodexAppServerSpawn, CodexRpcMessage } from './codex-app-server.ts';
import { statSync } from 'node:fs';
import { buildCodexProcessEnv } from './codex-api-key.ts';
import { getCodexAuthMode } from './codex-auth-mode.ts';
import { hasCodexChatGptAuth, resolveCodexAuthJsonPath } from './codex-chatgpt-auth.ts';
import { resolveCodexCli, isCodexCliFound } from './codex-cli.ts';
import { resolveCodexHomeDir } from './codex-home.ts';
import { noteHarnessPlanLimit } from '../usage/harness-health.ts';

const CACHE_MS = 60000;
const TIMEOUT_MS = 8000;
interface PlanLimitWindow {
  harness: string;
  authMode: string;
  source: string;
  observedAt: string;
  rateLimitType: string;
  utilization?: number;
  resetsAt?: string;
}

export interface CodexPlanLimitsAvailable {
  available: true;
  observedAt: string;
  windows: PlanLimitWindow[];
  planType: string | null;
  credits: { balance: string | null; unlimited: boolean } | null;
  resetCreditsAvailable: number | null;
}

export type CodexPlanLimits =
  | CodexPlanLimitsAvailable
  | { available: false; reason: string; error?: string };

/** Loose view of the `account/rateLimits/read` result (only fields read here). */
interface RateLimitBucket {
  limitId?: unknown;
  planType?: unknown;
  credits?: { balance?: unknown; unlimited?: unknown } | null;
  primary?: RateLimitWindowRaw | null;
  secondary?: RateLimitWindowRaw | null;
}
interface RateLimitWindowRaw { windowDurationMins?: unknown; usedPercent?: unknown; resetsAt?: unknown }
export interface CodexRateLimitsResult {
  rateLimitsByLimitId?: Record<string, RateLimitBucket> | null;
  rateLimits?: RateLimitBucket | null;
  rateLimitResetCredits?: { availableCount?: unknown } | null;
}

let cache: { key: string; at: number; value: CodexPlanLimits } | null | undefined;
let pending: { key: string; promise: Promise<CodexPlanLimits> } | null | undefined;

/** Normalize only quota fields; never expose account ids or reset credit ids. */
export function normalizeCodexPlanLimits(result: CodexRateLimitsResult | null | undefined, observedAt: string = new Date().toISOString()): CodexPlanLimitsAvailable {
  const buckets = result?.rateLimitsByLimitId && typeof result.rateLimitsByLimitId === 'object'
    ? Object.values(result.rateLimitsByLimitId) : [result?.rateLimits];
  const windows: PlanLimitWindow[] = [];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const lane of ['primary', 'secondary'] as const) {
      const window = bucket[lane];
      if (!window || typeof window !== 'object') continue;
      const minutes = window.windowDurationMins;
      const type = minutes === 300 ? 'five_hour' : minutes === 10080 ? 'seven_day' : `${lane}_${minutes ?? 'unknown'}`;
      const bucketId = typeof bucket.limitId === 'string' ? bucket.limitId.slice(0, 100) : 'codex';
      const percent = window.usedPercent;
      const reset = typeof window.resetsAt === 'number' && window.resetsAt > 0 ? new Date(window.resetsAt * 1000) : null;
      windows.push({
        harness: 'codex', authMode: 'chatgpt', source: 'codex-app-server', observedAt,
        rateLimitType: bucketId === 'codex' ? type : `${bucketId}:${type}`,
        ...(typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? { utilization: percent } : {}),
        ...(reset && Number.isFinite(reset.getTime()) ? { resetsAt: reset.toISOString() } : {}),
      });
    }
  }
  const credits = result?.rateLimits?.credits;
  const count = result?.rateLimitResetCredits?.availableCount;
  return {
    available: true, observedAt, windows,
    planType: typeof result?.rateLimits?.planType === 'string' ? result.rateLimits.planType : null,
    credits: credits && typeof credits === 'object' ? {
      balance: typeof credits.balance === 'string' && /^\d+(\.\d+)?$/.test(credits.balance) ? credits.balance : null,
      unlimited: credits.unlimited === true,
    } : null,
    resetCreditsAvailable: typeof count === 'number' && Number.isInteger(count) && count >= 0 ? count : null,
  };
}

/** One bounded JSON-RPC connection, terminated on success, error or timeout. */
export function readCodexRateLimits({ cliPath = resolveCodexCli(), env = buildCodexProcessEnv({ forceChatGpt: true }), spawnFn = spawn as CodexAppServerSpawn, timeoutMs = TIMEOUT_MS }: {
  cliPath?: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: CodexAppServerSpawn;
  timeoutMs?: number;
} = {}): Promise<CodexRateLimitsResult> {
  return new Promise((resolve, reject) => {
    let child: CodexAppServerChild | undefined;
    let lines: Interface | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error: Error | null, result?: CodexRateLimitsResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines?.close();
      child?.stdin?.destroy();
      child?.kill();
      if (error) reject(error);
      else resolve(result as CodexRateLimitsResult);
    };
    const send = (message: unknown) => child!.stdin.write(JSON.stringify(message) + '\n');
    try {
      child = spawnFn(cliPath, ['app-server', '--stdio'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
      child.on('error', () => finish(new Error('Codex CLI could not start.')));
      child.on('close', () => finish(new Error('Codex CLI closed before returning plan limits.')));
      child.stdin.on('error', () => finish(new Error('Codex CLI connection failed.')));
      timer = setTimeout(() => finish(new Error('Codex plan limit read timed out.')), timeoutMs);
      lines = createInterface({ input: child.stdout });
      lines.on('line', (line) => {
        let message: CodexRpcMessage;
        try { message = JSON.parse(line); } catch { return; }
        if (message.id !== 1 && message.id !== 2) return;
        // Do not forward arbitrary upstream error text into the UI or logs.
        if (message.error) return finish(new Error('Codex plan limits are unavailable. Check ChatGPT login and CLI version.'));
        if (message.id === 2) return finish(null, message.result);
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      });
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'cretli', version: '1.0.0' } } });
    } catch {
      finish(new Error('Codex CLI could not start.'));
    }
  });
}

/** Coalesce UI reads and invalidate cached quotas when the login file changes. */
export async function getCodexPlanLimits({ dataDir, credentialProfile, force = false }: { dataDir?: string; force?: boolean; credentialProfile?: CodexProfileRef } = {}): Promise<CodexPlanLimits> {
  const explicitProfileId = String(credentialProfile?.credentialProfileId || '').trim();
  if (explicitProfileId && !explicitProfileId.startsWith('legacy:') && !isIntegrationProfilesEnabled()) {
    return { available: false, reason: 'profile-limits-unavailable' };
  }
  const profile = resolveCodexProfileContext(credentialProfile);
  if (!profile.legacy) { assertCodexProfileLive(profile); return { available: false, reason: 'profile-limits-unavailable' }; }
  if (getCodexAuthMode() !== 'chatgpt') return { available: false, reason: 'api-key' };
  if (!hasCodexChatGptAuth()) return { available: false, reason: 'login-required' };
  if (!isCodexCliFound()) return { available: false, reason: 'cli-missing' };
  const file = resolveCodexAuthJsonPath();
  let identity: string;
  try { const stat = statSync(file); identity = `${file}:${stat.mtimeMs}:${stat.size}`; }
  catch { return { available: false, reason: 'login-required' }; }
  const key = `${identity}:${dataDir || ''}`;
  if (!force && cache?.key === key && Date.now() - cache.at < CACHE_MS) return cache.value;
  if (pending?.key === key) return pending.promise;
  const promise = (async (): Promise<CodexPlanLimits> => {
    let value: CodexPlanLimits;
    try {
      const env = { ...buildCodexProcessEnv({ forceChatGpt: true }), CODEX_HOME: resolveCodexHomeDir() };
      const normalized = normalizeCodexPlanLimits(await readCodexRateLimits({ env }));
      value = normalized;
      for (const row of normalized.windows) noteHarnessPlanLimit({ ...row, dataDir });
    } catch (error) {
      value = { available: false, reason: 'read-failed', error: (error as Error).message };
    }
    cache = { key, at: Date.now(), value };
    return value;
  })();
  pending = { key, promise };
  try { return await promise; }
  finally { if (pending?.promise === promise) pending = null; }
}
