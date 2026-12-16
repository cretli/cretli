/**
 * Claude credential-profile context.
 *
 * Every Claude path (login, status, models, history, native sessions, process
 * start keys, caches, subagent history) derives its identity from one
 * `ClaudeProfileContext`. A non-legacy profile owns a separate
 * `CLAUDE_CONFIG_DIR` (`<data>/claude-profiles/<hash>/g<generation>`), a
 * process environment built WITHOUT mutating `process.env`, and no inherited
 * competing credentials. The `legacy:claude` profile (and the gate being off)
 * keeps the pre-profile sources and priority unchanged.
 *
 * Provider policy (primary sources, fetched 2026-12-09):
 *  - https://code.claude.com/docs/en/legal-and-compliance — developers "may not
 *    collect, store, or intermediate Claude.ai credentials or session tokens —
 *    sign-in to a Claude account must complete through Anthropic's own flow".
 *  - https://code.claude.com/docs/en/authentication — "Log in with multiple
 *    accounts": one CLAUDE_CONFIG_DIR per account; credentials live in
 *    `<dir>/.credentials.json` (Linux/Windows) and the macOS Keychain entry is
 *    keyed to the directory. Two Console sign-ins without API key are NOT
 *    separated by the directory (stored outside it).
 * Consequently Cretli never runs its own PKCE exchange for a new profile; the
 * unmodified official client signs in (see claude-profile-login.ts) and every
 * capability stays false until an operator attests real verification.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import {
  INTEGRATION_PROFILE_ADAPTERS,
  isIntegrationProfilesEnabled,
  isLegacyProfileId,
  requireCredentialProfile,
} from '../integration-profiles/contract.js';
import { loadProfileRegistry } from '../integration-profiles/registry.js';
import { hasClaudeAiOauth } from './claude-subscription.ts';
import { getChatAgentTransport } from '../agent-transport.js';

export const CLAUDE_LEGACY_PROFILE_ID = 'legacy:claude';
/** The only auth method a new Claude profile may use: official CLI login into the profile directory. */
export const CLAUDE_PROFILE_AUTH_METHOD = 'claude-cli-config-dir';
export const CLAUDE_PROFILE_VERIFIED_ENV = 'CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS';

export interface ClaudeProfileContext {
  legacy: boolean;
  profileId: string;
  generation: number;
  /** Isolated config dir; '' for legacy (host sources apply). */
  configDir: string;
  /** Cache/session/cancellation key: `legacy` or `<profileId>@g<generation>`. */
  key: string;
}

export interface ClaudeProfileRef {
  credentialProfileId?: unknown;
  credentialProfileGeneration?: unknown;
}

export interface ClaudeProfileDeps {
  registry?: { profiles: any[] };
  dataDir?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
}

export const LEGACY_CLAUDE_PROFILE_CONTEXT: ClaudeProfileContext = Object.freeze({
  legacy: true, profileId: CLAUDE_LEGACY_PROFILE_ID, generation: 1, configDir: '', key: 'legacy',
});

