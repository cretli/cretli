/**
 * Attempt-scoped Claude login for credential profiles.
 *
 * The sign-in completes through the unmodified official client (provider policy:
 * Cretli must not collect or exchange Claude.ai credentials for a profile). The
 * client runs with CLAUDE_CONFIG_DIR pointing at a per-attempt STAGING directory;
 * only after the attempt is still current (same profile generation, owner, TTL,
 * not superseded/cancelled) and the identity matches is the login file moved
 * into the profile directory. A late callback therefore can never overwrite a
 * newer login, and a different identity never replaces the store that active
 * processes read: it is refused and needs a new generation/profile.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  assertClaudeProfileUsable,
  ensureClaudeProfileDir,
  type ClaudeProfileContext,
  type ClaudeProfileDeps,
} from './claude-profile.ts';

export const CLAUDE_PROFILE_LOGIN_TTL_MS = 15 * 60 * 1000;

/** Injected official-client driver (a fake in tests). It never exposes credentials. */
export interface ClaudeLoginClient {
  /** Starts the official sign-in against `configDir`; resolves to the browser URL. */
  start(input: { configDir: string; signal: AbortSignal }): Promise<{ url: string }>;
  /** Hands the one-time code to the official client; resolves when it finished writing its own login file. */
  submitCode(input: { code: string; signal: AbortSignal }): Promise<void>;
  /** Stable account identifier (never logged); '' when unknown. */
  identity?(input: { configDir: string }): Promise<string>;
  cancel?(): void;
}

export type ClaudeLoginPhase = 'waiting' | 'completing' | 'completed' | 'error' | 'cancelled' | 'superseded' | 'expired';

interface Attempt {
  id: string;
  profileKey: string;
  profileId: string;
  generation: number;
  owner: string;
  startedAt: number;
  phase: ClaudeLoginPhase;
  url: string;
  error: string;
  stagingDir: string;
  client: ClaudeLoginClient;
  abort: AbortController;
}

export interface ClaudeLoginManagerOptions {
  createClient: (ctx: ClaudeProfileContext) => ClaudeLoginClient;
  /** Re-resolves the live profile context (fails if the generation moved on). */
  resolve: (ctx: ClaudeProfileContext) => ClaudeProfileContext;
  now?: () => number;
  ttlMs?: number;
  profileDeps?: ClaudeProfileDeps;
}

