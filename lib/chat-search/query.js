/**
 * Query engine of the chat search index (leaf 3): normalization, synonym groups, chat-level ranking, family collapse,
 * trigram fallback, scope filters and our own snippets. Runs inside the index worker (lib/chat-search/sqlite-worker.js)
 * on its connection; `parseChatSearchQuery` and the snippet helpers are pure and exported for tests.
 *
 * Query model
 *  - The query is a list of groups. Inside a group the alternatives are OR-ed (synonyms, dictation variants);
 *    between groups the semantics is AND evaluated on the CHAT, not on one document: a chat matches when every group
 *    matches some document of that chat.
 *  - Free text (`query`) becomes one group per significant word. Explicit `groups` (string[][]) are taken as given.
 *  - Every word is reduced to the characters [\p{L}\p{N}_]; FTS5 syntax (quotes, operators, column filters, NEAR,
 *    parentheses, `*`, `^`, `:`) can never reach MATCH except in the shape we build (same pattern as `ftsQuery` in
 *    lib/storage/todos-rows.js). Words of 4+ characters lose a common Polish/English ending and become prefix terms.
 *
 * Ranking (constants in CHAT_SEARCH_RANKING, tuned on the golden set)
 *  - doc score    = -bm25(chat_fts) with per-column weights title 8, user 4, assistant 2, thinking 0.5, tool 1
 *  - group score  = max over the group's alternatives (queried one by one: bm25 of an OR would add synonyms up)
 *  - chat base    = Σ over groups of the best doc score of that group inside the chat
 *  - chat score   = base × (1 + phrase·0.3 + cooccurrence·0.2 + recency·0.25 + title·0.5)
 *      phrase       1 when one of the chat's best-hit documents contains the free-text words as an exact phrase
 *      cooccurrence (most groups hit by one event − 1) / (groups − 1)
 *      recency      2^(−age_days / 90) of chat_meta.last_activity_at
 *      title        share of groups found in chat_meta.title. Needed because every role is a column of one FTS5
 *                   table: bm25 normalizes length by the column average over ALL rows, so a sparse column (title,
 *                   one row per chat) gets a tiny average and its matches are crushed whatever its weight.
 *  - Chats matching every group rank first; for free text with 3+ words, chats missing one group follow.
 *  - Families (forks, subchats) collapse to their root (`collapse: false` disables it); family score = best member.
 *  - When FTS yields fewer than TRIGRAM_MIN_CHATS full matches the trigram projection is queried as a fallback
 *    (substring semantics); its chats are appended after the FTS full matches.
 *
 * Scope filters (workspace, archived, harness, date range, roles, excluded chats) are part of the SQL WHERE clause of
 * every candidate query, so out-of-scope documents are never ranked, counted or snippeted.
 */

export const CHAT_SEARCH_RANKING = Object.freeze({
  /** bm25 column weights in chat_fts column order (title, user, assistant, thinking, tool). */
  columnWeights: Object.freeze({ title: 8, user: 4, assistant: 2, thinking: 0.5, tool: 1 }),
  phraseBonus: 0.3,
  cooccurrenceBonus: 0.2,
  recencyBonus: 0.25,
  recencyHalfLifeDays: 90,
  /** Multiplied by the share of groups found in the chat title (see the header for why bm25 alone underrates it). */
  titleBonus: 0.5,
  /** Per-document rows read per group; above it a group switches to one best row per chat (still complete). */
  groupHitCap: 4000,
  /** Full FTS matches below this count trigger the trigram fallback. */
  trigramMinChats: 3,
  /** Families ranked per query (pagination window). */
  rankCap: 300,
  /** Candidate chats checked for the exact-phrase bonus. */
  phraseCandidates: 200,
});

export const CHAT_SEARCH_LIMITS = Object.freeze({ maxGroups: 8, maxTerms: 16, maxLimit: 30, defaultLimit: 10, maxHits: 3, maxChildren: 5 });

const FTS_COLUMNS = Object.freeze(['title', 'user', 'assistant', 'thinking', 'tool']);
const TRIGRAM_ROLES = Object.freeze(['title', 'user', 'assistant']);
const DAY_MS = 86_400_000;

/** Function words dropped from free text when at least one significant word remains. */
const STOPWORDS = new Set([
  'a', 'aby', 'ale', 'bo', 'by', 'byl', 'była', 'było', 'co', 'czy', 'dla', 'do', 'i', 'ich', 'jak', 'jest', 'juz', 'już',
  'ktory', 'który', 'która', 'które', 'lub', 'na', 'nad', 'nie', 'o', 'od', 'oraz', 'po', 'pod', 'przez', 'przy', 'sie', 'się',
  'ta', 'tak', 'te', 'ten', 'to', 'tu', 'w', 'we', 'z', 'za', 'ze', 'że', 'ze',
  'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it', 'of', 'on', 'or', 'the', 'to', 'via',
  'was', 'what', 'with',
]);