function coded(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export interface ClaudeProfileCapabilities {
  method: string;
  platform: string;
  /** Provider documentation says the directory isolates this platform's store. */
  documented: boolean;
  /** An operator attested a real two-account check on this platform. */
  verified: boolean;
  /** Cretli-hosted PKCE login. Never allowed for new profiles (provider policy). */
  hostedLogin: false;
  /** Sign-in through the unmodified official client into the profile dir. */
  officialLogin: boolean;
  status: boolean;
  run: boolean;
  models: boolean;
  history: boolean;
  logout: boolean;
  /** Refresh is performed by the official client inside the profile dir only. */
  refresh: 'official-client';
  /** Concurrent processes sharing one profile dir are not confirmed safe: runs are serialized. */
  parallelSameProfile: false;
}

const DOCUMENTED_PLATFORMS = new Set(['linux', 'win32', 'darwin']);

/**
 * Capability matrix. Everything stays false until the operator lists the
 * platform in CRETLI_CLAUDE_PROFILE_VERIFIED_PLATFORMS after a real check with two accounts.
 * macOS has no implemented Keychain store support and cannot be enabled by attestation.
 */
export function getClaudeProfileCapabilities(deps: ClaudeProfileDeps = {}): ClaudeProfileCapabilities {
  const platform = deps.platform || process.platform;
  const env = deps.env || process.env;
  const attested = String(env[CLAUDE_PROFILE_VERIFIED_ENV] || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const documented = DOCUMENTED_PLATFORMS.has(platform);
  const verified = documented && platform !== 'darwin' && attested.includes(platform);
  return {
    method: CLAUDE_PROFILE_AUTH_METHOD, platform, documented, verified,
    hostedLogin: false,
    officialLogin: verified, status: verified, run: verified, models: verified, history: verified, logout: verified,
    refresh: 'official-client',
    parallelSameProfile: false,
  };
}

export function claudeProfileRoot(dataDir?: string): string {
  return dataDir ? path.resolve(dataDir, 'claude-profiles') : resolveDataPath('claude-profiles');
}

/** Hash-derived directory name: no path separators or user text ever reach the filesystem. */
export function claudeProfileDirName(profileId: string): string {
  return `p-${createHash('sha256').update(String(profileId)).digest('hex').slice(0, 24)}`;
}

/**
 * Resolve the profile context of a chat/run. Legacy or gate-off => legacy
 * context. A non-legacy pin must exist in the registry, be active, use the
 * official CLI method, carry no endpoint override and match the current
 * identity generation; otherwise it fails closed (never the host account).
 */
export function resolveClaudeProfileContext(ref: ClaudeProfileRef | null | undefined, deps: ClaudeProfileDeps = {}): ClaudeProfileContext {
  const env = deps.env || process.env;
  if (!isIntegrationProfilesEnabled(env)) return LEGACY_CLAUDE_PROFILE_CONTEXT;
  const id = String(ref?.credentialProfileId || '').trim();
  if (!id || isLegacyProfileId(id)) {
    if (id && id !== CLAUDE_LEGACY_PROFILE_ID) throw coded('profile_harness_mismatch');
    return LEGACY_CLAUDE_PROFILE_CONTEXT;
  }
  const registry = deps.registry || loadProfileRegistry();
  const profile = requireCredentialProfile(registry, id, 'claude', INTEGRATION_PROFILE_ADAPTERS);
  if (profile.authMethod !== CLAUDE_PROFILE_AUTH_METHOD) throw coded('claude_profile_auth_method_unsupported');
  if (profile.endpoint) throw coded('claude_profile_endpoint_unsupported');
  const pinned = Math.max(1, Math.floor(Number(ref?.credentialProfileGeneration) || 1));
  if (pinned !== profile.identityGeneration) throw coded('profile_identity_generation_stale');
  const configDir = path.join(claudeProfileRoot(deps.dataDir), claudeProfileDirName(profile.id), `g${profile.identityGeneration}`);
  return { legacy: false, profileId: profile.id, generation: profile.identityGeneration, configDir, key: `${profile.id}@g${profile.identityGeneration}` };
}

/**
 * Context of a profile by id at its CURRENT identity generation (account-level operations such as
 * login/status/logout act on the profile as it is now, not on a chat's pinned generation).
 */
export function resolveClaudeProfileContextById(profileId: unknown, deps: ClaudeProfileDeps = {}): ClaudeProfileContext {
  const id = String(profileId || '').trim();
  if (!id || !isIntegrationProfilesEnabled(deps.env || process.env)) return LEGACY_CLAUDE_PROFILE_CONTEXT;
  if (isLegacyProfileId(id)) return resolveClaudeProfileContext({ credentialProfileId: id }, deps);
  const registry = deps.registry || loadProfileRegistry();
  const row = registry.profiles.find((profile: any) => profile?.id === id);
  if (!row) throw coded('profile_unavailable');
  return resolveClaudeProfileContext({ credentialProfileId: id, credentialProfileGeneration: row.identityGeneration }, { ...deps, registry });
}

/**
 * True when a chat row/pin belongs to a NON-legacy Claude profile. The harness comes from the
 * chat transport and from the registry row of the pinned id (never from the id text). Another
 * harness's profile is false; a pin that cannot be resolved fails closed (true) so a broken or
 * mismatched context is not a way around the Claude block. Gate off or no/legacy pin => false.
 */
export function isNonLegacyClaudeProfileSource(source: Record<string, any> | null | undefined, deps: ClaudeProfileDeps = {}): boolean {
  if (!isIntegrationProfilesEnabled(deps.env || process.env)) return false;
  const id = String(source?.credentialProfileId ?? source?.credentialProfile?.id ?? '').trim();
  if (!id || isLegacyProfileId(id)) return false;
  if (getChatAgentTransport(source) === 'claude') return true;
  try {
    const registry = deps.registry || loadProfileRegistry();
    const row = registry.profiles.find((profile: any) => profile?.id === id);
    return !row || String(row.harness || '').toLowerCase() === 'claude';
  } catch { return true; }
}

/** Profile reference of a chat row (or run snapshot). */
export function claudeProfileRefOf(source: Record<string, any> | null | undefined): ClaudeProfileRef {
  const snapshot = source?.credentialProfile;
  return {
    credentialProfileId: source?.credentialProfileId ?? snapshot?.id ?? '',
    credentialProfileGeneration: source?.credentialProfileGeneration ?? snapshot?.identityGeneration ?? 1,
  };
}

/** Fails closed unless the platform's capability is verified for running with a profile. */
export function assertClaudeProfileUsable(ctx: ClaudeProfileContext, deps: ClaudeProfileDeps = {}, capability: 'run' | 'status' | 'officialLogin' | 'models' | 'history' | 'logout' = 'run'): void {
  if (ctx.legacy) return;
  if (!getClaudeProfileCapabilities(deps)[capability]) throw coded('claude_profile_capability_unverified');
}

/** Creates (0700) and validates the profile directory; refuses symlink escapes. */
export function ensureClaudeProfileDir(ctx: ClaudeProfileContext, deps: ClaudeProfileDeps = {}): string {
  if (ctx.legacy || !ctx.configDir) throw coded('claude_profile_legacy_has_no_dir');
  const root = claudeProfileRoot(deps.dataDir);
  fs.mkdirSync(ctx.configDir, { recursive: true, mode: 0o700 });
  const realRoot = fs.realpathSync(root);
  const realDir = fs.realpathSync(ctx.configDir);
  const rel = path.relative(realRoot, realDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw coded('claude_profile_dir_escape');
  try { fs.chmodSync(root, 0o700); fs.chmodSync(path.dirname(realDir), 0o700); fs.chmodSync(realDir, 0o700); } catch { /* best effort on foreign filesystems */ }
  return realDir;
}

const STRIP_EXACT = new Set([
  'GOOGLE_APPLICATION_CREDENTIALS', 'CLOUD_ML_REGION', 'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'CLAUDE_CODE_SUBPROCESS_ENV_SCRUB',
]);
const STRIP_PREFIXES = ['ANTHROPIC_', 'AWS_', 'CLAUDE_CODE_USE_', 'CLAUDE_CODE_OAUTH', 'CLAUDE_CODE_API'];

/**
 * Environment for one profile's process. A copy of `base` without every
 * competing credential/endpoint/provider switch, pointing at the profile dir.
 * `process.env` is only ever read (as the default base), never written.
 */
export function buildClaudeProfileEnv(base: Record<string, string | undefined>, ctx: ClaudeProfileContext, deps: ClaudeProfileDeps = {}): Record<string, string | undefined> {
  if (ctx.legacy) throw coded('claude_profile_legacy_has_no_dir');
  assertClaudeProfileUsable(ctx, deps, 'run');
  if (fs.existsSync(path.join(ctx.configDir, '.cretli-logged-out'))) throw coded('claude_profile_not_authenticated');
  const env: Record<string, string | undefined> = { ...base };
  for (const key of Object.keys(env)) {
    if (STRIP_EXACT.has(key) || STRIP_PREFIXES.some((prefix) => key.startsWith(prefix))) delete env[key];
  }
  env.CLAUDE_CONFIG_DIR = ensureClaudeProfileDir(ctx, deps);
  return env;
}

/** Secret-free status: whether the profile directory holds a Claude login. */
export function readClaudeProfileStatus(ctx: ClaudeProfileContext, deps: ClaudeProfileDeps = {}): { profileId: string; generation: number; signedIn: boolean; capability: boolean } {
  const capability = ctx.legacy ? true : getClaudeProfileCapabilities(deps).status;
  const signedIn = !ctx.legacy && capability && !fs.existsSync(path.join(ctx.configDir, '.cretli-logged-out')) && hasClaudeAiOauth(ctx.configDir);
  return { profileId: ctx.profileId, generation: ctx.generation, signedIn, capability };
}

/** Removes only this profile generation's login file. Other profiles and the host login are untouched. */
export function logoutClaudeProfile(ctx: ClaudeProfileContext, deps: ClaudeProfileDeps = {}): { removed: boolean } {
  if (ctx.legacy) throw coded('claude_profile_legacy_logout_unsupported');
  assertClaudeProfileUsable(ctx, deps, 'logout');
  const dir = ensureClaudeProfileDir(ctx, deps);
  // Permanently retire this generation: an old process may still refresh its store.
  fs.writeFileSync(path.join(dir, '.cretli-logged-out'), '', { mode: 0o600 });
  try { fs.unlinkSync(path.join(dir, '.credentials.json')); return { removed: true }; } catch { return { removed: false }; }
}

/**
 * Session resume across profiles/generations is denied: a native session id
 * is only valid for the profile generation that created it.
 */
export function assertClaudeSessionProfile(chat: Record<string, any> | null | undefined, ctx: ClaudeProfileContext): void {
  if (ctx.legacy || !String(chat?.claudeSessionId || '').trim()) return;
  const pinnedId = String(chat?.credentialProfileId || '').trim();
  const pinnedGen = Math.max(1, Math.floor(Number(chat?.credentialProfileGeneration) || 1));
  if (pinnedId !== ctx.profileId) throw coded('profile_resume_mismatch');
  if (pinnedGen !== ctx.generation) throw coded('profile_identity_generation_stale');
}

/** Cache / start-key fragment; identical for equal profile generations only. */
export function claudeProfileSignature(ctx: ClaudeProfileContext): string {
  return ctx.legacy ? 'profile=legacy' : `profile=${ctx.key}`;
}

type Release = () => void;
const runQueues = new Map<string, Promise<void>>();

/**
 * FIFO serialization of Claude runs that share one profile (parallel refresh of
 * one directory's rotating token is unconfirmed). Different profiles never
 * wait for each other. An aborted waiter leaves the queue without running.
 */
export async function acquireClaudeProfileRunLock(ctx: ClaudeProfileContext, signal?: AbortSignal): Promise<Release> {
  if (ctx.legacy) return () => {};
  const prev = runQueues.get(ctx.key) || Promise.resolve();
  let release: Release = () => {};
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const chain = prev.then(() => mine);
  runQueues.set(ctx.key, chain);
  const cleanup = () => { if (runQueues.get(ctx.key) === chain) runQueues.delete(ctx.key); };
  chain.then(cleanup, cleanup);
  if (signal) {
    if (signal.aborted) { release(); throw coded('claude_profile_run_aborted'); }
    let onAbort: () => void = () => {};
    try {
      await Promise.race([
        prev,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(coded('claude_profile_run_aborted'));
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } catch (error) {
      // Leave the queue without ever running: free our slot once the predecessor is done.
      release();
      throw error;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  } else {
    await prev;
  }
  return release;
}