function coded(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

function fingerprint(value: string): string {
  return value ? createHash('sha256').update(value).digest('hex').slice(0, 32) : '';
}

export function createClaudeProfileLoginManager(options: ClaudeLoginManagerOptions) {
  const now = options.now || Date.now;
  const ttlMs = options.ttlMs ?? CLAUDE_PROFILE_LOGIN_TTL_MS;
  const attempts = new Map<string, Attempt>();
  /** profileKey -> current attempt id */
  const current = new Map<string, string>();

  function publicState(a: Attempt | undefined) {
    if (!a) return { phase: 'idle' as const, attemptId: '', url: '', error: '' };
    return { phase: a.phase, attemptId: a.id, url: a.phase === 'waiting' ? a.url : '', error: a.error };
  }

  function discard(a: Attempt, phase: ClaudeLoginPhase, error = ''): void {
    if (a.phase === 'completed') return;
    a.phase = phase;
    a.error = error;
    try { a.abort.abort(); } catch { /* already aborted */ }
    try { a.client.cancel?.(); } catch { /* best effort */ }
    try { fs.rmSync(a.stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }

  function lookup(attemptId: string, ctx: ClaudeProfileContext, owner: string): Attempt {
    const a = attempts.get(String(attemptId || ''));
    if (!a) throw coded('login_attempt_unknown');
    // Identity checks come first so a foreign caller learns nothing else about the attempt.
    if (a.owner !== owner) throw coded('login_attempt_owner_mismatch');
    if (a.profileKey !== ctx.key) throw coded('login_attempt_profile_mismatch');
    return a;
  }

  return {
    async start(input: { ctx: ClaudeProfileContext; owner: string }) {
      const owner = String(input.owner || '').trim();
      if (!owner) throw coded('login_owner_required');
      assertClaudeProfileUsable(input.ctx, options.profileDeps, 'officialLogin');
      const ctx = options.resolve(input.ctx);
      const profileDir = ensureClaudeProfileDir(ctx, options.profileDeps);
      if (fs.existsSync(path.join(profileDir, '.cretli-logged-out'))) throw coded('profile_generation_logged_out');
      // A newer start supersedes the older attempt of the SAME profile only.
      const previousId = current.get(ctx.key);
      const previous = previousId ? attempts.get(previousId) : undefined;
      if (previous && (previous.phase === 'waiting' || previous.phase === 'completing')) discard(previous, 'superseded', 'Superseded by a newer login.');
      const id = randomUUID();
      const stagingDir = path.join(path.dirname(profileDir), `${path.basename(profileDir)}.login-${id}`);
      fs.mkdirSync(stagingDir, { recursive: true, mode: 0o700 });
      const attempt: Attempt = {
        id, profileKey: ctx.key, profileId: ctx.profileId, generation: ctx.generation, owner, startedAt: now(),
        phase: 'waiting', url: '', error: '', stagingDir, client: options.createClient(ctx), abort: new AbortController(),
      };
      attempts.set(id, attempt);
      current.set(ctx.key, id);
      try {
        const started = await attempt.client.start({ configDir: stagingDir, signal: attempt.abort.signal });
        if (attempt.phase !== 'waiting') throw coded('login_attempt_superseded');
        attempt.url = String(started.url || '');
      } catch (error) {
        discard(attempt, 'error', 'Could not start the Claude sign-in.');
        throw error;
      }
      return publicState(attempt);
    },

    async complete(input: { ctx: ClaudeProfileContext; owner: string; attemptId: string; code: string }) {
      const a = lookup(input.attemptId, input.ctx, String(input.owner || '').trim());
      if (a.phase === 'superseded' || current.get(a.profileKey) !== a.id) throw coded('login_attempt_superseded');
      if (a.phase !== 'waiting') throw coded(a.phase === 'cancelled' ? 'login_attempt_cancelled' : 'login_attempt_not_waiting');
      if (now() - a.startedAt > ttlMs) { discard(a, 'expired', 'Login expired. Start again.'); throw coded('login_attempt_expired'); }
      const code = String(input.code || '').trim();
      if (!code) throw coded('login_code_required');
      a.phase = 'completing';
      // The phase can change while awaiting (cancel/supersede); read it through a widened view.
      const phaseNow = (): ClaudeLoginPhase => a.phase;
      try {
        await a.client.submitCode({ code, signal: a.abort.signal });
      } catch (error) {
        if (phaseNow() === 'completing') discard(a, 'error', 'The Claude sign-in did not complete.');
        throw (phaseNow() === 'superseded' || phaseNow() === 'cancelled') ? coded(`login_attempt_${phaseNow()}`) : error;
      }
      // Late callback guard: everything is re-validated after the await.
      if (phaseNow() !== 'completing' || current.get(a.profileKey) !== a.id) {
        const cancelled = phaseNow() === 'cancelled';
        discard(a, cancelled ? 'cancelled' : 'superseded');
        throw coded(cancelled ? 'login_attempt_cancelled' : 'login_attempt_superseded');
      }
      if (now() - a.startedAt > ttlMs) { discard(a, 'expired', 'Login expired. Start again.'); throw coded('login_attempt_expired'); }
      let live: ClaudeProfileContext;
      try { live = options.resolve(input.ctx); } catch (error) { discard(a, 'error', 'Profile changed during login.'); throw error; }
      if (live.key !== a.profileKey) { discard(a, 'error', 'Profile generation changed during login.'); throw coded('profile_identity_generation_stale'); }
      const profileDir = ensureClaudeProfileDir(live, options.profileDeps);
      const stagedFile = path.join(a.stagingDir, '.credentials.json');
      if (!fs.existsSync(stagedFile)) { discard(a, 'error', 'Claude sign-in produced no login.'); throw coded('login_no_credentials'); }
      // Identity guard: a different account never replaces the store active processes read.
      const identity = fingerprint(await (a.client.identity?.({ configDir: a.stagingDir }) ?? Promise.resolve('')));
      if (phaseNow() !== 'completing' || current.get(a.profileKey) !== a.id) { discard(a, 'superseded'); throw coded('login_attempt_superseded'); }
      if (now() - a.startedAt > ttlMs) { discard(a, 'expired'); throw coded('login_attempt_expired'); }
      try {
        const latest = options.resolve(input.ctx);
        if (latest.key !== a.profileKey) throw coded('profile_identity_generation_stale');
      } catch (error) { discard(a, 'error'); throw error; }
      if (fs.existsSync(path.join(profileDir, '.cretli-logged-out'))) { discard(a, 'error'); throw coded('profile_generation_logged_out'); }
      const identityFile = path.join(profileDir, '.cretli-identity.json');
      let known = '';
      try { known = String(JSON.parse(fs.readFileSync(identityFile, 'utf8'))?.fingerprint || ''); } catch { known = ''; }
      // An existing login is only replaced by a confirmed same-account login; otherwise use a new generation.
      const hasExisting = fs.existsSync(identityFile) || fs.existsSync(path.join(profileDir, '.credentials.json'));
      if (hasExisting && known && identity && known !== identity) {
        discard(a, 'error', 'A different account signed in. Create a new profile generation for it.');
        throw coded('profile_identity_changed');
      }
      if (hasExisting && (!known || !identity)) {
        discard(a, 'error', 'The signed-in account could not be confirmed. Create a new generation.');
        throw coded('profile_identity_unconfirmed');
      }
      // Persist history first: a crash must never leave credentials without an identity guard.
      fs.writeFileSync(identityFile, `${JSON.stringify({ fingerprint: identity })}\n`, { mode: 0o600 });
      fs.renameSync(stagedFile, path.join(profileDir, '.credentials.json'));
      fs.chmodSync(path.join(profileDir, '.credentials.json'), 0o600);
      a.phase = 'completed';
      fs.rmSync(a.stagingDir, { recursive: true, force: true });
      return publicState(a);
    },

    /** Cancels one attempt (owner-checked) or, without an id, the profile's current attempt. */
    cancel(input: { ctx: ClaudeProfileContext; owner: string; attemptId?: string }) {
      const owner = String(input.owner || '').trim();
      const id = String(input.attemptId || '') || current.get(input.ctx.key) || '';
      if (!id) return publicState(undefined);
      const a = lookup(id, input.ctx, owner);
      if (a.phase === 'waiting' || a.phase === 'completing') discard(a, 'cancelled', 'Login cancelled.');
      return publicState(a);
    },

    state(input: { ctx: ClaudeProfileContext; owner: string }) {
      const id = current.get(input.ctx.key);
      const a = id ? attempts.get(id) : undefined;
      if (!a || a.owner !== String(input.owner || '').trim()) return publicState(undefined);
      if ((a.phase === 'waiting') && now() - a.startedAt > ttlMs) discard(a, 'expired', 'Login expired. Start again.');
      return publicState(a);
    },

    /** Drops every in-flight attempt of this profile generation (used by logout). Other profiles are untouched. */
    cancelProfile(ctx: ClaudeProfileContext) {
      for (const a of attempts.values()) {
        if (a.profileKey === ctx.key && (a.phase === 'waiting' || a.phase === 'completing')) discard(a, 'cancelled', 'Login cancelled.');
      }
    },
  };
}