/** Endings stripped from words of 4+ characters, longest first; the remaining stem keeps at least 3 characters. */
const SUFFIXES = Object.freeze([
  'owania', 'owanie', 'owaniu', 'owany', 'owana', 'owane', 'acja', 'acji', 'acje', 'ania', 'anie', 'aniu', 'enie', 'enia',
  'ami', 'ach', 'ego', 'emu', 'iem', 'ych', 'ymi', 'owi', 'ing', 'ion', 'ed', 'es', 'ów', 'om', 'ie', 'ia', 'ią', 'ię', 'ej',
  'em', 'y', 'i', 'a', 'e', 'u', 'ę', 'ą', 'o', 's',
]);
const MIN_STEM = 3;
const PREFIX_MIN_WORD = 4;

/** @param {string} message @param {string} [code] */
const queryError = (message, code = 'CHAT_SEARCH_INVALID_QUERY') => Object.assign(new Error(message), { code });

/**
 * Words of a string: NFKC, lower case, only letters/digits/underscore. A word needs at least one letter or digit:
 * unicode61 treats `_` as a separator, so an underscore-only word would become an empty FTS5 phrase.
 */
export function splitWords(raw) {
  return String(raw ?? '').normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter((w) => /[\p{L}\p{N}]/u.test(w));
}

/** Strip one known ending; digits-only and short words are kept as they are. @param {string} word */
export function stemWord(word) {
  if (word.length < PREFIX_MIN_WORD || /^\p{N}+$/u.test(word)) return word;
  for (const suffix of SUFFIXES) {
    if (word.endsWith(suffix) && word.length - suffix.length >= MIN_STEM) return word.slice(0, -suffix.length);
  }
  return word;
}

/**
 * One alternative of a group: a single word (prefix when long enough) or a phrase of several words.
 * Every token is already restricted to [\p{L}\p{N}_], so quoting cannot be broken; quotes are still doubled.
 *
 * @param {string[]} words
 */
function buildAlternative(words) {
  const q = (s) => `"${s.replace(/"/g, '""')}"`;
  if (words.length === 1) {
    const word = words[0];
    const stem = stemWord(word);
    const prefix = word.length >= PREFIX_MIN_WORD;
    return { words, stems: [stem], fts: prefix ? `${q(stem)}*` : q(word), tri: stem.length >= 3 ? q(stem) : null, prefix: [prefix] };
  }
  const last = words[words.length - 1];
  const prefix = last.length >= PREFIX_MIN_WORD;
  const phrase = [...words.slice(0, -1), prefix ? stemWord(last) : last].join(' ');
  const raw = words.join(' ');
  return {
    words, stems: words.map((w, i) => (i === words.length - 1 && prefix ? stemWord(w) : w)),
    fts: `${q(phrase)}${prefix ? '*' : ''}`, tri: raw.length >= 3 ? q(prefix ? phrase : raw) : null,
    prefix: words.map((_, i) => i === words.length - 1 && prefix),
  };
}

/**
 * Normalize a request into groups. `query` (free text) yields one group per significant word; `groups` is taken
 * verbatim (each alternative may be several words = phrase). Limits: 8 groups, 16 alternatives in total.
 *
 * @param {{ query?: string, groups?: unknown }} input
 * @returns {{ groups: Array<{ alternatives: ReturnType<typeof buildAlternative>[], label: string[] }>, phraseWords: string[], freeText: boolean }}
 */
export function parseChatSearchQuery(input) {
  /** @type {string[][][]} */
  let raw;
  const freeText = !Array.isArray(input?.groups);
  if (!freeText) {
    raw = /** @type {unknown[]} */ (input.groups).map((group) => {
      const list = Array.isArray(group) ? group : [group];
      return list.filter((alt) => typeof alt === 'string').map((alt) => splitWords(alt)).filter((words) => words.length > 0);
    }).filter((group) => group.length > 0);
  } else {
    const words = splitWords(input?.query);
    const significant = words.filter((w) => !STOPWORDS.has(w));
    raw = [...new Set(significant.length ? significant : words)].map((w) => [[w]]);
  }
  if (raw.length > CHAT_SEARCH_LIMITS.maxGroups) raw = raw.slice(0, CHAT_SEARCH_LIMITS.maxGroups);
  let budget = CHAT_SEARCH_LIMITS.maxTerms;
  const groups = [];
  for (const group of raw) {
    const alts = [];
    const seen = new Set();
    for (const words of group) {
      // Very long "phrases" are dictation noise; keep the first 6 words of an alternative.
      const bounded = words.slice(0, 6);
      const key = bounded.join(' ');
      if (seen.has(key) || budget <= 0) continue;
      seen.add(key);
      budget -= 1;
      alts.push(buildAlternative(bounded));
    }
    if (alts.length) groups.push({ alternatives: alts, label: alts.map((a) => a.words.join(' ')) });
  }
  const phraseWords = freeText ? splitWords(input?.query).filter((w) => !STOPWORDS.has(w)) : [];
  return { groups, phraseWords: phraseWords.length >= 2 ? phraseWords.slice(0, 8) : [], freeText };
}

