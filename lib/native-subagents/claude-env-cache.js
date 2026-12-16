/**
 * Claude native-subagent adapter with a memoized process environment.
 *
 * The stock adapter resolves `buildClaudeProcessEnv()` on every freshness check and history read.
 * That call loads settings and, in api-key mode, probes the config home with synchronous fs writes
 * (`ensureWritableDir`). The service runs the freshness check on every per-chat GET, so the probe
 * would block the event loop once per request. Here the environment is resolved once per auth mode
 * on a later macrotask and refreshed in the background (stale-while-revalidate), so a request only
 * ever awaits a memoized value.
 */
import { buildClaudeProcessEnv } from '../claude/claude-api-key.ts';
import { claudeProfileRefOf } from '../claude/claude-profile.ts';
import { claudeSubagentFreshnessKey, createClaudeNativeSubagentAdapter, readClaudeSubagentHistory } from '../claude/claude-native-subagents.ts';

/** Auth or config-home changes reach the transcript reader within this bound. */
const ENV_TTL_MS = 30_000;

/** @param {any} parent @returns {'subscription' | 'api-key' | undefined} */
export function claudeAuthModeOf(parent) {
  return parent?.claudeSessionAuthMode === 'subscription' ? 'subscription' : parent?.claudeSessionAuthMode === 'api-key' ? 'api-key' : undefined;
}

/**
 * Cache key part of a parent's credential profile: identity AND generation, so a re-authorized
 * identity or another profile can never be served another profile's environment.
 * @param {any} parent
 */
export function claudeProfileKeyOf(parent) {
  const ref = claudeProfileRefOf(parent);
  const id = String(ref.credentialProfileId || '').trim();
  if (!id || id === 'legacy:claude') return '';
  return `${id}@g${Math.max(1, Math.floor(Number(ref.credentialProfileGeneration) || 1))}`;
}

/**
 * @param {{ build?: (options: { authMode?: string, credentialProfile?: any }) => Record<string, string | undefined>, ttlMs?: number, now?: () => number, defer?: (fn: () => void) => void }} [options]
 */
export function createClaudeEnvMemo(options = {}) {
  const build = options.build || buildClaudeProcessEnv;
  const ttlMs = options.ttlMs ?? ENV_TTL_MS;
  const now = options.now || Date.now;
  const defer = options.defer || setImmediate;
  /** @type {Map<string, { env: Record<string, string | undefined>, at: number, refreshing: boolean }>} */
  const entries = new Map();
  /** @type {Map<string, Promise<Record<string, string | undefined>>>} */
  const cold = new Map();

  /** Runs on its own macrotask: the synchronous config probe never shares a caller's turn. */
  function resolveLater(authMode, profile) {
    const key = cacheKey(authMode, profile);
    return new Promise((resolve, reject) => {
      defer(() => {
        try {
          const env = build({ authMode, ...(profile ? { credentialProfile: profile } : {}) });
          entries.set(key, { env, at: now(), refreshing: false });
          resolve(env);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  const cacheKey = (authMode, profile) => `${authMode || 'default'}|${profile ? claudeProfileKeyOf({ credentialProfileId: profile.credentialProfileId, credentialProfileGeneration: profile.credentialProfileGeneration }) : ''}`;

  /**
   * @param {'subscription' | 'api-key' | undefined} authMode
   * @param {{ credentialProfileId?: string, credentialProfileGeneration?: number } | null} [profile] pinned non-legacy profile
   */
  async function get(authMode, profile) {
    const key = cacheKey(authMode, profile);
    const hit = entries.get(key);
    if (hit) {
      if (now() - hit.at >= ttlMs && !hit.refreshing) {
        hit.refreshing = true;
        // A failed refresh keeps serving the last good environment and retries after the next expiry.
        resolveLater(authMode, profile).catch(() => { hit.refreshing = false; hit.at = now(); });
      }
      return hit.env;
    }
    let pending = cold.get(key);
    if (!pending) {
      pending = resolveLater(authMode, profile);
      cold.set(key, pending);
      const drop = () => { if (cold.get(key) === pending) cold.delete(key); };
      pending.then(drop, drop);
    }
    return pending;
  }

  /** Resolve the default environment before the first request needs it. */
  function warm() { void get(undefined).catch(() => {}); }

  return { get, warm };
}

/**
 * The stock Claude adapter with the memoized environment injected into its freshness check and
 * history read. `read` replaces the SDK transcript reader (tests).
 * @param {{ memo?: ReturnType<typeof createClaudeEnvMemo>, read?: any }} [options]
 */
export function createCachedClaudeNativeSubagentAdapter(options = {}) {
  const memo = options.memo || createClaudeEnvMemo();
  const base = createClaudeNativeSubagentAdapter();
  return {
    ...base,
    freshnessKey: async (parent) => {
      const env = await memoEnv(memo, parent);
      return env ? claudeSubagentFreshnessKey(parent, { env }) : '';
    },
    readHistory: async (parent) => {
      const env = await memoEnv(memo, parent);
      return env ? readClaudeSubagentHistory(parent, { env, ...(options.read ? { read: options.read } : {}) }) : [];
    },
  };
}

/** Memoized env for a parent; a profile that cannot build one (unverified, signed out, stale) yields null, never the host env. */
async function memoEnv(memo, parent) {
  const profileKey = claudeProfileKeyOf(parent);
  if (!profileKey) return memo.get(claudeAuthModeOf(parent));
  try { return await memo.get(claudeAuthModeOf(parent), claudeProfileRefOf(parent)); } catch { return null; }
}
