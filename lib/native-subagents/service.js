/** Authorized native-subagent facade. Reads never start or reconcile a runtime. */
import crypto from 'node:crypto';
import * as history from '../persist/chat-history-service.js';
import { getChatHistoryRevision } from '../persist/chat-history-revisions.js';
import { nativeSubagentError, normalizeNativeSubagentEvent } from './contract.js';

const BOOT_ID = crypto.randomUUID();
const SAFE_PARENT_ID = /^[A-Za-z0-9-]{1,128}$/;
const NO_CAPABILITIES = Object.freeze({ discovery: false, live: false, history: false, status: false });
/**
 * Upper bound on how long a cached projection is served without a re-read. Every write that goes
 * through this service invalidates immediately, and so does every history commit the process
 * publishes (append, copy, delete; see `historyStamp`). The only native change that publishes
 * nothing is the store-level retention `trim` command (no runtime caller; maintenance only). It
 * bumps each trimmed agent's revision, so the next `readPage` of such an agent drops the stale
 * projection; a consumer that only lists sees the trim within this bound.
 */
const CACHE_MAX_AGE_MS = 60_000;
const CACHE_MAX_PARENTS = 512;
/** Write versions are only needed for cached or in-flight parents; older idle ones are pruned above this. */
const VERSIONS_MAX = CACHE_MAX_PARENTS * 4;
/** A list() caller waits this long for a transcript import, then gets the stored projection. */
const HYDRATION_WAIT_MS = 2000;
/** Discovery (sidebar polling) checks transcript freshness at most this often per source. */
const DISCOVERY_FRESHNESS_INTERVAL_MS = 30_000;

/**
 * In-memory, synchronous token of the parent's committed history. The history service bumps it on
 * append and copy and clears it on delete, so a projection cached under an older token is re-read.
 * @param {string} chatId
 */
function defaultHistoryStamp(chatId) {
  const entry = getChatHistoryRevision(chatId);
  return entry ? `${entry.revision}:${entry.headSeq}` : '';
}

