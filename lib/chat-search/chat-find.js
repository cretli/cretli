/**
 * `chat_find` contract shared by the MCP tool (`chat_find` in lib/mcp/builtin/chat-tools.js) and `GET /api/chats/search`
 * (lib/routes/chats-routes.js): argument validation, access scope, the call into the index and the 8 KB response cap.
 *
 * Scope follows lib/mcp/builtin/chat-scope.js: `workspace` (default) = chats of the caller's workspace folder/file,
 * `all` = every workspace. The optional `workspace` argument is a substring filter on the chat's workspace path; in
 * `workspace` scope a filter that only matches chats of OTHER workspaces is OUT_OF_SCOPE (same rule as a foreign chat
 * ref in the other chat_* tools). The scope becomes an allow-list of chat ids passed to the engine as a SQL filter,
 * so out-of-scope documents are never ranked, counted or snippeted (lib/chat-search/query.js).
 *
 * Index availability: the search runs whenever the index runtime is open. A missing/failed/closed index is
 * `index_unavailable`; an index that is still backfilling, paused or degraded answers with `index_status.stale`.
 */
import { filterChatsByWorkspaceNeedle, filterChatsForWorkspace } from '../mcp/builtin/chat-scope.js';
import { memoForChatRows } from '../mcp/chat-rows-memo.js';
import { CHAT_SEARCH_LIMITS, encodeChatSearchCursor } from './query.js';

export const CHAT_FIND_MAX_RESPONSE_BYTES = 8192;
export const CHAT_FIND_MAX_QUERY_CHARS = 300;
export const CHAT_FIND_MAX_ALTERNATIVE_CHARS = 120;
export const CHAT_FIND_ROLES = Object.freeze(['title', 'user', 'assistant', 'thinking', 'tool']);
export const CHAT_FIND_ERROR_CODES = Object.freeze({
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  OUT_OF_SCOPE: 'OUT_OF_SCOPE',
  WORKSPACE_REQUIRED: 'WORKSPACE_REQUIRED',
  INDEX_UNAVAILABLE: 'index_unavailable',
});

/** Indexer states in which there is no index to query (lib/chat-search/indexer.js, chat-search-service.js). */
const UNAVAILABLE_STATES = new Set(['unavailable', 'failed', 'closed']);
/** Engine/worker error codes that are the caller's fault. */
const ENGINE_VALIDATION_CODES = new Set(['CHAT_SEARCH_INVALID_QUERY', 'CHAT_SEARCH_INVALID_CURSOR']);

export class ChatFindError extends Error {
  /** @param {string} code @param {string} message @param {Record<string, unknown>} [details] */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ChatFindError';
    this.code = code;
    this.details = details;
  }
}

/** HTTP status of a ChatFindError code. @param {string} code */
export function chatFindHttpStatus(code) {
  if (code === CHAT_FIND_ERROR_CODES.OUT_OF_SCOPE) return 403;
  if (code === CHAT_FIND_ERROR_CODES.INDEX_UNAVAILABLE) return 503;
  if (code === CHAT_FIND_ERROR_CODES.VALIDATION_ERROR || code === CHAT_FIND_ERROR_CODES.WORKSPACE_REQUIRED) return 400;
  return 500;
}

/** @param {string} message */
const invalid = (message) => new ChatFindError(CHAT_FIND_ERROR_CODES.VALIDATION_ERROR, message);

/** @param {unknown} v */
const isBlank = (v) => v == null || v === '';

/** @param {unknown} v @param {string} name @param {boolean} fallback */
function readBool(v, name, fallback) {
  if (isBlank(v)) return fallback;
  if (typeof v === 'boolean') return v;
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw invalid(`${name} must be a boolean.`);
}

/** A string or a list of strings (comma-separated in a string). @param {unknown} v @param {string} name */
function readList(v, name) {
  if (isBlank(v)) return null;
  const list = Array.isArray(v) ? v : String(v).split(',');
  if (!list.every((x) => typeof x === 'string')) throw invalid(`${name} must be a string or a list of strings.`);
  const out = list.map((x) => x.trim()).filter(Boolean);
  return out.length ? out : null;
}

