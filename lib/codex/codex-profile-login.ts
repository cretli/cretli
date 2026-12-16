/** Official CLI sign-in into an attempt store; publication is generation/owner/TTL guarded. */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { resolveCodexCli } from './codex-cli.ts';
import { parseCodexDeviceAuthOutput } from './codex-device-auth.ts';
import { assertCodexProfileLive, ensureCodexProfileHome, buildCodexProfileEnv, CODEX_API_PROFILE_METHOD, profileError, type CodexProfileContext, type CodexProfileDeps } from './codex-profile.ts';

export interface CodexLoginDriver {
  start(input: { homeDir: string; apiKey?: string; signal: AbortSignal; onCode: (value: { url?: string; userCode?: string }) => void }): Promise<void>;
  cancel(): void;
}
export function officialCodexLoginDriver(ctx: CodexProfileContext): CodexLoginDriver {
  let child: ReturnType<typeof spawn> | undefined;
  return {
    start({ homeDir, apiKey, signal, onCode }) {
      // Login may start without an API credential, unlike inference.
      const env = buildCodexProfileEnv(process.env, ctx, {}, true);
      env.CODEX_HOME = homeDir;
      env.NO_COLOR = '1';
      return new Promise((resolve, reject) => {
        child = spawn(resolveCodexCli(), ['login', apiKey ? '--with-api-key' : '--device-auth', '-c', 'cli_auth_credentials_store="file"'], { env, signal, stdio: ['pipe', 'pipe', 'pipe'] });
        let buffer = '';
        const chunk = (value: unknown) => { buffer = (buffer + String(value)).slice(-16000); onCode(parseCodexDeviceAuthOutput(buffer)); };
        child.stdout?.on('data', chunk); child.stderr?.on('data', chunk);
        child.once('error', () => reject(profileError('codex_profile_login_failed')));
        child.once('close', code => code === 0 ? resolve() : reject(profileError('codex_profile_login_failed')));
        child.stdin?.end(apiKey ? `${apiKey}\n` : '');
      });
    },
    cancel() { child?.kill('SIGTERM'); },
  };
}
export function createCodexProfileLoginManager(options: {
  resolve: (ctx: CodexProfileContext) => CodexProfileContext;
  createDriver?: (ctx: CodexProfileContext) => CodexLoginDriver;
  deps?: CodexProfileDeps;
  now?: () => number;
  ttlMs?: number;
}) {
  const attempts = new Map<string, any>();
  const current = new Map<string, string>();
  const now = options.now || Date.now;
  const ttl = options.ttlMs ?? 15 * 60 * 1000;
  function check(a: any) {
    if (a.phase !== 'waiting' || current.get(a.ctx.key) !== a.id) throw profileError('login_attempt_cancelled');
    if (now() - a.startedAt >= ttl) throw profileError('login_attempt_expired');
    const live = options.resolve(a.ctx);
    if (live.key !== a.ctx.key || live.authMethod !== a.ctx.authMethod) throw profileError('profile_identity_generation_stale');
    assertCodexProfileLive(live, options.deps);
  }
  function state(a: any) { return a ? { phase: a.phase, attemptId: a.id, startedAt: a.startedAt, url: a.phase === 'waiting' ? a.url : '', userCode: a.phase === 'waiting' ? a.userCode : '', error: a.error } : { phase: 'idle', attemptId: '', url: '', userCode: '', error: '' }; }
  function lookup(ctx: CodexProfileContext, owner: string, id: string) {
    const a = attempts.get(id);
    if (!a) throw profileError('login_attempt_unknown');
    if (a.owner !== owner) throw profileError('login_attempt_owner_mismatch');
    if (a.ctx.key !== ctx.key) throw profileError('login_attempt_profile_mismatch');
    return a;
  }
  function cancel(a: any) {
    if (a.phase !== 'waiting') return;
    a.phase = 'cancelled';
    try { a.abort.abort(); } catch { /* Already aborted. */ }
    try { a.driver.cancel(); } catch { /* Completion still cannot publish. */ }
  }
  return {
    start(ctx: CodexProfileContext, owner: string, apiKey?: string) {
      if (!owner) throw profileError('login_owner_required');
      assertCodexProfileLive(ctx, options.deps);
      if ((ctx.authMethod === CODEX_API_PROFILE_METHOD) !== !!apiKey) throw profileError('codex_profile_auth_method_mismatch');
      const home = ensureCodexProfileHome(ctx);
      // Reauthentication cannot replace an identity while an older process lives.
      if (fs.existsSync(path.join(home, 'auth.json')) || fs.existsSync(path.join(home, '.cretli-identity-established'))) throw profileError('profile_new_generation_required');
      const previous = attempts.get(current.get(ctx.key) || '');
      if (previous) cancel(previous);
      const id = randomUUID();
      const staging = path.join(path.dirname(home), `${path.basename(home)}.login-${id}`);
      fs.mkdirSync(staging, { mode: 0o700 });
      fs.writeFileSync(path.join(staging, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { mode: 0o600 });
      const a = { id, ctx, owner, startedAt: now(), phase: 'waiting', url: '', userCode: '', error: '', staging, abort: new AbortController(), driver: (options.createDriver || officialCodexLoginDriver)(ctx) };
      attempts.set(id, a); current.set(ctx.key, id);
      const timer = setTimeout(() => { cancel(a); a.phase = 'expired'; }, ttl);
      timer.unref?.();
      void (async () => {
        try {
          await a.driver.start({ homeDir: staging, apiKey, signal: a.abort.signal, onCode(value) { try { check(a); a.url = value.url || ''; a.userCode = value.userCode || ''; } catch { cancel(a); } } });
          check(a);
          const file = path.join(staging, 'auth.json');
          if (fs.lstatSync(file).isSymbolicLink()) throw profileError('login_no_credentials');
          const auth = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (ctx.authMethod === CODEX_API_PROFILE_METHOD ? typeof auth.OPENAI_API_KEY !== 'string' || !auth.OPENAI_API_KEY.trim() : auth.OPENAI_API_KEY || typeof auth.tokens?.access_token !== 'string' || !auth.tokens.access_token.trim()) throw profileError('login_no_credentials');
          check(a);
          // Exclusive publication: another completed attempt cannot be replaced.
          fs.writeFileSync(path.join(home, '.cretli-identity-established'), '', { flag: 'wx', mode: 0o600 });
          if (fs.existsSync(path.join(home, 'auth.json'))) throw profileError('profile_new_generation_required');
          fs.chmodSync(file, 0o600);
          // Sibling directories share a filesystem: rename publishes a complete file atomically.
          fs.renameSync(file, path.join(home, 'auth.json'));
          a.phase = 'completed';
        } catch (error) {
          if (a.phase === 'waiting') { a.phase = 'error'; a.error = String((error as any)?.code || 'codex_profile_login_failed'); }
        } finally {
          clearTimeout(timer);
          try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* Retain an inaccessible private staging dir rather than reject outside the attempt. */ }
        }
      })();
      return state(a);
    },
    status(ctx: CodexProfileContext, owner: string, id: string) { const a = lookup(ctx, owner, id); if (a.phase === 'waiting') { try { check(a); } catch { cancel(a); } } return state(a); },
    cancel(ctx: CodexProfileContext, owner: string, id: string) { const a = lookup(ctx, owner, id); cancel(a); return state(a); },
    cancelProfile(ctx: CodexProfileContext) { const a = attempts.get(current.get(ctx.key) || ''); if (a) cancel(a); },
  };
}
