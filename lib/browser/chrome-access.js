import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { broadcastBrowserConsentChanged } from '../chat-list-updates.js';
import { resolveDataPath } from '../runtime-paths.js';
import { getHumanIdentity } from '../auth.js';

/**
 * Consent for the Claude in Chrome extension.
 *
 * Boundary: Cretli can only gate the WHOLE `chrome_call`/`chrome_tools` surface (who may use it, for how long,
 * in which workspace). Upstream tools take arbitrary arguments, so Cretli cannot enforce per-origin or per-domain
 * isolation here; the extension's own site approvals apply independently.
 */
export const CHROME_ACCESS_SCOPES = Object.freeze(['run', 'chat', 'workspace', 'global', 'tree']);
export const CHROME_ACCESS_DURATIONS = Object.freeze(['call', 'm15', 'h1', 'eod', 'login', 'until-revoked']);
const FIXED_MS = { m15: 15 * 60_000, h1: 60 * 60_000 };
const MAX_GRANTS = 2000;
const MAX_PERSISTENT = 200;
const AUDIT_DEFAULT = 500;
const AUDIT_MIN = 10;
const AUDIT_MAX = 5000;

/** Bounded integer; non-numeric input falls back instead of widening retention. */
function boundedInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/**
 * Host-built scope keys a grant may be stored under.
 * @typedef {{ chat?: string, workspace?: string, global?: string, operator?: string, tree?: string[] | string }} ChromeAccessScopeKeys
 */

/**
 * Normalizes the host-supplied scope keys: a bare string is the legacy chat-session key.
 * @param {string | ChromeAccessScopeKeys} [scopes]
 * @returns {{ chat?: string, workspace?: string, global?: string, operator?: string, tree?: string[] }}
 */
function normalizeScopes(scopes) {
  if (!scopes) return {};
  if (typeof scopes === 'string') return { chat: scopes };
  const out = {};
  for (const kind of ['chat', 'workspace', 'global', 'operator']) if (typeof scopes[kind] === 'string' && scopes[kind]) out[kind] = scopes[kind];
  if (scopes.tree) out.tree = (Array.isArray(scopes.tree) ? scopes.tree : [scopes.tree]).filter((key) => typeof key === 'string' && key);
  if (typeof out.tree === 'string') out.tree = [out.tree];
  return out;
}

function endOfLocalDay(at) {
  const date = new Date(at);
  date.setHours(23, 59, 59, 999);
  return date.getTime();
}

/**
 * @param {{
 *   timeoutMs?: number, waitMs?: number, now?: () => number, onChange?: Function,
 *   file?: string | (() => string), auditMax?: number,
 *   humanIdentity?: ((ownerSessionId: string) => string) | null,
 * }} [options] `file` may be a lazy resolver. `humanIdentity` must return a stable human id; the default has none,
 * so persistent grants fail closed.
 */