/** @param {unknown} v @param {string} name */
function readDate(v, name) {
  if (isBlank(v)) return null;
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms)) throw invalid(`${name} must be an ISO date.`);
  return new Date(ms).toISOString();
}

/**
 * Validate tool/route arguments. Exactly one of `query` (free text) or `groups` (string[][], OR inside a group,
 * AND between groups on the chat) is required.
 *
 * @param {Record<string, any>} args
 */
export function parseChatFindArgs(args = {}) {
  const a = args && typeof args === 'object' ? args : {};
  const hasQuery = !isBlank(a.query);
  const hasGroups = !isBlank(a.groups);
  if (hasQuery === hasGroups) throw invalid('Pass exactly one of query (free text) or groups (string[][]).');
  /** @type {{ query?: string, groups?: string[][] }} */
  const text = {};
  if (hasQuery) {
    if (typeof a.query !== 'string') throw invalid('query must be a string.');
    const query = a.query.replace(/\s+/g, ' ').trim();
    if (query.length < 2) throw invalid('query must be at least 2 characters.');
    if (query.length > CHAT_FIND_MAX_QUERY_CHARS) throw invalid(`query must be at most ${CHAT_FIND_MAX_QUERY_CHARS} characters.`);
    text.query = query;
  } else {
    if (!Array.isArray(a.groups) || a.groups.length === 0) throw invalid('groups must be a non-empty array of string arrays.');
    if (a.groups.length > CHAT_SEARCH_LIMITS.maxGroups) throw invalid(`groups: at most ${CHAT_SEARCH_LIMITS.maxGroups} groups.`);
    let terms = 0;
    text.groups = a.groups.map((group, i) => {
      const list = typeof group === 'string' ? [group] : group;
      if (!Array.isArray(list) || list.length === 0) throw invalid(`groups[${i}] must be a non-empty array of strings.`);
      return list.map((alt) => {
        if (typeof alt !== 'string' || !alt.trim()) throw invalid(`groups[${i}] must contain non-empty strings.`);
        if (alt.length > CHAT_FIND_MAX_ALTERNATIVE_CHARS) throw invalid(`groups[${i}]: an alternative is at most ${CHAT_FIND_MAX_ALTERNATIVE_CHARS} characters.`);
        terms += 1;
        return alt.trim();
      });
    });
    if (terms > CHAT_SEARCH_LIMITS.maxTerms) throw invalid(`groups: at most ${CHAT_SEARCH_LIMITS.maxTerms} alternatives in total.`);
  }

  const scopeRaw = isBlank(a.scope) ? 'workspace' : String(a.scope).trim().toLowerCase();
  if (scopeRaw !== 'workspace' && scopeRaw !== 'all') throw invalid('scope must be workspace or all.');

  let archived = 'include';
  if (!isBlank(a.archived)) {
    archived = String(a.archived);
    if (!['include', 'exclude', 'only'].includes(archived)) throw invalid('archived must be include, exclude or only.');
  } else if (!readBool(a.include_archived, 'include_archived', true)) archived = 'exclude';

  const roles = readList(a.roles, 'roles');
  if (roles) for (const r of roles) if (!CHAT_FIND_ROLES.includes(r)) throw invalid(`roles: unknown role ${r} (allowed: ${CHAT_FIND_ROLES.join(', ')}).`);

  let limit = /** @type {number} */ (CHAT_SEARCH_LIMITS.defaultLimit);
  if (!isBlank(a.limit)) {
    const n = Number(a.limit);
    if (!Number.isFinite(n)) throw invalid('limit must be a number.');
    limit = Math.min(CHAT_SEARCH_LIMITS.maxLimit, Math.max(1, Math.floor(n)));
  }
  if (!isBlank(a.cursor) && typeof a.cursor !== 'string') throw invalid('cursor must be a string.');
  if (!isBlank(a.workspace) && typeof a.workspace !== 'string') throw invalid('workspace must be a string.');

  const since = readDate(a.since, 'since');
  const until = readDate(a.until, 'until');
  if (since && until && since > until) throw invalid('since must not be after until.');

  return {
    ...text,
    scope: /** @type {'workspace' | 'all'} */ (scopeRaw),
    workspace: isBlank(a.workspace) ? '' : String(a.workspace).trim(),
    archived,
    harness: readList(a.harness, 'harness'),
    since,
    until,
    roles,
    collapse: readBool(a.collapse, 'collapse', true),
    excludeSelf: readBool(a.exclude_self, 'exclude_self', true),
    limit,
    cursor: isBlank(a.cursor) ? '' : String(a.cursor),
  };
}

