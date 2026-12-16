/**
 * Pure helpers of the sidebar "in content" chat search (no DOM, no i18n), unit-tested in
 * tests/sidebar-content-search-model.test.js. The HTTP contract is `GET /api/chats/search` (docs/chat-search.md).
 */

/** Minimum query length accepted by the server (parseChatFindArgs). */
export const CONTENT_SEARCH_MIN_CHARS = 2;
/** Maximum query length accepted by the server (CHAT_FIND_MAX_QUERY_CHARS). */
export const CONTENT_SEARCH_MAX_CHARS = 300;
/** Results per page shown in the sidebar. */
export const CONTENT_SEARCH_LIMIT = 20;

export const CHAT_SEARCH_MODES = Object.freeze(['titles', 'content']);

/** @param {unknown} value */
export function normalizeChatSearchMode(value) {
  return value === 'content' ? 'content' : 'titles';
}

/** @param {unknown} query */
export function normalizeContentQuery(query) {
  return String(query ?? '').replace(/\s+/g, ' ').trim().slice(0, CONTENT_SEARCH_MAX_CHARS);
}

/**
 * Query string for `GET /api/chats/search`, or null when the query is too short to send.
 * Without "all workspaces" the search is scoped to the caller's workspace folder/file; when no workspace
 * is known the server falls back to every workspace, so the filter can only narrow, never fail.
 *
 * @param {{ query: string, includeArchived?: boolean, allWorkspaces?: boolean,
 *   workspaceFolder?: string, workspaceFile?: string, limit?: number, cursor?: string }} input
 * @returns {string | null}
 */
export function buildContentSearchQuery(input) {
  const q = normalizeContentQuery(input?.query);
  if (q.length < CONTENT_SEARCH_MIN_CHARS) return null;
  const params = new URLSearchParams({ q });
  params.set('archived', input.includeArchived === false ? 'exclude' : 'include');
  const folder = String(input.workspaceFolder || '').trim();
  const file = String(input.workspaceFile || '').trim();
  if (input.allWorkspaces === true || (!folder && !file)) {
    params.set('scope', 'all');
  } else {
    params.set('scope', 'workspace');
    if (folder) params.set('workspaceFolder', folder);
    if (file) params.set('workspaceFile', file);
  }
  params.set('limit', String(Math.max(1, Math.min(30, Math.floor(Number(input.limit) || CONTENT_SEARCH_LIMIT)))));
  if (input.cursor) params.set('cursor', String(input.cursor));
  return params.toString();
}

/**
 * Index status as the sidebar shows it. `building` carries the backfill percentage.
 *
 * @param {any} status `index_status` of a search answer or `status` of the status route
 * @returns {{ kind: 'ready' | 'building' | 'stale' | 'degraded' | 'unavailable' | 'unknown', pct: number }}
 */
export function describeIndexStatus(status) {
  if (!status || typeof status !== 'object') return { kind: 'unknown', pct: 0 };
  const state = String(status.state || '');
  const raw = Number(status.backfill_pct);
  const pct = Number.isFinite(raw) ? Math.max(0, Math.min(100, Math.floor(raw))) : 0;
  if (state === 'unavailable' || state === 'failed' || state === 'closed') return { kind: 'unavailable', pct };
  if (state === 'starting' || state === 'backfill') return { kind: 'building', pct };
  if (state === 'degraded') return { kind: 'degraded', pct };
  if (state === 'source_unavailable' || status.stale === true) return { kind: 'stale', pct };
  if (state === 'ready') return { kind: 'ready', pct };
  return { kind: 'unknown', pct };
}

/**
 * Short workspace label: the last path segment without a `.code-workspace` suffix.
 * @param {unknown} workspacePath
 */
export function workspaceLabel(workspacePath) {
  const text = String(workspacePath ?? '').replace(/\\/g, '/').replace(/\/+$/, '').trim();
  if (!text) return '';
  const last = text.split('/').filter(Boolean).pop() || text;
  return last.replace(/\.code-workspace$/i, '');
}

/**
 * Hits of one result row with the chat each one opens (a collapsed family hit can point at a child chat).
 * A title hit has no seq (`null`): it opens the chat without scrolling.
 *
 * @param {any} item
 * @returns {Array<{ chatId: string, seq: number | null, role: string, snippet: string, trimmed: boolean }>}
 */
export function resultHits(item) {
  const chatId = String(item?.chat_id || '');
  const hits = Array.isArray(item?.hits) ? item.hits : [];
  return hits.map((hit) => {
    const seq = Number(hit?.seq);
    return {
      chatId: String(hit?.chat_id || chatId),
      seq: Number.isSafeInteger(seq) && seq > 0 ? seq : null,
      role: String(hit?.role || ''),
      snippet: String(hit?.snippet || ''),
      trimmed: hit?.trimmed === true,
    };
  });
}

/**
 * Value the shared sidebar search input shows in the chats view: each mode owns its own query, so a title
 * filter and a content query never overwrite each other when the user switches modes.
 *
 * @param {{ mode: string, titleQuery?: string, contentQuery?: string }} state
 */
export function chatSearchInputValue(state) {
  return normalizeChatSearchMode(state?.mode) === 'content' ? String(state?.contentQuery ?? '') : String(state?.titleQuery ?? '');
}
