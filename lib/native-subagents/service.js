/** Authorized native-subagent facade. Reads never start or reconcile a runtime. */
import crypto from 'node:crypto';
import * as history from '../persist/chat-history-service.js';
import { nativeSubagentError, normalizeNativeSubagentEvent } from './contract.js';

const BOOT_ID = crypto.randomUUID();
const SAFE_PARENT_ID = /^[A-Za-z0-9-]{1,128}$/;

/** @param {{ getParent: Function, persistence?: any, bootId?: string, now?: Function, adapters?: Map<string, any> }} deps */
export function createNativeSubagentService(deps) {
  const persistence = deps.persistence || history;
  const bootId = deps.bootId || BOOT_ID;
  const adapters = deps.adapters || new Map();
  const listeners = new Map();
  const hydration = new Map();
  /** Freshness signature of the last successful history read per source (adapter.freshnessKey). */
  const hydratedFreshness = new Map();
  const scopeOf = (parent) => parent.workspaceId || parent.workspaceFolder || '';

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
        event, workspaceKey: scopeOf(parent), bootId, stamp: new Date((deps.now || Date.now)()).toISOString(),
      });
      if (result.changed) {
        applied += 1; touched.add(result.id);
        for (const listener of listeners.get(parentChatId) || []) {
          try { await listener({ type: 'changed', subagentId: result.id }); } catch { /* Notification failure cannot undo a commit. */ }
        }
      } else duplicates += 1;
    }
    return { ok: true, applied, duplicates, subagentIds: [...touched] };
  }

  async function list(parentChatId, scope = {}, options = {}) {
    const parent = await authorize(parentChatId, scope);
    if (parent.archived) return { subagents: [], hidden: 'parent_archived' };
    let result = await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: options.identityMappings });
    const sources = [
      { harness: 'claude', ref: parent.claudeSessionId, errors: ['native_subagents_readonly', 'claude_history_unavailable'] },
      { harness: 'codex', ref: parent.agentTransport === 'codex' ? parent.codexThreadId : '', errors: ['native_subagents_readonly', 'codex_history_unavailable', 'identity_required'] },
    ];
    let hydrated = false;
    for (const source of sources) {
      const adapter = adapters.get(source.harness);
      if (!source.ref || !(adapter?.readOnAccess || adapter?.readOnAccessOnce)) continue;
      const hydrationKey = `${parentChatId}:${source.harness}:${source.ref}`;
      let pending = hydration.get(hydrationKey);
      if (!pending) {
        // Unchanged transcripts since the last successful read: the projection already holds them.
        let freshness = '';
        if (typeof adapter.freshnessKey === 'function') {
          try { freshness = String(await adapter.freshnessKey(parent) || ''); } catch { freshness = ''; }
        }
        if (freshness && hydratedFreshness.get(hydrationKey) === freshness) continue;
        pending = persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: true })
          .then((internal) => adapter.readHistory({ ...parent, existing: internal.subagents }))
          .then((events) => ingest(parentChatId, events, scope));
        hydration.set(hydrationKey, pending);
        // With a freshness signature the signature gates the next read, so the short reuse window below is not needed.
        if (freshness) pending.then(() => { hydratedFreshness.set(hydrationKey, freshness); hydration.delete(hydrationKey); }, () => {});
        // A once-per-boot source keeps its success: later arrivals come from live capture and explicit import.
        pending.then(() => { if (!adapter.readOnAccessOnce) { const timer = setTimeout(() => hydration.delete(hydrationKey), 5000); timer.unref?.(); } }, () => hydration.delete(hydrationKey));
      }
      try { await pending; hydrated = true; } catch (error) {
        if (!source.errors.includes(error.code)) throw error;
        result.historyImportError = error.code;
      }
    }
    if (hydrated) result = await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: options.identityMappings });
    for (const agent of result.subagents) agent.capabilities = adapters.get(agent.harness)?.capabilities || { discovery: false, live: false, history: false, status: false };
    return result;
  }
  async function get(parentChatId, id, scope = {}) {
    const { subagents } = await list(parentChatId, scope);
    const found = subagents.find((agent) => agent.id === id);
    if (!found) throw nativeSubagentError('subagent_not_found', 'Native subagent not found');
    return found;
  }
  async function discover(parentIds, scope = {}) {
    if (!Array.isArray(parentIds) || !parentIds.length || parentIds.length > 16
      || parentIds.some((id) => typeof id !== 'string' || !SAFE_PARENT_ID.test(id))) {
      throw nativeSubagentError('invalid_request', 'Expected 1 to 16 parent ids');
    }
    const parents = {};
    for (const id of new Set(parentIds)) {
      try {
        const { subagents } = await list(id, scope);
        // Navigation needs neither transcript nor native session/execution identifiers.
        parents[id] = subagents.map((agent) => ({
          id: agent.id, parentSubagentId: agent.parentSubagentId, status: agent.status,
          harness: String(agent.harness || '').slice(0, 64), model: String(agent.model || '').slice(0, 80),
          task: String(agent.task || '').slice(0, 256), title: String(agent.title || '').slice(0, 200),
        }));
      } catch (error) {
        // Missing and foreign parents have exactly the same empty projection.
        if (error.code !== 'parent_not_found') throw error;
        parents[id] = [];
      }
    }
    return { parents };
  }
  async function readPage(parentChatId, id, query = {}, scope = {}) {
    const parent = await authorize(parentChatId, scope);
    for (const key of ['after', 'before']) if (query[key] != null && (!Number.isInteger(query[key]) || query[key] < 0)) throw nativeSubagentError('invalid_request', 'Invalid cursor');
    if (query.after != null && query.before != null) throw nativeSubagentError('invalid_request', 'Use either after or before');
    if (parent.archived) throw nativeSubagentError('subagent_not_found', 'Parent is archived');
    return persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, subagentId: id, query });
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
    const result = await persistence.mutateNativeSubagents(parentChatId, { purge: true });
    listeners.delete(parentChatId);
    return result;
  }
  async function importHistory(parentChatId, harness, scope = {}) {
    const parent = await authorize(parentChatId, scope);
    const adapter = adapters.get(harness);
    if (!adapter?.capabilities?.history) return { ok: false, code: 'history_unsupported' };
    const existing = (await persistence.readNativeSubagents(parentChatId, { workspaceKey: scopeOf(parent), bootId, identityMappings: true })).subagents || [];
    return ingest(parentChatId, await adapter.readHistory({ ...parent, existing }), scope);
  }
  return { ingest, list, discover, get, readPage, subscribe, purgeParent, registerAdapter: (adapter) => adapters.set(adapter.harness, adapter), importHistory, adapters };
}