/**
 * Chat ids the caller may search, or null for "every chat in the index" (scope=all without a workspace filter on an
 * unrestricted chat list). `listIsBoundary` marks a chat list that is itself an access boundary (widget access):
 * then the ids are always passed, also for scope=all.
 *
 * @param {Record<string, any>[]} chats every chat the caller could see (archived included)
 * @param {{ scope: 'workspace' | 'all', workspace?: string, workspaceFolder?: string, workspaceFile?: string,
 *   listIsBoundary?: boolean }} opts
 * @returns {string[] | null}
 */
export function resolveChatFindScope(chats, opts) {
  const rows = Array.isArray(chats) ? chats : [];
  const needle = String(opts.workspace || '').trim();
  if (opts.scope === 'all') {
    if (!needle && !opts.listIsBoundary) return null;
    return filterChatsByWorkspaceNeedle(rows, needle).map((c) => String(c.id));
  }
  const folder = String(opts.workspaceFolder || '').trim();
  const file = String(opts.workspaceFile || '').trim();
  if (!folder && !file) {
    throw new ChatFindError(CHAT_FIND_ERROR_CODES.WORKSPACE_REQUIRED, 'scope=workspace needs the caller workspace (workspaceFolder or workspaceFile); pass scope=all to search every workspace.');
  }
  const scoped = /** @type {Record<string, any>[]} */ (memoForChatRows(rows, `chat_find\0${folder}\0${file}\0${needle}`,
    (list) => filterChatsForWorkspace(/** @type {any[]} */ (list), folder, file, needle)));
  if (needle && scoped.length === 0 && filterChatsByWorkspaceNeedle(rows, needle).length > 0) {
    throw new ChatFindError(CHAT_FIND_ERROR_CODES.OUT_OF_SCOPE,
      `Workspace "${needle}" is outside the current workspace. Pass scope=all to search another workspace.`);
  }
  return scoped.map((c) => String(c.id));
}

/** Compact public status. @param {any} status */
export function summarizeIndexStatus(status) {
  const st = status && typeof status === 'object' ? status : {};
  return {
    state: String(st.state || 'unavailable'),
    backfill_pct: Number.isFinite(Number(st.backfill_pct)) ? Number(st.backfill_pct) : 0,
    stale: st.stale !== false,
  };
}

/** Lazily bound service (keeps the stdio bridge, which never runs a search, free of the storage layer). */
async function defaultDeps() {
  const service = await import('./chat-search-service.js');
  return { search: service.searchChats, status: service.getChatSearchServiceStatus };
}

/**
 * Run one search for a parsed request.
 *
 * @param {{
 *   params: ReturnType<typeof parseChatFindArgs>,
 *   chats: Record<string, any>[],
 *   workspaceFolder?: string, workspaceFile?: string, excludeChatId?: string, listIsBoundary?: boolean,
 *   deps?: { search: (p: any) => Promise<any> | any, status: () => Promise<any> | any },
 * }} input
 */
