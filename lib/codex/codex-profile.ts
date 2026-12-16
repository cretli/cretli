/** Profile-scoped Codex stores and process lifetimes; legacy paths stay unchanged. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { resolveCodexCli } from './codex-cli.ts';
import { createHash } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { isIntegrationProfilesEnabled, isLegacyProfileId, requireCredentialProfile } from '../integration-profiles/contract.js';
import { loadProfileRegistry } from '../integration-profiles/registry.js';

export const CODEX_CHATGPT_PROFILE_METHOD = 'codex-cli-chatgpt';
export const CODEX_API_PROFILE_METHOD = 'codex-cli-api-key';
export interface CodexProfileRef { credentialProfileId?: unknown; credentialProfileGeneration?: unknown }
export interface CodexProfileContext { legacy: boolean; profileId: string; generation: number; key: string; homeDir: string; authMethod: string }
export interface CodexProfileDeps { env?: NodeJS.ProcessEnv; registry?: { profiles: any[] }; dataDir?: string; platform?: string }
export const LEGACY_CODEX_PROFILE: CodexProfileContext = Object.freeze({ legacy: true, profileId: 'legacy:codex', generation: 1, key: 'legacy', homeDir: '', authMethod: 'legacy' });
export const profileError = (code: string) => Object.assign(new Error(code), { code });
export function codexProfileRefOf(source: any): CodexProfileRef {
  return { credentialProfileId: source?.credentialProfileId ?? source?.credentialProfile?.id, credentialProfileGeneration: source?.credentialProfileGeneration ?? source?.credentialProfile?.identityGeneration };
}
export function resolveCodexProfileContext(ref?: CodexProfileRef | null, deps: CodexProfileDeps = {}): CodexProfileContext {
  const id = String(ref?.credentialProfileId || '').trim();
  if (!isIntegrationProfilesEnabled(deps.env || process.env)) {
    if (id && !isLegacyProfileId(id)) throw profileError('integration_profiles_disabled');
    if (id && id !== 'legacy:codex') throw profileError('profile_harness_mismatch');
    return LEGACY_CODEX_PROFILE;
  }
  if (!id || isLegacyProfileId(id)) {
    if (id && id !== 'legacy:codex') throw profileError('profile_harness_mismatch');
    return LEGACY_CODEX_PROFILE;
  }
  const row = requireCredentialProfile(deps.registry || loadProfileRegistry(), id, 'codex');
  if (![CODEX_CHATGPT_PROFILE_METHOD, CODEX_API_PROFILE_METHOD].includes(row.authMethod)) throw profileError('codex_profile_auth_method_unsupported');
  if (row.endpoint) throw profileError('codex_profile_endpoint_unsupported');
  if (Number(ref?.credentialProfileGeneration || 1) !== row.identityGeneration) throw profileError('profile_identity_generation_stale');
  const root = deps.dataDir ? path.resolve(deps.dataDir, 'codex-profiles') : resolveDataPath('codex-profiles');
  const homeDir = path.join(root, `p-${createHash('sha256').update(id).digest('hex').slice(0, 24)}`, `g${row.identityGeneration}`);
  return Object.freeze({ legacy: false, profileId: id, generation: row.identityGeneration, key: `${id}@g${row.identityGeneration}`, homeDir, authMethod: row.authMethod });
}
const clientVersions = new Map<string, string>();
/** Only a version probe in a temporary empty home; no credential lookup or network. */
export function codexProfileClientVersion(): string {
  const cli = resolveCodexCli();
  let stamp = cli;
  try { const stat = fs.statSync(cli); stamp += `:${stat.mtimeMs}:${stat.size}`; } catch { return ''; }
  const cached = clientVersions.get(stamp);
  if (cached !== undefined) return cached;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-codex-version-'));
  let version = '';
  try {
    const result = spawnSync(cli, ['--version'], { env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, SYSTEMROOT: process.env.SYSTEMROOT }, encoding: 'utf8', timeout: 5000 });
    if (result.status === 0) version = /^codex-cli ([0-9]+\.[0-9]+\.[0-9]+)\s*$/.exec(result.stdout.trim())?.[1] || '';
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
  clientVersions.set(stamp, version);
  return version;
}
export function getCodexProfileCapabilities(ctx: CodexProfileContext, deps: CodexProfileDeps = {}) {
  const platform = deps.platform || process.platform;
  // Attestation is method/platform/client-version specific. Mock tests are not attestation.
  const clientVersion = codexProfileClientVersion();
  const token = `${ctx.authMethod}:${platform}:${clientVersion}`;
  const documented = ['linux', 'win32', 'darwin'].includes(platform) && [CODEX_CHATGPT_PROFILE_METHOD, CODEX_API_PROFILE_METHOD].includes(ctx.authMethod);
  const verified = documented && clientVersion === '0.160.0' && String((deps.env || process.env).CRETLI_CODEX_PROFILE_VERIFIED_CLIENTS || '').split(',').map(s => s.trim()).includes(token);
  return { method: ctx.authMethod, platform, clientVersion, documented, verified, login: verified, run: verified, status: verified, models: verified, history: verified, logout: verified, parallelSameProfile: false, refresh: verified ? 'official-client' : false };
}
export function assertCodexProfileUsable(ctx: CodexProfileContext, deps: CodexProfileDeps = {}) {
  if (!ctx.legacy && !getCodexProfileCapabilities(ctx, deps).verified) throw profileError('codex_profile_capability_unverified');
}
function rejectSymlink(file: string): void {
  try { if (fs.lstatSync(file).isSymbolicLink()) throw profileError('codex_profile_dir_escape'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}
export function ensureCodexProfileHome(ctx: CodexProfileContext): string {
  if (ctx.legacy) throw profileError('codex_profile_legacy_has_no_dir');
  // Check every managed ancestor before creating anything through it.
  const root = path.dirname(path.dirname(ctx.homeDir));
  for (const dir of [root, path.dirname(ctx.homeDir), ctx.homeDir]) {
    rejectSymlink(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  const authFile = path.join(ctx.homeDir, 'auth.json');
  rejectSymlink(authFile);
  const file = path.join(ctx.homeDir, 'config.toml');
  rejectSymlink(file);
  // A managed profile never inherits a provider/key helper or keyring setting.
  fs.writeFileSync(file, 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
  return ctx.homeDir;
}
export function assertCodexProfileLive(ctx: CodexProfileContext, deps: CodexProfileDeps = {}) {
  if (ctx.legacy) return;
  const live = resolveCodexProfileContext({ credentialProfileId: ctx.profileId, credentialProfileGeneration: ctx.generation }, deps);
  if (live.key !== ctx.key || live.authMethod !== ctx.authMethod || live.homeDir !== ctx.homeDir) throw profileError('profile_identity_generation_stale');
  assertCodexProfileUsable(live, deps);
  if (fs.existsSync(path.join(ctx.homeDir, '.cretli-logged-out'))) throw profileError('profile_generation_logged_out');
}
export function readCodexProfileAuth(ctx: CodexProfileContext): any {
  const file = path.join(ctx.homeDir, 'auth.json');
  try { if (fs.lstatSync(file).isSymbolicLink()) return null; return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}
export function hasCodexProfileCredentials(ctx: CodexProfileContext, deps: CodexProfileDeps = {}): boolean {
  assertCodexProfileLive(ctx, deps);
  const auth = readCodexProfileAuth(ctx);
  return ctx.authMethod === CODEX_API_PROFILE_METHOD ? typeof auth?.OPENAI_API_KEY === 'string' && !!auth.OPENAI_API_KEY.trim() : !auth?.OPENAI_API_KEY && typeof auth?.tokens?.access_token === 'string' && !!auth.tokens.access_token.trim();
}
export function buildCodexProfileEnv(base: NodeJS.ProcessEnv, ctx: CodexProfileContext, deps: CodexProfileDeps = {}, login = false): Record<string, string> {
  assertCodexProfileLive(ctx, deps);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    const credentialKey = key.toUpperCase();
    if (typeof value !== 'string' || /^(?:CODEX_|OPENAI_|CHATGPT_|AZURE_OPENAI_)/.test(credentialKey)) continue;
    if (credentialKey === 'ACCESS_TOKEN') continue;
    env[key] = value;
  }
  env.CODEX_HOME = ensureCodexProfileHome(ctx);
  const auth = readCodexProfileAuth(ctx);
  if (!login && ctx.authMethod === CODEX_CHATGPT_PROFILE_METHOD && auth?.OPENAI_API_KEY) throw profileError('codex_profile_auth_method_mismatch');
  if (ctx.authMethod === CODEX_API_PROFILE_METHOD && !login) {
    const key = readCodexProfileAuth(ctx)?.OPENAI_API_KEY;
    if (typeof key !== 'string' || !key.trim()) throw profileError('codex_profile_not_authenticated');
    env.CODEX_API_KEY = key;
  }
  return env;
}
export function assertCodexSessionProfile(chat: any, ctx: CodexProfileContext) {
  if (ctx.legacy || !chat?.codexThreadId) return;
  if (chat.credentialProfileId !== ctx.profileId) throw profileError('profile_resume_mismatch');
  if (Number(chat.credentialProfileGeneration || 1) !== ctx.generation) throw profileError('profile_identity_generation_stale');
}
const queues = new Map<string, Promise<void>>();
/** FIFO spans process exit and all consumers, including refresh/history. */
export async function acquireCodexProfileLock(ctx: CodexProfileContext, signal?: AbortSignal): Promise<() => void> {
  if (ctx.legacy) return () => {};
  const previous = queues.get(ctx.key) || Promise.resolve();
  let release = () => {};
  const slot = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => slot);
  queues.set(ctx.key, tail);
  void tail.then(() => { if (queues.get(ctx.key) === tail) queues.delete(ctx.key); });
  let abort = () => {};
  try {
    if (signal?.aborted) throw profileError('codex_profile_run_aborted');
    await Promise.race([previous, new Promise<never>((_, reject) => {
      abort = () => reject(profileError('codex_profile_run_aborted'));
      signal?.addEventListener('abort', abort, { once: true });
    })]);
    if (signal?.aborted) throw profileError('codex_profile_run_aborted');
    return release;
  } catch (error) { release(); throw error; }
  finally { signal?.removeEventListener('abort', abort); }
}
export async function withCodexProfileRun<T>(ctx: CodexProfileContext, run: () => Promise<T>, deps: CodexProfileDeps = {}, signal?: AbortSignal): Promise<T> {
  const release = await acquireCodexProfileLock(ctx, signal);
  try { assertCodexProfileLive(ctx, deps); return await run(); } finally { release(); }
}
export function logoutCodexProfile(ctx: CodexProfileContext, deps: CodexProfileDeps = {}) {
  assertCodexProfileLive(ctx, deps);
  const home = ensureCodexProfileHome(ctx);
  // Retire the generation even while an old official client is refreshing it.
  fs.writeFileSync(path.join(home, '.cretli-logged-out'), '', { mode: 0o600 });
  fs.rmSync(path.join(home, 'auth.json'), { force: true });
  return { ok: true };
}