/**
 * FTS5 MATCH expressions of one group, one per alternative, optionally restricted to role columns. Alternatives are
 * queried separately and merged with max(): bm25 of an OR expression sums the alternatives, so a document listing
 * every synonym (a grep pattern like `vpn\|tailscale\|wireguard`) would outrank a document that is about one of them.
 */
function groupFtsMatches(group, roles) {
  const cols = roles && roles.length ? roles.filter((r) => FTS_COLUMNS.includes(r)) : null;
  const scoped = cols && cols.length < FTS_COLUMNS.length;
  return group.alternatives.map((a) => (scoped ? `{${cols.join(' ')}} : (${a.fts})` : `(${a.fts})`));
}

/** Trigram MATCH expressions of one group, or null when no alternative is long enough for trigrams. */
function groupTriMatches(group) {
  const alts = group.alternatives.map((a) => a.tri).filter(Boolean);
  return alts.length ? alts : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Snippets (contentless FTS has no snippet(); we cut our own window from chat_doc.text)

/** Fold one string for matching: NFKD without combining marks, lower case; keeps a map to the original offsets. */
function foldWithMap(text) {
  let folded = '';
  /** @type {number[]} */
  const map = [];
  let i = 0;
  for (const ch of text) {
    const f = ch.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase() || ch.toLowerCase();
    for (let k = 0; k < f.length; k += 1) map.push(i);
    folded += f;
    i += ch.length;
  }
  map.push(text.length);
  return { folded, map };
}

/** @param {string} s */
const fold = (s) => s.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * A window of at most `width` characters around the first word that starts with one of the terms.
 * @param {string} text @param {string[]} terms folded stems @param {number} [width]
 */
export function buildSnippet(text, terms, width = 180) {
  const source = String(text ?? '');
  const { folded, map } = foldWithMap(source);
  let at = -1;
  let len = 0;
  for (const term of terms) {
    if (!term) continue;
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'u');
    const m = re.exec(folded);
    if (m && (at < 0 || m.index < at)) { at = m.index; len = term.length; }
  }
  if (source.length <= width) return source;
  const start = at < 0 ? 0 : Math.max(0, map[at] - Math.floor((width - len) / 3));
  let from = start;
  // Do not start inside a word when there is a nearby space.
  if (from > 0) { const space = source.indexOf(' ', from); if (space >= 0 && space - from < 20) from = space + 1; }
  const to = Math.min(source.length, from + width);
  return `${from > 0 ? '…' : ''}${source.slice(from, to).trim()}${to < source.length ? '…' : ''}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Cursor

/** Stable short fingerprint of the normalized query and filters (FNV-1a). @param {string} s */
function fingerprint(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/** @param {number} offset @param {string} fp */
const encodeCursor = (offset, fp) => Buffer.from(JSON.stringify({ o: offset, f: fp })).toString('base64url');

/**
 * Cursor of the same query at another offset. Callers that drop the tail of a page (the 8 KB cap of `chat_find`)
 * resume at the first dropped item with `page.offset + kept` and the `page.fingerprint` of the search result.
 *
 * @param {number} offset @param {string} fp
 */
export function encodeChatSearchCursor(offset, fp) {
  return encodeCursor(Math.max(0, Math.floor(Number(offset) || 0)), String(fp));
}

/** @param {unknown} cursor @param {string} fp */
function decodeCursor(cursor, fp) {
  if (cursor == null || cursor === '') return 0;
  let parsed;
  try { parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8')); } catch { parsed = null; }
  if (!parsed || !Number.isSafeInteger(parsed.o) || parsed.o < 0) throw queryError('invalid chat search cursor', 'CHAT_SEARCH_INVALID_CURSOR');
  if (parsed.f !== fp) throw queryError('chat search cursor belongs to a different query', 'CHAT_SEARCH_INVALID_CURSOR');
  return parsed.o;
}

// ---------------------------------------------------------------------------------------------------------------
// Filters

const ARCHIVED_MODES = new Set(['include', 'exclude', 'only']);

/** @param {unknown} v @returns {string[] | null} */
function stringList(v) {
  if (v == null) return null;
  const list = (Array.isArray(v) ? v : [v]).filter((x) => typeof x === 'string' && x !== '');
  return list;
}

/** @param {unknown} v @param {string} name */
function isoBound(v, name) {
  if (v == null || v === '') return null;
  const ms = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(ms)) throw queryError(`invalid ${name} date`);
  return new Date(ms).toISOString();
}

/**
 * Normalized filters. `workspaces: []` (an empty allow-list) matches nothing: a caller with no visible workspace
 * must not fall back to "everything". `scope.workspaces` is the caller's access boundary: user filters
 * (`filters.workspaces` / `filters.workspace`) can only narrow it (intersection), never replace it.
 *
 * @param {Record<string, any>} p
 */
export function normalizeChatSearchFilters(p) {
  const f = { ...(p?.filters || {}) };
  const scopeWs = p?.scope && typeof p.scope === 'object' ? stringList(p.scope.workspaces) : null;
  const requested = stringList(f.workspaces ?? f.workspace);
  let workspaces = requested ?? scopeWs;
  if (requested && scopeWs) {
    const allowed = new Set(scopeWs);
    workspaces = requested.filter((ws) => allowed.has(ws));
  }
  const archived = f.archived ?? (f.includeArchived === false ? 'exclude' : 'include');
  if (!ARCHIVED_MODES.has(archived)) throw queryError(`invalid archived filter ${String(archived)}`);
  const roles = stringList(f.roles);
  if (roles) for (const r of roles) if (!FTS_COLUMNS.includes(r)) throw queryError(`unknown role ${r}`);
  return {
    workspaces, archived, harness: stringList(f.harness), roles: roles && roles.length ? roles : null,
    since: isoBound(f.since, 'since'), until: isoBound(f.until, 'until'), chatIds: stringList(f.chatIds),
  };
}

/**
 * WHERE fragment over `d` (chat_doc) and `m` (chat_meta), plus its parameters.
 * Date bounds apply to the event time, falling back to the chat's last activity for documents without one.
 */
function filterSql(filters, excluded) {
  const where = [];
  const params = [];
  if (filters.workspaces) { where.push('m.workspace_key IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.workspaces)); }
  if (filters.archived === 'exclude') where.push('m.archived = 0');
  else if (filters.archived === 'only') where.push('m.archived = 1');
  if (filters.harness) { where.push('m.harness IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.harness)); }
  if (filters.chatIds) { where.push('d.chat_id IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.chatIds)); }
  if (filters.roles) { where.push('d.role IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.roles)); }
  if (filters.since) { where.push("coalesce(nullif(d.created_at, ''), m.last_activity_at) >= ?"); params.push(filters.since); }
  if (filters.until) { where.push("coalesce(nullif(d.created_at, ''), m.last_activity_at) <= ?"); params.push(filters.until); }
  if (excluded.length) { where.push('d.chat_id NOT IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(excluded)); }
  const sql = where.length ? ` AND ${where.join(' AND ')}` : '';
  // The chat_meta join is only paid for when a predicate needs it; chats without a meta row are dropped later.
  return { sql, params, needsMeta: /\bm\./.test(sql) };
}

/** Meta-only variant (no document columns) used to decide whether a family root is itself in scope. */
function metaFilterSql(filters, excluded) {
  const where = [];
  const params = [];
  if (filters.workspaces) { where.push('m.workspace_key IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.workspaces)); }
  if (filters.archived === 'exclude') where.push('m.archived = 0');
  else if (filters.archived === 'only') where.push('m.archived = 1');
  if (filters.harness) { where.push('m.harness IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.harness)); }
  if (filters.chatIds) { where.push('m.chat_id IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(filters.chatIds)); }
  if (excluded.length) { where.push('m.chat_id NOT IN (SELECT value FROM json_each(?))'); params.push(JSON.stringify(excluded)); }
  return { sql: where.length ? ` AND ${where.join(' AND ')}` : '', params };
}

// ---------------------------------------------------------------------------------------------------------------
// Engine

/** @param {import('node:sqlite').DatabaseSync} db */
export function createChatSearchQuery(db) {
  const W = CHAT_SEARCH_RANKING.columnWeights;
  const bm25Args = FTS_COLUMNS.map((c) => W[c]).join(', ');
  // Each recursive step is a MULTI-INDEX OR over chat_meta_parent / chat_meta_root (schema v3), not a table scan.
  const descendants = db.prepare(`WITH RECURSIVE x(id) AS (SELECT ? UNION SELECT m.chat_id FROM chat_meta m JOIN x ON m.parent_id = x.id OR m.root_id = x.id)
    SELECT id FROM x LIMIT 5000`);
  const metaOf = db.prepare('SELECT chat_id, workspace_key, archived, harness, parent_id, root_id, title, last_activity_at FROM chat_meta WHERE chat_id = ?');
  const docOf = db.prepare('SELECT text, archived_tier, created_at FROM chat_doc WHERE rowid = ?');

  /** @type {Map<string, any>} */
  let metaCache = new Map();
  /** @param {string} id */
  function meta(id) {
    if (!metaCache.has(id)) metaCache.set(id, metaOf.get(id) ?? null);
    return metaCache.get(id);
  }

  /** Family root: follow root_id / parent_id upwards (bounded), stopping at a chat the index does not know. */
  function familyRoot(chatId) {
    let id = chatId;
    for (let i = 0; i < 8; i += 1) {
      const m = meta(id);
      const up = m ? (m.root_id || m.parent_id) : '';
      if (!up || up === id || !meta(up)) return id;
      id = up;
    }
    return id;
  }

  const countFts = db.prepare('SELECT count(*) AS n FROM chat_fts WHERE chat_fts MATCH ?');
  const countTri = db.prepare('SELECT count(*) AS n FROM chat_tri WHERE chat_tri MATCH ?');
  /** @type {Map<string, any>} */
  const statements = new Map();
  /** @param {string} sql */
  const prepared = (sql) => {
    let st = statements.get(sql);
    if (!st) { st = db.prepare(sql); statements.set(sql, st); if (statements.size > 256) statements.delete(statements.keys().next().value); }
    return st;
  };

  /**
   * Candidate documents of one group: rows with rowid, chat, seq, role and a positive doc score. Filters are part of
   * the WHERE clause. `aggregate` returns exactly one row per matching chat (its best document), which keeps a
   * frequent term complete at chat level without materializing every document in JS.
   *
   * @param {'fts' | 'tri'} kind @param {string} match @param {{ sql: string, params: any[], needsMeta: boolean }} filter
   * @param {string[] | null} restrictChats @param {boolean} aggregate
   */
  function groupRows(kind, match, filter, restrictChats, aggregate) {
    const restrict = restrictChats ? ' AND d.chat_id IN (SELECT value FROM json_each(?))' : '';
    const score = kind === 'fts' ? `-bm25(chat_fts, ${bm25Args})` : '-bm25(chat_tri)';
    const source = kind === 'fts' ? 'chat_fts f JOIN chat_doc d ON d.rowid = f.rowid' : 'chat_tri t JOIN chat_doc d ON d.rowid = t.rowid';
    const inner = `SELECT d.rowid AS rowid, d.chat_id AS chat_id, d.seq AS seq, d.role AS role, ${score} AS s
      FROM ${source}${filter.needsMeta ? ' JOIN chat_meta m ON m.chat_id = d.chat_id' : ''} WHERE ${kind === 'fts' ? 'chat_fts' : 'chat_tri'} MATCH ?${filter.sql}${restrict}`;
    const params = [match, ...filter.params, ...(restrictChats ? [JSON.stringify(restrictChats)] : [])];
    // bm25() is not allowed inside an aggregate, so the scored rows are materialized first; SQLite's bare-column
    // rule makes rowid/seq/role come from the row holding max(s).
    const rows = /** @type {any[]} */ (aggregate
      ? prepared(`WITH h AS MATERIALIZED (${inner}) SELECT rowid, chat_id, seq, role, max(s) AS s FROM h GROUP BY chat_id`).all(...params)
      : prepared(`${inner} ORDER BY s DESC LIMIT ?`).all(...params, CHAT_SEARCH_RANKING.groupHitCap));
    if (kind === 'tri') for (const r of rows) r.s *= W[r.role] ?? 1;
    return rows;
  }

  /**
   * Rows of one alternative, complete at chat level: per-document rows while they fit the cap (co-occurrence needs
   * them), otherwise the per-chat aggregate.
   */
  function completeAltRows(kind, match, estimate, filter, restrictChats) {
    const cap = CHAT_SEARCH_RANKING.groupHitCap;
    // A frequent term goes straight to the aggregate: reading capped rows first would only scan its doclist twice.
    if (estimate > cap) return groupRows(kind, match, filter, restrictChats, true);
    const rows = groupRows(kind, match, filter, restrictChats, false);
    return rows.length >= cap ? groupRows(kind, match, filter, restrictChats, true) : rows;
  }

  /**
   * Rows of one group: every alternative separately, concatenated. The chat-level evaluation keeps the best row per
   * chat and group, so synonyms never add up inside one document.
   *
   * @param {'fts' | 'tri'} kind @param {string[]} alts @param {number[]} estimates
   */
  function completeGroupRows(kind, alts, estimates, filter, restrictChats) {
    const rows = [];
    alts.forEach((match, i) => {
      if (estimates[i] > 0) rows.push(...completeAltRows(kind, match, estimates[i], filter, restrictChats));
    });
    return rows;
  }

  /**
   * Chat-level evaluation of all groups for one projection. Returns per chat: matched group count, base score,
   * best hit per group and the co-occurrence fraction.
   *
   * Groups run rarest first (unfiltered count(*) of the MATCH, which reads only the doclists). With `minMatched = n`
   * every later group is restricted to the chats that matched all earlier groups, so a frequent term is joined and
   * scored only inside the candidate chats. With `minMatched = n - 1` a qualifying chat must match one of the two
   * rarest groups, so those two run unrestricted and the rest is restricted to their union.
   *
   * @param {'fts' | 'tri'} kind @param {string[][]} matches MATCH expressions per group (one per alternative)
   * @param {{ sql: string, params: any[] }} filter @param {number} minMatched
   */
  function evaluate(kind, matches, filter, minMatched) {
    const n = matches.length;
    const counter = kind === 'fts' ? countFts : countTri;
    const altEstimates = matches.map((alts) => alts.map((m) => Number(/** @type {any} */ (counter.get(m)).n)));
    const estimates = altEstimates.map((list) => list.reduce((a, b) => a + b, 0));
    const order = matches.map((_, i) => i).sort((a, b) => estimates[a] - estimates[b] || a - b);
    /** @type {any[][]} */
    const perGroup = new Array(n).fill(null).map(() => []);
    const free = minMatched < n ? Math.min(n, 2) : 1;
    /** @type {Set<string> | null} */
    let allowed = null;
    for (let k = 0; k < order.length; k += 1) {
      const gi = order[k];
      if (estimates[gi] === 0) { if (minMatched === n) break; continue; }
      const restrict = k < free ? null : [...(allowed ?? [])];
      if (restrict && !restrict.length) break;
      const rows = completeGroupRows(kind, matches[gi], altEstimates[gi], filter, restrict);
      perGroup[gi] = rows;
      const chats = new Set(rows.map((r) => r.chat_id));
      if (minMatched === n) allowed = allowed ? new Set([...allowed].filter((id) => chats.has(id))) : chats;
      else if (k < free) allowed = allowed ? new Set([...allowed, ...chats]) : chats;
    }
    /** @type {Map<string, { groups: (any | null)[], seqGroups: Map<number, Set<number>> }>} */
    const chats = new Map();
    perGroup.forEach((rows, gi) => {
      for (const r of rows) {
        let c = chats.get(r.chat_id);
        if (!c) { c = { groups: new Array(n).fill(null), seqGroups: new Map() }; chats.set(r.chat_id, c); }
        if (!c.groups[gi] || r.s > c.groups[gi].s) c.groups[gi] = r;
        let set = c.seqGroups.get(r.seq);
        if (!set) { set = new Set(); c.seqGroups.set(r.seq, set); }
        set.add(gi);
      }
    });
    const out = new Map();
    for (const [chatId, c] of chats) {
      const matched = c.groups.filter(Boolean).length;
      if (matched < minMatched) continue;
      const base = c.groups.reduce((sum, h) => sum + (h ? h.s : 0), 0);
      let most = 0;
      for (const set of c.seqGroups.values()) most = Math.max(most, set.size);
      out.set(chatId, { chatId, matched, base, hits: c.groups, cooc: n > 1 ? (most - 1) / (n - 1) : 0, via: kind });
    }
    return out;
  }

  /** @param {string} s Folded text with every non-word run collapsed to one space, padded for whole-word search. */
  const phraseText = (s) => ` ${fold(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;

  /**
   * Substrings that find one group in a `phraseText` title: per alternative its words in order, the prefix word
   * open-ended and every other word whole. Mirrors the FTS semantics of the alternative.
   */
  const groupTitleNeedles = (group) => group.alternatives.map((a) => {
    const words = a.stems.map((s) => fold(s).replace(/[^\p{L}\p{N}]+/gu, ' ').trim());
    return ` ${words.join(' ')}${a.prefix[a.prefix.length - 1] ? '' : ' '}`;
  });

  /**
   * Chats whose best-hit documents contain the free-text words as an exact phrase. Checked in JS on the documents
   * already selected as hits (no extra FTS scan of frequent terms).
   *
   * @param {string[]} words @param {any[]} candidates
   */
  function phraseChats(words, candidates) {
    const out = new Set();
    if (!words.length) return out;
    const needle = phraseText(words.join(' '));
    for (const c of candidates) {
      const rowids = new Set(c.hits.filter(Boolean).map((h) => h.rowid));
      for (const rowid of rowids) {
        const doc = /** @type {any} */ (docOf.get(rowid));
        if (doc && phraseText(doc.text).includes(needle)) { out.add(c.chatId); break; }
      }
    }
    return out;
  }

  /** @param {string} chatId @param {number} nowMs */
  function recency(chatId, nowMs) {
    const at = Date.parse(meta(chatId)?.last_activity_at ?? '');
    if (!Number.isFinite(at)) return 0;
    const age = Math.max(0, nowMs - at) / DAY_MS;
    return 2 ** (-age / CHAT_SEARCH_RANKING.recencyHalfLifeDays);
  }

  /**
   * @param {{ query?: string, groups?: string[][], filters?: Record<string, any>, scope?: Record<string, any>,
   *   limit?: number, cursor?: string | null, excludeChatId?: string, collapse?: boolean, now?: number | string }} p
   */
  function search(p = {}) {
    const started = process.hrtime.bigint();
    metaCache = new Map();
    const parsed = parseChatSearchQuery(p);
    const filters = normalizeChatSearchFilters(p);
    const collapse = p.collapse !== false;
    const limit = Math.min(Math.max(1, Number.isSafeInteger(p.limit) ? Number(p.limit) : CHAT_SEARCH_LIMITS.defaultLimit), CHAT_SEARCH_LIMITS.maxLimit);
    const nowMs = p.now == null || p.now === '' ? Date.now() : (typeof p.now === 'number' ? p.now : Date.parse(String(p.now)));
    // An unparsable clock would turn every recency bonus into NaN and make the sort order arbitrary.
    if (!Number.isFinite(nowMs)) throw queryError('invalid now date');
    const fp = fingerprint(JSON.stringify([parsed.groups.map((g) => g.label), filters, collapse, p.excludeChatId ?? '']));
    const offset = decodeCursor(p.cursor, fp);
    const queryEcho = parsed.groups.map((g) => g.label);
    const empty = { items: [], nextCursor: null, total: 0, query: { groups: queryEcho, mode: 'none' } };
    if (!parsed.groups.length) return empty;
    if (filters.workspaces && filters.workspaces.length === 0) return empty;
    if (filters.chatIds && filters.chatIds.length === 0) return empty;

    const excluded = typeof p.excludeChatId === 'string' && p.excludeChatId
      ? /** @type {any[]} */ (descendants.all(p.excludeChatId)).map((r) => r.id) : [];
    const filter = filterSql(filters, excluded);
    const n = parsed.groups.length;

    // 1. Word index, AND on the chat.
    const R = CHAT_SEARCH_RANKING;
    // Free text with 3+ words: chats missing one word are kept as a lower tier (dictation adds stray words).
    const allowPartial = parsed.freeText && n >= 3;
    const fts = evaluate('fts', parsed.groups.map((g) => groupFtsMatches(g, filters.roles)), filter, allowPartial ? n - 1 : n);
    const full = [...fts.values()].filter((c) => c.matched === n);
    let partial = allowPartial ? [...fts.values()].filter((c) => c.matched === n - 1) : [];
    let mode = 'fts';

    // 2. Trigram fallback (substring semantics) when the word index finds too little.
    /** @type {any[]} */
    let tri = [];
    if (full.length < CHAT_SEARCH_RANKING.trigramMinChats) {
      const triRoles = filters.roles ? filters.roles.filter((r) => TRIGRAM_ROLES.includes(r)) : TRIGRAM_ROLES;
      const triMatches = parsed.groups.map(groupTriMatches);
      if (triRoles.length && triMatches.every(Boolean)) {
        const triFilter = filterSql({ ...filters, roles: triRoles }, excluded);
        const known = new Set(full.map((c) => c.chatId));
        tri = [...evaluate('tri', /** @type {string[][]} */ (triMatches), triFilter, n).values()].filter((c) => c.matched === n && !known.has(c.chatId));
        if (tri.length) mode = full.length ? 'mixed' : 'trigram';
      }
    }

    // A chat is in exactly one tier: trigram full matches outrank the partial word tier, so they leave it.
    if (tri.length && partial.length) {
      const inTri = new Set(tri.map((c) => c.chatId));
      partial = partial.filter((c) => !inTri.has(c.chatId));
    }

    // 3. Score: base × (1 + bonuses). Phrase bonus only for free text with 2+ words.
    // Bonuses multiply the base by at most 1.75, so a chat far below the top bases cannot reach the ranked window;
    // each tier keeps its best 4 × rankCap bases (a deliberate approximation) before the per-chat meta lookups.
    // Chats without a meta row (mid-reconcile) drop out here.
    const keep = R.rankCap * 4;
    const prune = (list) => list.sort((a, b) => b.base - a.base || a.chatId.localeCompare(b.chatId)).slice(0, keep).filter((c) => meta(c.chatId));
    const tiers = [prune(full), prune(tri), prune(partial)];
    const scoredAll = tiers.flat();
    const phraseCandidates = [...tiers[0], ...tiers[2]].sort((a, b) => b.base - a.base).slice(0, R.phraseCandidates);
    const withPhrase = phraseChats(parsed.phraseWords, phraseCandidates);
    const titleNeedles = parsed.groups.map(groupTitleNeedles);
    for (const c of scoredAll) {
      const title = phraseText(meta(c.chatId)?.title ?? '');
      const inTitle = titleNeedles.filter((needles) => needles.some((needle) => title.includes(needle))).length / n;
      const bonus = (withPhrase.has(c.chatId) ? R.phraseBonus : 0) + c.cooc * R.cooccurrenceBonus
        + recency(c.chatId, nowMs) * R.recencyBonus + inTitle * R.titleBonus;
      c.score = c.base * (1 + bonus);
      c.phrase = withPhrase.has(c.chatId);
    }

    // 4. Families: collapse to the root (best member wins), keeping tier order.
    /** @type {Map<string, any>} */
    const families = new Map();
    const order = [];
    tiers.forEach((list, tier) => {
      for (const c of [...list].sort((a, b) => b.score - a.score || a.chatId.localeCompare(b.chatId))) {
        const key = collapse ? familyRoot(c.chatId) : c.chatId;
        const fam = families.get(key);
        if (!fam) { const created = { key, tier, best: c, members: [c] }; families.set(key, created); order.push(created); }
        else if (!fam.members.some((m) => m.chatId === c.chatId)) fam.members.push(c);
      }
    });
    order.sort((a, b) => a.tier - b.tier || b.best.score - a.best.score || a.key.localeCompare(b.key));
    const ranked = order.slice(0, R.rankCap);
    const page = ranked.slice(offset, offset + limit);

    // A family root is shown as the item only when the root itself is in scope; otherwise the best member is.
    const rootInScope = new Set();
    const rootKeys = page.filter((f) => !f.members.some((m) => m.chatId === f.key)).map((f) => f.key);
    if (rootKeys.length) {
      const mf = metaFilterSql(filters, excluded);
      const rows = /** @type {any[]} */ (db.prepare(`SELECT m.chat_id FROM chat_meta m WHERE m.chat_id IN (SELECT value FROM json_each(?))${mf.sql}`)
        .all(JSON.stringify(rootKeys), ...mf.params));
      for (const r of rows) rootInScope.add(r.chat_id);
    }

    const stems = parsed.groups.flatMap((g) => g.alternatives.flatMap((a) => a.stems.map(fold)));
    const items = page.map((fam) => {
      const isMember = fam.members.some((m) => m.chatId === fam.key);
      const shownId = isMember || rootInScope.has(fam.key) ? fam.key : fam.best.chatId;
      const m = meta(shownId) || {};
      const hits = [];
      const usedSeq = new Set();
      for (const member of [fam.best, ...fam.members.filter((x) => x !== fam.best)]) {
        for (const h of [...member.hits].filter(Boolean).sort((a, b) => b.s - a.s)) {
          const k = `${h.chat_id}:${h.seq}`;
          if (usedSeq.has(k) || hits.length >= CHAT_SEARCH_LIMITS.maxHits) continue;
          usedSeq.add(k);
          const doc = /** @type {any} */ (docOf.get(h.rowid));
          if (!doc) continue;
          hits.push({
            chat_id: h.chat_id, seq: h.seq, role: h.role, snippet: buildSnippet(doc.text, stems),
            pointer: h.seq > 0 ? `cretli-ref chat=${h.chat_id} seq=${h.seq}` : null,
            trimmed: Number(doc.archived_tier) === 1, created_at: doc.created_at || null,
          });
        }
      }
      const item = {
        chat_id: shownId, title: m.title ?? '', workspace: m.workspace_key ?? '', archived: Number(m.archived) === 1,
        harness: m.harness ?? '', last_activity_at: m.last_activity_at || null, score: Math.round(fam.best.score * 1e6) / 1e6,
        matched_groups: fam.best.hits.map((h, i) => (h ? i : -1)).filter((i) => i >= 0),
        match: fam.tier === 2 ? 'partial' : (fam.best.via === 'tri' ? 'substring' : 'all'),
        best_chat_id: fam.best.chatId, hits,
      };
      const children = fam.members.filter((x) => x.chatId !== shownId).slice(0, CHAT_SEARCH_LIMITS.maxChildren)
        .map((x) => ({ chat_id: x.chatId, title: meta(x.chatId)?.title ?? '', score: Math.round(x.score * 1e6) / 1e6 }));
      if (children.length) item.children = children;
      return item;
    });
    metaCache = new Map();
    const tookMs = Number(process.hrtime.bigint() - started) / 1e6;
    return {
      items, total: ranked.length,
      nextCursor: offset + limit < ranked.length ? encodeCursor(offset + limit, fp) : null,
      page: { offset, fingerprint: fp },
      query: { groups: queryEcho, mode }, took_ms: Math.round(tookMs * 100) / 100,
    };
  }

  return { search };
}