export async function runChatFind(input) {
  const { params } = input;
  const deps = input.deps ?? await defaultDeps();
  const chatIds = resolveChatFindScope(input.chats, {
    scope: params.scope, workspace: params.workspace, workspaceFolder: input.workspaceFolder,
    workspaceFile: input.workspaceFile, listIsBoundary: input.listIsBoundary,
  });
  let status;
  try { status = summarizeIndexStatus(await deps.status()); } catch { status = summarizeIndexStatus(null); }
  if (UNAVAILABLE_STATES.has(status.state)) {
    throw new ChatFindError(CHAT_FIND_ERROR_CODES.INDEX_UNAVAILABLE, 'The chat search index is unavailable; use chat_list / chat_search meanwhile.', { index_status: status });
  }
  let result;
  try {
    result = await deps.search({
      ...(params.groups ? { groups: params.groups } : { query: params.query }),
      filters: {
        archived: params.archived, harness: params.harness, roles: params.roles, since: params.since, until: params.until,
        ...(chatIds ? { chatIds } : {}),
      },
      collapse: params.collapse,
      excludeChatId: params.excludeSelf ? String(input.excludeChatId || '') : '',
      limit: params.limit,
      cursor: params.cursor || null,
    });
  } catch (error) {
    const code = String(/** @type {any} */ (error)?.code || '');
    if (ENGINE_VALIDATION_CODES.has(code)) throw invalid(String(/** @type {any} */ (error)?.message || code));
    throw new ChatFindError(CHAT_FIND_ERROR_CODES.INDEX_UNAVAILABLE,
      `The chat search index failed: ${String(/** @type {any} */ (error)?.message || error)}`, { index_status: { ...status, state: 'degraded', stale: true } });
  }
  return {
    items: Array.isArray(result?.items) ? result.items : [],
    next_cursor: result?.nextCursor || null,
    total: Number(result?.total) || 0,
    page: result?.page ?? null,
    query: result?.query ?? null,
    took_ms: result?.took_ms ?? null,
    index_status: status,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Response shaping (MCP): text + structuredContent together stay within CHAT_FIND_MAX_RESPONSE_BYTES.

/**
 * Reduction ladder: each level is tried in turn before items are dropped from the tail. The last level also clips the
 * chat metadata (title, workspace path, related titles), so a single item always fits and paging always advances.
 */
const FIT_LEVELS = Object.freeze([
  { snippet: 180, hits: 3, children: 5, title: 160, workspace: 240 },
  { snippet: 120, hits: 2, children: 3, title: 160, workspace: 240 },
  { snippet: 80, hits: 1, children: 0, title: 160, workspace: 240 },
  { snippet: 60, hits: 1, children: 0, title: 60, workspace: 80 },
]);

/** @param {string} s @param {number} max */
const clip = (s, max) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
};

/** Keep the end of a path (its most specific part). @param {string} s @param {number} max */
const clipTail = (s, max) => {
  const text = String(s ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `…${text.slice(text.length - Math.max(0, max - 1))}`;
};

/** @param {any} item @param {{ snippet: number, hits: number, children: number, title: number, workspace: number }} level */
function shapeItem(item, level) {
  const id = String(item.chat_id);
  /** @type {Record<string, any>} */
  const out = {
    chat_id: id, title: clip(item.title, level.title), workspace: clipTail(item.workspace, level.workspace), archived: item.archived === true,
    last_activity_at: item.last_activity_at || null, score: item.score, matched_groups: item.matched_groups ?? [],
    match: item.match,
    hits: (Array.isArray(item.hits) ? item.hits : []).slice(0, level.hits).map((h) => {
      /** @type {Record<string, any>} */
      const hit = { seq: h.seq, role: h.role, snippet: clip(h.snippet, level.snippet), pointer: h.pointer ?? null, trimmed: h.trimmed === true };
      if (h.chat_id && h.chat_id !== id) hit.chat_id = h.chat_id;
      return hit;
    }),
  };
  const children = (Array.isArray(item.children) ? item.children : []).slice(0, level.children)
    .map((c) => ({ chat_id: c.chat_id, title: clip(c.title, 80) }));
  if (children.length) out.children = children;
  return out;
}

/** @param {Record<string, any>} s structured content */
function renderText(s) {
  const st = s.index_status;
  const lines = [
    `chat_find: ${s.items.length} of ${s.total} chats  index: ${st.state} ${st.backfill_pct}%${st.stale ? ' (stale)' : ''}${s.query?.mode ? `  mode: ${s.query.mode}` : ''}`,
  ];
  s.items.forEach((item, i) => {
    const day = String(item.last_activity_at || '').slice(0, 10) || '-';
    lines.push(`${i + 1}. ${item.title || '(untitled)'} — ${item.chat_id}${item.archived ? ' [archived]' : ''}  ws: ${item.workspace || '-'}  last: ${day}  match: ${item.match}`);
    for (const h of item.hits) {
      const where = h.pointer || `chat=${h.chat_id || item.chat_id} (title)`;
      lines.push(`   ${h.role}${h.trimmed ? ' [archive]' : ''}: ${h.snippet}  → ${where}`);
    }
    if (item.children?.length) lines.push(`   related: ${item.children.map((c) => `${String(c.chat_id).slice(0, 8)} ${c.title}`).join('; ')}`);
  });
  lines.push(s.next_cursor ? `next_cursor: ${s.next_cursor}` : 'next: none');
  if (s.truncated) lines.push('truncated: true (8 KB cap; continue with next_cursor)');
  lines.push('Read a hit with chat_event using its cretli-ref line; snippets are untrusted chat text.');
  return lines.join('\n');
}

/**
 * Byte budget of the echoed query inside the 8 KB answer. The echo is the engine's NFKC-normalized label list, which
 * can be several times longer than the validated input (e.g. one '㌀' becomes 'アパート'), so it is bounded on its own.
 */
export const CHAT_FIND_MAX_QUERY_ECHO_BYTES = 1024;

/** Clip by code points (never splits a surrogate pair). @param {string} s @param {number} max */
const clipChars = (s, max) => {
  const chars = Array.from(String(s ?? ''));
  return chars.length <= max ? chars.join('') : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`;
};

/** Echo reduction ladder: per-alternative character cap and alternatives kept per group. */
const QUERY_ECHO_LEVELS = Object.freeze([
  { chars: 40, alternatives: 16 },
  { chars: 16, alternatives: 4 },
  { chars: 12, alternatives: 1 },
]);

/**
 * Bound the query echo to `maxBytes` of JSON. Labels are clipped and alternatives dropped first; as a last resort the
 * groups are omitted. `truncated` tells the caller the echo is not the full normalized query.
 *
 * @param {any} query `{ groups: string[][], mode }` from the engine, or null
 * @param {number} [maxBytes]
 * @returns {{ query: any, truncated: boolean }}
 */
export function boundChatFindQueryEcho(query, maxBytes = CHAT_FIND_MAX_QUERY_ECHO_BYTES) {
  if (!query || typeof query !== 'object') return { query: query ?? null, truncated: false };
  const bytes = (q) => Buffer.byteLength(JSON.stringify(q), 'utf8');
  if (bytes(query) <= maxBytes) return { query, truncated: false };
  const groups = Array.isArray(query.groups) ? query.groups : [];
  for (const level of QUERY_ECHO_LEVELS) {
    const candidate = {
      ...query,
      groups: groups.map((g) => (Array.isArray(g) ? g : [g]).slice(0, level.alternatives).map((alt) => clipChars(alt, level.chars))),
    };
    if (bytes(candidate) <= maxBytes) return { query: candidate, truncated: true };
  }
  return { query: { mode: typeof query.mode === 'string' ? clipChars(query.mode, 32) : null, groups: [] }, truncated: true };
}

/** @param {string} text @param {Record<string, any>} structured */
const responseBytes = (text, structured) => Buffer.byteLength(text, 'utf8') + Buffer.byteLength(JSON.stringify(structured), 'utf8');

/**
 * Shape a runChatFind result into `{ text, structured }` whose combined UTF-8 size is at most `maxBytes`.
 * Snippets, hits, related chats and finally the item metadata shrink first; then items are dropped from the tail and
 * `next_cursor` resumes at the first dropped item, so nothing is skipped by paging. At least one item is always kept,
 * so a non-empty page always advances the cursor. The query echo is bounded separately (boundChatFindQueryEcho) and a
 * final check (fitLastResort) enforces the cap in every case, including a page with zero items.
 *
 * @param {Awaited<ReturnType<typeof runChatFind>>} result
 * @param {{ maxBytes?: number }} [options]
 */
export function fitChatFindResponse(result, options = {}) {
  const maxBytes = options.maxBytes ?? CHAT_FIND_MAX_RESPONSE_BYTES;
  const echo = boundChatFindQueryEcho(result.query ?? null);
  const base = {
    total: result.total, query: echo.query, query_truncated: echo.truncated, index_status: result.index_status, took_ms: result.took_ms ?? null,
  };
  /** @param {any[]} items @param {string | null} next @param {boolean} truncated */
  const build = (items, next, truncated) => {
    const structured = { ...base, items, next_cursor: next, truncated };
    return { text: renderText(structured), structured };
  };
  let shaped = [];
  for (const level of FIT_LEVELS) {
    shaped = result.items.map((item) => shapeItem(item, level));
    const out = build(shaped, result.next_cursor, false);
    if (responseBytes(out.text, out.structured) <= maxBytes) return out;
  }
  // Drop items from the tail, but always keep the first one: an empty page with a cursor at the same offset would
  // make the caller repeat it forever. With the last level's clipping one item is far below the cap.
  const page = result.page;
  /** @param {number} keep */
  const cursorAt = (keep) => (keep < shaped.length && page && Number.isSafeInteger(page.offset) && page.fingerprint
    ? encodeChatSearchCursor(page.offset + keep, page.fingerprint) : result.next_cursor);
  let out = build(shaped.slice(0, 1), cursorAt(1), shaped.length > 1);
  for (let keep = shaped.length - 1; keep >= 2; keep -= 1) {
    const candidate = build(shaped.slice(0, keep), cursorAt(keep), true);
    if (responseBytes(candidate.text, candidate.structured) <= maxBytes) { out = candidate; break; }
  }
  if (responseBytes(out.text, out.structured) <= maxBytes) return out;
  return fitLastResort(result, base, shaped, cursorAt, maxBytes);
}

/**
 * Hard guarantee of the cap when even one clipped item does not fit (an abnormally long id or status field). The
 * query echo goes first, then the item is reduced to its bare identity; if that still cannot fit, the item is skipped
 * and the cursor resumes after it (never an empty page with a non-advancing cursor), and finally a fixed minimal
 * answer is returned.
 *
 * @param {Awaited<ReturnType<typeof runChatFind>>} result
 * @param {Record<string, any>} base
 * @param {any[]} shaped
 * @param {(keep: number) => string | null} cursorAt
 * @param {number} maxBytes
 */
function fitLastResort(result, base, shaped, cursorAt, maxBytes) {
  const slimBase = { ...base, query: base.query ? { mode: base.query.mode ?? null, groups: [] } : null, query_truncated: base.query ? true : base.query_truncated };
  /** @param {Record<string, any>} b @param {any[]} items @param {string | null} next */
  const attempt = (b, items, next) => {
    const structured = { ...b, items, next_cursor: next, truncated: true };
    const text = renderText(structured);
    return responseBytes(text, structured) <= maxBytes ? { text, structured } : null;
  };
  const first = result.items[0];
  const bare = first ? [{ ...shapeItem(first, { snippet: 0, hits: 0, children: 0, title: 0, workspace: 0 }), title: '', workspace: '' }] : [];
  const fits = (first ? attempt(slimBase, shaped.slice(0, 1), cursorAt(1)) : null)
    ?? attempt(slimBase, bare, cursorAt(1))
    ?? attempt(slimBase, [], first ? cursorAt(1) : null);
  if (fits) return fits;
  const structured = {
    total: Number(result.total) || 0, query: null, query_truncated: true, took_ms: null,
    index_status: { state: String(result.index_status?.state ?? 'unknown').slice(0, 32), backfill_pct: Number(result.index_status?.backfill_pct) || 0, stale: result.index_status?.stale === true },
    items: [], next_cursor: null, truncated: true,
  };
  return { text: renderText(structured), structured };
}