/** @param {{ getParent: Function, persistence?: any, bootId?: string, now?: Function, adapters?: Map<string, any>, hydrationWaitMs?: number, cacheMaxAgeMs?: number, historyStamp?: (chatId: string) => string }} deps */
export function createNativeSubagentService(deps) {
  const persistence = deps.persistence || history;
  const bootId = deps.bootId || BOOT_ID;
  const adapters = deps.adapters || new Map();
  const now = () => (deps.now || Date.now)();
  const hydrationWaitMs = deps.hydrationWaitMs ?? HYDRATION_WAIT_MS;
  const cacheMaxAgeMs = deps.cacheMaxAgeMs ?? CACHE_MAX_AGE_MS;
  const historyStamp = deps.historyStamp || defaultHistoryStamp;
  const listeners = new Map();
  const hydration = new Map();
  /** Freshness signature of the last successful history read per source (adapter.freshnessKey). */
  const hydratedFreshness = new Map();
  /** Last background freshness check started by discovery, per source. */
  const discoveryChecks = new Map();
  /** Write version per parent; any committed change bumps it and drops the cached projection. */
  const versions = new Map();
  /** parentId -> { version, stamp, workspaceKey, at, result, subagents, summary } (public projection without identity mappings). */
  const cache = new Map();
  /** Coalesced in-flight projection reads, keyed by parent, version and scope. */
  const reads = new Map();
  const scopeOf = (parent) => parent.workspaceId || parent.workspaceFolder || '';

  function invalidate(parentChatId) {
    const next = (versions.get(parentChatId) || 0) + 1;
    versions.delete(parentChatId);
    versions.set(parentChatId, next);
    cache.delete(parentChatId);
    if (versions.size > VERSIONS_MAX) pruneVersions();
  }

  /**
   * Drops the least recently bumped version of a parent with neither a cached projection nor an
   * in-flight read. Restarting such a parent at 0 is safe: no reader holds its old number.
   */
  function pruneVersions() {
    const busy = new Set([...reads.keys()].map((key) => key.slice(0, key.indexOf('\u0000'))));
    for (const id of versions.keys()) {
      if (cache.has(id) || busy.has(id)) continue;
      versions.delete(id);
      if (versions.size <= VERSIONS_MAX) return;
    }
  }

  async function authorize(parentChatId, scope = {}) {
    const parent = SAFE_PARENT_ID.test(String(parentChatId)) ? await deps.getParent(parentChatId) : null;
    if (!parent || parent.id !== parentChatId
      || (scope.workspaceId && scope.workspaceId !== parent.workspaceId)
      || (scope.workspaceFolder && scope.workspaceFolder !== parent.workspaceFolder)) {
      throw nativeSubagentError('parent_not_found', 'Parent chat not found');
    }
    return parent;
  }

  async function ingest(parentChatId, events, scope = {}) {
    const parent = await authorize(parentChatId, scope);
    const normalized = (Array.isArray(events) ? events : [events]).map(normalizeNativeSubagentEvent);
    let applied = 0; let duplicates = 0; const touched = new Set();
    for (const event of normalized) {
      await authorize(parentChatId, scope);
      const result = await persistence.mutateNativeSubagents(parentChatId, {
        event, workspaceKey: scopeOf(parent), bootId, stamp: new Date(now()).toISOString(),
      });
      if (result.changed) {
        applied += 1; touched.add(result.id);
        // Invalidate before notifying: a listener that reads back must see the new state.
        invalidate(parentChatId);
        for (const listener of listeners.get(parentChatId) || []) {
          try { await listener({ type: 'changed', subagentId: result.id }); } catch { /* Notification failure cannot undo a commit. */ }
        }
      } else duplicates += 1;
    }
    return { ok: true, applied, duplicates, subagentIds: [...touched] };
  }

  /** Navigation-only fields: neither transcript nor native session/execution identifiers. */
  const summarize = (agent) => Object.freeze({
    id: agent.id, parentSubagentId: agent.parentSubagentId, status: agent.status,
    harness: String(agent.harness || '').slice(0, 64), model: String(agent.model || '').slice(0, 80),
    task: String(agent.task || '').slice(0, 256), title: String(agent.title || '').slice(0, 200),
  });

  /**
   * Public projection of one authorized parent from memory. A miss costs one storage read shared
   * by every concurrent caller; a write that lands during the read keeps the result out of cache.
   */
  async function readProjection(parentChatId, parent) {
    const workspaceKey = scopeOf(parent);
    const version = versions.get(parentChatId) || 0;
    // Taken before the read: a commit that lands during it changes the token and forces a re-read.
    const stamp = String(historyStamp(parentChatId) || '');
    const hit = cache.get(parentChatId);
    if (hit && hit.version === version && hit.stamp === stamp && hit.workspaceKey === workspaceKey && now() - hit.at < cacheMaxAgeMs) {
      // LRU: a hit moves the parent to the young end of the eviction order.
      cache.delete(parentChatId);
      cache.set(parentChatId, hit);
      return hit;
    }
    const flightKey = `${parentChatId}\u0000${version}\u0000${stamp}\u0000${workspaceKey}`;
    let flight = reads.get(flightKey);
    if (!flight) {
      flight = Promise.resolve(persistence.readNativeSubagents(parentChatId, { workspaceKey, bootId })).then((stored) => {
        const subagents = (stored?.subagents || []).map((agent) => ({ ...agent, capabilities: adapters.get(agent.harness)?.capabilities || NO_CAPABILITIES }));
        const { subagents: ignored, ...rest } = stored || {};
        const entry = { version, stamp, workspaceKey, at: now(), result: rest, subagents, summary: Object.freeze(subagents.map(summarize)) };
        if ((versions.get(parentChatId) || 0) === version) {
          cache.delete(parentChatId);
          cache.set(parentChatId, entry);
          if (cache.size > CACHE_MAX_PARENTS) cache.delete(cache.keys().next().value);
        }
        return entry;
      });
      reads.set(flightKey, flight);
      const drop = () => { if (reads.get(flightKey) === flight) reads.delete(flightKey); };
      flight.then(drop, drop);
    }
    return flight;
  }

  /** Callers get their own copy; the cached rows stay immutable. */
  const copyAgent = (agent) => structuredClone(agent);

  /**
   * Starts (or joins) a transcript import for one source. Resolves to `{ pending }` (wrapped so the
   * caller is not forced to wait for the import itself) or null when the source has no reader or
   * its transcripts are unchanged since the last successful import.
   */
  async function startHydration(parentChatId, parent, source, scope) {
    const adapter = adapters.get(source.harness);
    if (!source.ref || !(adapter?.readOnAccess || adapter?.readOnAccessOnce)) return null;
    const hydrationKey = `${parentChatId}:${source.harness}:${source.ref}:${parent.credentialProfileId || ''}@${parent.credentialProfileGeneration || 1}`;
    const pending = hydration.get(hydrationKey);
    if (pending) return { pending };
    // Unchanged transcripts since the last successful read: the projection already holds them.
    let freshness = '';
    if (typeof adapter.freshnessKey === 'function') {
      try { freshness = String(await adapter.freshnessKey(parent) || ''); } catch { freshness = ''; }
    }
    if (freshness && hydratedFreshness.get(hydrationKey) === freshness) return null;
    const joined = hydration.get(hydrationKey);
    if (joined) return { pending: joined };
    const started = Promise.resolve(persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: true }))
      .then((internal) => adapter.readHistory({ ...parent, existing: internal.subagents }))
      .then((events) => ingest(parentChatId, events, scope));
    hydration.set(hydrationKey, started);
    // With a freshness signature the signature gates the next read, so the short reuse window below is not needed.
    if (freshness) started.then(() => { hydratedFreshness.set(hydrationKey, freshness); hydration.delete(hydrationKey); }, () => {});
    // A once-per-boot source keeps its success: later arrivals come from live capture and explicit import.
    started.then(() => { if (!adapter.readOnAccessOnce) { const timer = setTimeout(() => hydration.delete(hydrationKey), 5000); timer.unref?.(); } }, () => hydration.delete(hydrationKey));
    return { pending: started };
  }

  const sourcesOf = (parent) => [
    { harness: 'claude', ref: parent.claudeSessionId, errors: ['native_subagents_readonly', 'claude_history_unavailable'] },
    { harness: 'codex', ref: parent.agentTransport === 'codex' ? parent.codexThreadId : '', errors: ['native_subagents_readonly', 'codex_history_unavailable', 'identity_required'] },
  ];

  async function list(parentChatId, scope = {}, options = {}) {
    const parent = await authorize(parentChatId, scope);
    if (parent.archived) return { subagents: [], hidden: 'parent_archived' };
    const notes = {};
    const deadline = now() + hydrationWaitMs;
    for (const source of sourcesOf(parent)) {
      const { pending } = await startHydration(parentChatId, parent, source, scope) || {};
      if (!pending) continue;
      let timer = null;
      const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(0, deadline - now())); });
      try {
        // A slow import keeps running in the background; its ingest invalidates the cache when it lands.
        if (await Promise.race([pending.then(() => 'done'), timeout]) === 'timeout') notes.hydrating = true;
      } catch (error) {
        if (!source.errors.includes(error.code)) throw error;
        notes.historyImportError = error.code;
      } finally {
        clearTimeout(timer);
      }
    }
    if (options.identityMappings) {
      // Internal capture callers need native identity mappings; they are never cached or served over HTTP.
      const result = await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: true });
      for (const agent of result.subagents) agent.capabilities = adapters.get(agent.harness)?.capabilities || NO_CAPABILITIES;
      return { ...result, ...notes };
    }
    const projection = await readProjection(parentChatId, parent);
    return { ...projection.result, subagents: projection.subagents.map(copyAgent), ...notes };
  }
  async function get(parentChatId, id, scope = {}) {
    const { subagents } = await list(parentChatId, scope);
    const found = subagents.find((agent) => agent.id === id);
    if (!found) throw nativeSubagentError('subagent_not_found', 'Native subagent not found');
    return found;
  }

  /** Sidebar polling never waits for a transcript import; a changed source is imported in the background. */
  function refreshInBackground(parentChatId, parent, scope) {
    for (const source of sourcesOf(parent)) {
      if (!source.ref) continue;
      const key = `${parentChatId}:${source.harness}:${source.ref}`;
      if (now() - (discoveryChecks.get(key) || -Infinity) < DISCOVERY_FRESHNESS_INTERVAL_MS) continue;
      discoveryChecks.set(key, now());
      if (discoveryChecks.size > CACHE_MAX_PARENTS * 2) discoveryChecks.delete(discoveryChecks.keys().next().value);
      // Deferred past the response: adapter freshness checks may resolve config (and touch fs) synchronously.
      // Errors surface on the per-chat list; discovery keeps the stored projection.
      setImmediate(() => {
        startHydration(parentChatId, parent, source, scope).then((started) => started?.pending.catch(() => {}), () => {});
      });
    }
  }

  async function discover(parentIds, scope = {}) {
    if (!Array.isArray(parentIds) || !parentIds.length || parentIds.length > 16
      || parentIds.some((id) => typeof id !== 'string' || !SAFE_PARENT_ID.test(id))) {
      throw nativeSubagentError('invalid_request', 'Expected 1 to 16 parent ids');
    }
    const ids = [...new Set(parentIds)];
    const entries = await Promise.all(ids.map(async (id) => {
      try {
        const parent = await authorize(id, scope);
        if (parent.archived) return [id, []];
        refreshInBackground(id, parent, scope);
        return [id, (await readProjection(id, parent)).summary];
      } catch (error) {
        // Missing and foreign parents have exactly the same empty projection.
        if (error.code !== 'parent_not_found') throw error;
        return [id, []];
      }
    }));
    return { parents: Object.fromEntries(entries) };
  }
  async function readPage(parentChatId, id, query = {}, scope = {}) {
    const parent = await authorize(parentChatId, scope);
    for (const key of ['after', 'before']) if (query[key] != null && (!Number.isInteger(query[key]) || query[key] < 0)) throw nativeSubagentError('invalid_request', 'Invalid cursor');
    if (query.after != null && query.before != null) throw nativeSubagentError('invalid_request', 'Use either after or before');
    if (parent.archived) throw nativeSubagentError('subagent_not_found', 'Parent is archived');
    let page;
    try {
      page = await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, subagentId: id, query });
    } catch (error) {
      // The cache still listing an agent the store no longer has is stale.
      if (error?.code === 'subagent_not_found' && cache.get(parentChatId)?.subagents.some((agent) => agent.id === id)) invalidate(parentChatId);
      throw error;
    }
    // The page comes fresh from storage: a revision the cached row does not know means a change
    // that bypassed every write hook (store-level retention trim), so the projection is re-read.
    const cached = cache.get(parentChatId)?.subagents.find((agent) => agent.id === id);
    if (cached && Number.isInteger(page?.revision) && cached.revision !== page.revision) invalidate(parentChatId);
    return page;
  }
  async function subscribe(parentChatId, fn, scope = {}) {
    await authorize(parentChatId, scope);
    const guarded = async (event) => {
      try { await authorize(parentChatId, scope); fn(event); } catch { listeners.get(parentChatId)?.delete(guarded); }
    };
    if (!listeners.has(parentChatId)) listeners.set(parentChatId, new Set());
    listeners.get(parentChatId).add(guarded);
    return () => listeners.get(parentChatId)?.delete(guarded);
  }
  async function purgeParent(parentChatId) {
    if (!SAFE_PARENT_ID.test(String(parentChatId))) return { ok: true, removed: false };
    try {
      return await persistence.mutateNativeSubagents(parentChatId, { purge: true });
    } finally {
      invalidate(parentChatId);
      listeners.delete(parentChatId);
    }
  }
  async function importHistory(parentChatId, harness, scope = {}) {
    const parent = await authorize(parentChatId, scope);
    const adapter = adapters.get(harness);
    if (!adapter?.capabilities?.history) return { ok: false, code: 'history_unsupported' };
    const existing = (await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: true })).subagents || [];
    return ingest(parentChatId, await adapter.readHistory({ ...parent, existing }), scope);
  }
  function registerAdapter(adapter) {
    adapters.set(adapter.harness, adapter);
    // Cached rows carry adapter capabilities.
    for (const id of [...cache.keys()]) invalidate(id);
  }
  return { ingest, list, discover, get, readPage, subscribe, purgeParent, registerAdapter, importHistory, adapters };
}
