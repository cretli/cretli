/**
 * Pure view-model helpers for native subagents (no DOM, no fetch).
 *
 * A native subagent is a harness-owned agent shown read-only under its parent
 * chat. It is never a Chat row: the only actions are the ones listed in
 * NATIVE_SUBAGENT_ACTIONS (no send, fork, drag, archive, pin, stop, resume).
 */

export const NATIVE_SUBAGENT_QUERY_PARAM = 'subagent';
/** The complete, closed action set of the viewer; tests assert nothing else is rendered. */
export const NATIVE_SUBAGENT_ACTIONS = Object.freeze(['open', 'back-to-parent', 'load-older', 'refresh', 'expand-record', 'copy', 'download']);
export const NATIVE_SUBAGENT_ACTIVE_STATUSES = Object.freeze(['running', 'waiting', 'unknown']);
const STATUSES = ['unknown', 'running', 'waiting', 'completed', 'failed', 'stopped'];

/** @param {string} status @returns {string} i18n key */
export function statusKey(status) {
  return `nativeSubagents.status.${STATUSES.includes(status) ? status : 'unknown'}`;
}

/** @param {string} completeness @returns {string} i18n key, '' when nothing needs saying */
export function completenessKey(completeness) {
  if (completeness === 'partial') return 'nativeSubagents.completenessPartial';
  if (completeness === 'unavailable') return 'nativeSubagents.completenessUnavailable';
  if (completeness === 'unknown' || !completeness) return 'nativeSubagents.completenessUnknown';
  return '';
}

/**
 * Order subagents as a tree (parent before nested children), stable by input order.
 * @param {Array<{ id: string, parentSubagentId?: string }>} agents
 * @returns {Array<{ agent: any, depth: number }>}
 */
export function orderSubagentTree(agents) {
  const list = Array.isArray(agents) ? agents : [];
  const ids = new Set(list.map((a) => a.id));
  const children = new Map();
  for (const a of list) {
    const parent = a.parentSubagentId && ids.has(a.parentSubagentId) ? a.parentSubagentId : '';
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(a);
  }
  const out = [];
  const seen = new Set();
  const walk = (parent, depth) => {
    for (const a of children.get(parent) || []) {
      if (seen.has(a.id) || depth > 8) continue;
      seen.add(a.id);
      out.push({ agent: a, depth });
      walk(a.id, depth + 1);
    }
  };
  walk('', 0);
  return out;
}

/**
 * Row/header model. Keep the full task separate from its compact navigation title.
 * @param {Record<string, any>} dto
 * @param {(key: string, vars?: Record<string, string | number>) => string} t
 */
export function describeSubagent(dto, t) {
  const task = String(dto.task || dto.title || '').trim() || t('nativeSubagents.untitledTask');
  const title = (String(dto.title || '').trim() || task).replace(/\s+/g, ' ');
  const meta = [dto.harness, dto.model].filter(Boolean).join(' · ');
  const statusText = t(statusKey(dto.status));
  const kindLabel = t('nativeSubagents.kindLabel');
  return {
    kindLabel, task, title, meta, statusText,
    ariaLabel: t('nativeSubagents.rowAria', { kind: kindLabel, task: title, status: statusText }),
    active: NATIVE_SUBAGENT_ACTIVE_STATUSES.includes(dto.status),
  };
}

/** Empty groups are invisible. @param {unknown[]} agents */
export function isGroupVisible(agents) {
  return Array.isArray(agents) && agents.length > 0;
}

/**
 * Deep-link helpers: `?chat=<parent>&subagent=<id>`. The route carries the parent and the projection id only;
 * it never creates a Chat and never starts an agent.
 * @param {string} href
 * @param {string} parentId
 * @param {string} [subagentId] empty clears the subagent (back to the parent)
 */
export function buildSubagentHref(href, parentId, subagentId = '') {
  const url = new URL(href, 'http://local.invalid');
  url.pathname = '/chat';
  if (subagentId) {
    url.searchParams.set('chat', parentId);
    url.searchParams.set(NATIVE_SUBAGENT_QUERY_PARAM, subagentId);
  } else url.searchParams.delete(NATIVE_SUBAGENT_QUERY_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** @param {string} search @returns {{ parentId: string, subagentId: string }} */
/** Last parsed search string and its (frozen) route: sidebar status patches ask once per row. */
let lastRouteSearch = null;
/** @type {Readonly<{ parentId: string, subagentId: string }>} */
let lastRoute = Object.freeze({ parentId: '', subagentId: '' });

export function parseSubagentRoute(search) {
  const key = String(search || '');
  if (key === lastRouteSearch) return lastRoute;
  const params = new URLSearchParams(key);
  const subagentId = String(params.get(NATIVE_SUBAGENT_QUERY_PARAM) || '').trim();
  lastRoute = Object.freeze(/^nsa_[0-9a-f]{32}$/.test(subagentId)
    ? { parentId: String(params.get('chat') || '').trim(), subagentId }
    : { parentId: '', subagentId: '' });
  lastRouteSearch = key;
  return lastRoute;
}

/**
 * Merge a newer page into the loaded entries by `seq` (reload/reconnect never duplicates).
 * @param {Array<{ seq: number }>} current @param {Array<{ seq: number }>} incoming
 */
export function mergeEntries(current, incoming) {
  const bySeq = new Map();
  for (const e of current || []) bySeq.set(e.seq, e);
  for (const e of incoming || []) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** A preview route must never be used as an automatic harness-connection request. */
export function isNativePreviewChat(chat, search = typeof window !== 'undefined' ? window.location.search : '') {
  const route = parseSubagentRoute(search);
  return Boolean(chat?._nativePreviewOnly || (route.subagentId && route.parentId === chat?.id));
}

/** History order controls display; durable seq remains the pagination/reconnect cursor. */
export function orderTranscriptEntries(entries) {
  return [...entries].sort((a, b) => (a.nativeOrder ?? Number.MAX_SAFE_INTEGER) - (b.nativeOrder ?? Number.MAX_SAFE_INTEGER) || a.seq - b.seq);
}