export function createChromeAccessRegistry({
  timeoutMs = 600_000, waitMs = 25_000, now = Date.now, onChange = broadcastBrowserConsentChanged,
  file = '', auditMax = AUDIT_DEFAULT, humanIdentity = null,
} = {}) {
  const entries = new Map();
  /** Claimed one-call approvals that have not finished yet. */
  const reservations = new Map();
  /** scopeKey -> grant */
  const grants = new Map();
  const retention = boundedInt(auditMax, AUDIT_DEFAULT, AUDIT_MIN, AUDIT_MAX);
  let audit = [];
  let killed = false;
  let loadError = false;

  function notify(entry) {
    try { onChange({ chatId: entry.chatId }); } catch { /* A missed push is recovered by the global queue. */ }
  }

  function filePath() {
    try { return typeof file === 'function' ? file() : file; } catch { return ''; }
  }

  function persist() {
    const file = filePath();
    if (!file) return true;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      const payload = { v: 1, killed, audit: audit.slice(-retention),
        grants: [...grants.values()].filter((grant) => grant.persistent).slice(0, MAX_PERSISTENT) };
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch { return false; }
  }

  /** Audit rows hold ids, scope and decision only: never tool arguments, page content or secrets. */
  function record(event, fields = {}) {
    audit.push({ id: randomUUID(), at: now(), event, ...fields });
    if (audit.length > retention) audit = audit.slice(-retention);
    persist();
  }

  const auditFields = (grant) => ({ grantId: grant.id, actor: grant.actor, actorId: grant.actorId, scope: grant.scope, duration: grant.duration });

  let loaded = false;
  function load() {
    loaded = true;
    const file = filePath();
    if (!file || !existsSync(file)) return;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      killed = data?.killed === true;
      if (Array.isArray(data?.audit)) {
        audit = data.audit.slice(-retention).filter((row) => row && typeof row.event === 'string' && Number.isFinite(row.at));
      }
      for (const row of Array.isArray(data?.grants) ? data.grants.slice(0, MAX_PERSISTENT) : []) {
        if (!row || typeof row.id !== 'string' || typeof row.scopeKey !== 'string' || typeof row.identity !== 'string' || !row.identity) continue;
        if (row.revokedAt || (row.expiresAt && row.expiresAt <= now())) continue;
        grants.set(row.scopeKey, { ...row, persistent: true });
      }
    } catch {
      // A corrupt store must not silently widen access: grants stay empty and the kill switch is engaged.
      loadError = true;
      killed = true;
    }
  }
  const ensureLoaded = () => { if (!loaded) load(); };

  /** @returns {Record<string, any>|null} a grant that is still valid, expiring it (with an audit row) otherwise. */
  function live(scopeKey) {
    const grant = grants.get(scopeKey);
    if (!grant) return null;
    if (grant.revokedAt) { grants.delete(scopeKey); return null; }
    if (grant.expiresAt && grant.expiresAt <= now()) {
      grants.delete(scopeKey);
      record('expired', auditFields(grant));
      return null;
    }
    return grant;
  }

  function settle(entry, decision, ownerSessionId = '') {
    entry.decision = decision;
    entry.ownerSessionId = ownerSessionId;
    for (const finish of entry.waiters) finish({ decision, ownerSessionId });
    entry.waiters.clear();
    notify(entry);
  }

  function prune() {
    for (const [key, entry] of entries) {
      if (entry.expiresAt > now() && entry.isCurrent()) continue;
      entries.delete(key);
      if (entry.decision === 'pending') {
        settle(entry, 'timeout');
        record('timeout', { actor: entry.actor, actorId: entry.actorId });
      }
    }
  }

  function runApprovals() {
    prune();
    const rows = [];
    for (const entry of entries.values()) {
      if (entry.decision !== 'allow' || !entry.grantId) continue;
      rows.push({ id: entry.grantId, scope: 'run', duration: entry.duration, actor: entry.actor, actorId: entry.actorId,
        chatId: entry.chatId, workspaceLabel: entry.workspaceLabel, createdAt: entry.approvedAt, expiresAt: entry.expiresAt,
        persistent: false, useCount: 0, lastUsedAt: null, state: 'approved' });
    }
    for (const row of reservations.values()) {
      rows.push({ id: row.id, scope: 'run', duration: 'call', actor: row.actor, actorId: row.actorId, chatId: row.chatId,
        workspaceLabel: row.workspaceLabel, createdAt: row.at, expiresAt: row.deadline, persistent: false, useCount: 0,
        lastUsedAt: null, state: 'in-flight' });
    }
    return rows;
  }

  const view = (grant) => ({ decision: 'allow', ownerSessionId: grant.ownerSessionId, grantId: grant.id,
    perCall: grant.perCall === true, identity: grant.identity || '' });

  function findGrant(scopes) {
    for (const kind of ['chat', 'workspace', 'global', 'operator']) {
      const grant = scopes[kind] && live(scopes[kind]);
      if (grant) return grant;
    }
    for (const key of scopes.tree || []) {
      const grant = live(key);
      if (grant) return grant;
    }
    return null;
  }

  return {
    /** @param {string | ChromeAccessScopeKeys} [scopes] */
    request(key, chatId, isCurrent = () => true, scopes = '', meta = {}) {
      ensureLoaded();
      prune();
      if (killed) return Promise.resolve({ decision: 'killed', ownerSessionId: '' });
      const scopeKeys = normalizeScopes(scopes);
      const granted = findGrant(scopeKeys);
      if (granted) return Promise.resolve(view(granted));
      let entry = entries.get(key);
      if (!entry) {
        if (entries.size >= MAX_GRANTS) return Promise.resolve({ decision: 'limit', ownerSessionId: '' });
        entry = { id: randomUUID(), chatId, scopeKeys, expiresAt: now() + timeoutMs,
          decision: 'pending', ownerSessionId: '', waiters: new Set(), isCurrent,
          actor: meta.actor === 'operator' ? 'operator' : 'chat', actorId: String(meta.actorId || chatId || ''),
          workspaceLabel: String(meta.workspaceLabel || '').slice(0, 200) };
        entries.set(key, entry);
        record('requested', { actor: entry.actor, actorId: entry.actorId });
        notify(entry);
      }
      if (entry.decision !== 'pending') return Promise.resolve({ decision: entry.decision, ownerSessionId: entry.ownerSessionId, perCall: entry.perCall === true });
      return new Promise((resolve) => {
        const finish = (result) => { clearTimeout(timer); entry.waiters.delete(finish); resolve(result); };
        const timer = setTimeout(() => finish({ decision: 'pending', ownerSessionId: '' }), waitMs);
        timer.unref?.();
        entry.waiters.add(finish);
      });
    },
    /**
     * Kill switch and expiry are evaluated here, on every call, so a cached decision never outlives them.
     * @param {string | ChromeAccessScopeKeys} [scopes]
     */
    get(key, scopes = '') {
      ensureLoaded();
      prune();
      if (killed) return { decision: 'killed', ownerSessionId: '' };
      const entry = entries.get(key);
      if (entry && entry.decision !== 'pending') {
        // Fixed-duration approvals keep their deadline; only open-ended run approvals slide.
        if (entry.decision === 'allow' && !entry.fixed) entry.expiresAt = now() + timeoutMs;
        return { decision: entry.decision, ownerSessionId: entry.ownerSessionId, perCall: entry.perCall === true };
      }
      const grant = findGrant(normalizeScopes(scopes));
      return grant ? view(grant) : null;
    },
    /**
     * Atomically reserves a one-call approval before any page action. The entry leaves the registry in the same
     * synchronous step, so a parallel call cannot reuse it; the reservation stays revocable until released.
     * @returns {string} reservation token, or '' when there is nothing (left) to reserve
     */
    claim(key) {
      ensureLoaded();
      prune();
      if (killed) return '';
      const entry = entries.get(key);
      if (!entry || entry.decision !== 'allow' || !entry.perCall) return '';
      entries.delete(key);
      // The reservation keeps the approval's stable id, so it stays listable and revocable while the call is in flight.
      const token = entry.grantId || randomUUID();
      reservations.set(token, { id: token, at: now(), deadline: entry.expiresAt, actor: entry.actor, actorId: entry.actorId,
        chatId: entry.chatId, workspaceLabel: entry.workspaceLabel, isCurrent: entry.isCurrent });
      return token;
    },
    /** Valid only while not killed, not revoked, inside its deadline and for the run that was approved. */
    reservationValid(token) {
      const row = reservations.get(token);
      if (killed || !row) return false;
      if (row.deadline <= now() || !row.isCurrent()) { reservations.delete(token); return false; }
      return true;
    },
    release(token) { reservations.delete(token); },
    /** @param {string | ChromeAccessScopeKeys} [scopes] */
    recordUse(key, scopes = '') {
      const grant = findGrant(normalizeScopes(scopes));
      if (grant) { grant.useCount = (grant.useCount || 0) + 1; grant.lastUsedAt = now(); }
    },
    isKilled: () => { ensureLoaded(); return killed; },
    killState: () => { ensureLoaded(); return { killed, loadError }; },
    persistentAvailable: (ownerSessionId = '') => typeof humanIdentity === 'function' && Boolean(humanIdentity(ownerSessionId)),
    setKilled(value, by = 'human') {
      ensureLoaded();
      killed = value === true;
      if (killed) {
        for (const entry of entries.values()) if (entry.decision === 'pending') settle(entry, 'killed');
        entries.clear();
        grants.clear();
        reservations.clear();
      }
      record(killed ? 'kill-on' : 'kill-off', { by });
      if (!persist()) return { ok: false, code: 'persist-failed' };
      return { ok: true, killed };
    },
    list() {
      ensureLoaded();
      prune();
      return [...entries.values()].filter((entry) => entry.decision === 'pending')
        .map(({ id, chatId, expiresAt, actor, workspaceLabel, scopeKeys }) => ({
          id, chatId, expiresAt, kind: 'chrome', actor, workspaceLabel,
          // The dialog only offers scopes the host attached; it never invents one.
          scopes: ['run', ...(scopeKeys.chat ? ['chat'] : []), ...(scopeKeys.workspace ? ['workspace'] : []),
            ...(scopeKeys.global ? ['global'] : []),
            ...(scopeKeys.tree?.length ? ['tree'] : []), ...(scopeKeys.operator ? ['operator'] : [])],
          persistentAvailable: typeof humanIdentity === 'function',
        }));
    },
    listGrants() {
      ensureLoaded();
      for (const key of [...grants.keys()]) live(key);
      return [...grants.values()].map((grant) => ({
        id: grant.id, scope: grant.scope, duration: grant.duration, actor: grant.actor, actorId: grant.actorId,
        chatId: grant.chatId, workspaceLabel: grant.workspaceLabel, createdAt: grant.createdAt,
        expiresAt: grant.expiresAt || null, persistent: grant.persistent === true,
        useCount: grant.useCount || 0, lastUsedAt: grant.lastUsedAt || null,
      })).concat(runApprovals());
    },
    listAudit(limit = 100) {
      ensureLoaded();
      return audit.slice(-boundedInt(limit, 100, 1, retention)).reverse();
    },
    /** Legacy run/chat revoke used by the executor when the authorizing login ended. */
    /** @param {string | ChromeAccessScopeKeys} [scopes] */
    revoke(key, scopes = '') {
      const keys = normalizeScopes(scopes);
      for (const scopeKey of [keys.chat, keys.workspace, keys.global, keys.operator, ...(keys.tree || [])]) {
        const grant = scopeKey && grants.get(scopeKey);
        if (grant && !grant.persistent) { grants.delete(scopeKey); record('revoked', { ...auditFields(grant), by: 'system' }); }
      }
      const entry = entries.get(key);
      if (!entry) return;
      entries.delete(key);
      if (entry.decision === 'pending') settle(entry, 'deny');
    },
    revokeGrant(id, by = 'human') {
      ensureLoaded();
      for (const [scopeKey, grant] of grants) {
        if (grant.id !== id) continue;
        grants.delete(scopeKey);
        record('revoked', { ...auditFields(grant), by });
        return persist() ? { ok: true } : { ok: false, code: 'persist-failed' };
      }
      for (const [key, entry] of entries) {
        if (entry.grantId !== id || entry.decision !== 'allow') continue;
        entries.delete(key);
        record('revoked', { grantId: id, actor: entry.actor, actorId: entry.actorId, scope: 'run', duration: entry.duration, by });
        return { ok: true };
      }
      const reserved = reservations.get(id);
      if (reserved) {
        reservations.delete(id);
        record('revoked', { grantId: id, actor: reserved.actor, actorId: reserved.actorId, scope: 'run', duration: 'call', by });
        return { ok: true };
      }
      return { ok: false, code: 'not-found' };
    },
    revokeAll(by = 'human') {
      ensureLoaded();
      const count = grants.size;
      for (const grant of grants.values()) record('revoked', { ...auditFields(grant), by });
      grants.clear();
      reservations.clear();
      // Run-scoped approvals are grants too: drop them so no cached allow survives.
      for (const entry of entries.values()) if (entry.decision === 'allow') entry.decision = 'revoked';
      for (const [key, entry] of entries) if (entry.decision === 'revoked') entries.delete(key);
      return persist() ? { ok: true, count } : { ok: false, code: 'persist-failed' };
    },
    /**
     * @param {string} id
     * @param {string} decision allow | session | grant | deny
     * @param {string} chatId
     * @param {string} ownerSessionId login of the approving human (from the request, never from the body)
     * @param {{ scope?: string, duration?: string }} [options] used with decision `grant`
     */
    resolve(id, decision, chatId, ownerSessionId, options = {}) {
      ensureLoaded();
      prune();
      if (killed) return { ok: false, code: 'killed' };
      const entry = [...entries.values()].find((row) => row.id === id && row.chatId === chatId);
      if (!entry || entry.decision !== 'pending') return { ok: false, code: 'not-found' };
      if (!['allow', 'session', 'grant', 'deny'].includes(decision)) return { ok: false, code: 'invalid-decision' };
      const base = { actor: entry.actor, actorId: entry.actorId };
      if (decision === 'deny') {
        settle(entry, 'deny');
        record('deny', base);
        return { ok: true };
      }
      let scope = 'run';
      let duration = 'login';
      if (decision === 'session') { scope = 'chat'; duration = 'login'; }
      if (decision === 'grant') {
        scope = String(options.scope || 'run');
        duration = String(options.duration || 'login');
        if (!CHROME_ACCESS_SCOPES.includes(scope) && scope !== 'operator') return { ok: false, code: 'invalid-scope' };
        if (!CHROME_ACCESS_DURATIONS.includes(duration)) return { ok: false, code: 'invalid-duration' };
      }
      const t = now();
      let expiresAt = null;
      if (duration in FIXED_MS) expiresAt = t + FIXED_MS[duration];
      if (duration === 'eod') expiresAt = endOfLocalDay(t);
      const perCall = duration === 'call';
      if (scope === 'run') {
        entry.grantId = randomUUID();
        entry.scope = 'run';
        entry.duration = duration;
        entry.approvedAt = t;
        if (perCall) entry.perCall = true;
        else if (expiresAt) { entry.expiresAt = expiresAt; entry.fixed = true; }
        record('allow', { ...base, grantId: entry.grantId, scope, duration });
        settle(entry, 'allow', ownerSessionId);
        return { ok: true };
      }
      const scopeKey = scope === 'chat' ? entry.scopeKeys.chat
        : scope === 'workspace' ? entry.scopeKeys.workspace
        : scope === 'global' ? entry.scopeKeys.global
        : scope === 'operator' ? entry.scopeKeys.operator
        : entry.scopeKeys.tree?.[0];
      if (!scopeKey || perCall) return { ok: false, code: 'invalid-scope' };
      let identity = '';
      if (duration === 'until-revoked') {
        // Fail closed: a login session id is not a durable identity, so without a real one nothing persists.
        identity = typeof humanIdentity === 'function' ? String(humanIdentity(ownerSessionId) || '') : '';
        if (!identity) return { ok: false, code: 'persistent-identity-unavailable' };
        if ([...grants.values()].filter((grant) => grant.persistent).length >= MAX_PERSISTENT) return { ok: false, code: 'limit' };
      }
      if (grants.size >= MAX_GRANTS && !grants.has(scopeKey)) return { ok: false, code: 'limit' };
      const grant = { id: randomUUID(), scopeKey, scope, duration, actor: entry.actor, actorId: entry.actorId,
        chatId: entry.chatId, workspaceLabel: scope === 'global' ? '' : entry.workspaceLabel, ownerSessionId, identity,
        persistent: duration === 'until-revoked', createdAt: t, expiresAt, revokedAt: null, useCount: 0 };
      grants.set(scopeKey, grant);
      if (grant.persistent && !persist()) { grants.delete(scopeKey); return { ok: false, code: 'persist-failed' }; }
      record('allow', auditFields(grant));
      settle(entry, 'allow', ownerSessionId);
      return { ok: true, grantId: grant.id };
    },
    /**
     * Creates a global (all-workspaces) grant directly from Settings without waiting for a pending prompt.
     * @param {string} ownerSessionId
     * @param {{ duration?: string, actor?: 'chat' | 'operator' }} [options]
     */
    grantGlobal(ownerSessionId, { duration = 'until-revoked', actor = 'chat' } = {}) {
      ensureLoaded();
      prune();
      if (killed) return { ok: false, code: 'killed' };
      if (!CHROME_ACCESS_DURATIONS.includes(duration) || duration === 'call') return { ok: false, code: 'invalid-duration' };
      const actorKind = actor === 'operator' ? 'operator' : 'chat';
      const scopeKey = JSON.stringify([actorKind === 'operator' ? 'chrome-operator-global' : 'chrome-global']);
      const t = now();
      let expiresAt = null;
      if (duration in FIXED_MS) expiresAt = t + FIXED_MS[duration];
      if (duration === 'eod') expiresAt = endOfLocalDay(t);
      let identity = '';
      if (duration === 'until-revoked') {
        identity = typeof humanIdentity === 'function' ? String(humanIdentity(ownerSessionId) || '') : '';
        if (!identity) return { ok: false, code: 'persistent-identity-unavailable' };
        if ([...grants.values()].filter((grant) => grant.persistent && grant.scopeKey !== scopeKey).length >= MAX_PERSISTENT) {
          return { ok: false, code: 'limit' };
        }
      }
      if (grants.size >= MAX_GRANTS && !grants.has(scopeKey)) return { ok: false, code: 'limit' };
      const grant = { id: randomUUID(), scopeKey, scope: 'global', duration, actor: actorKind, actorId: actorKind,
        chatId: '', workspaceLabel: '', ownerSessionId, identity,
        persistent: duration === 'until-revoked', createdAt: t, expiresAt, revokedAt: null, useCount: 0 };
      const previous = grants.get(scopeKey);
      grants.set(scopeKey, grant);
      if (grant.persistent && !persist()) {
        if (previous) grants.set(scopeKey, previous);
        else grants.delete(scopeKey);
        return { ok: false, code: 'persist-failed' };
      }
      record('allow', auditFields(grant));
      for (const entry of entries.values()) {
        if (entry.decision === 'pending' && entry.scopeKeys.global === scopeKey) settle(entry, 'allow', ownerSessionId);
      }
      try { onChange({ chatId: '' }); } catch { /* ignore */ }
      return { ok: true, grantId: grant.id };
    },
  };
}

/** Persistent store lives in the data dir; resolved lazily so importing never touches `data/`. */
export const chromeAccess = createChromeAccessRegistry({
  file: () => resolveDataPath('chrome-access.json'),
  humanIdentity: getHumanIdentity,
});
