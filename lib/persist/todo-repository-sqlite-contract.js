/**
 * The JSON `TodoRepository` contract (lib/persist/todo-repository.js) served by the SQLite row store.
 *
 * `getTodoRepository()` hands callers ONE contract regardless of the active backend; this adapter is the
 * SQLite side of it. Every method is one (or a bounded number of) worker queries of
 * lib/storage/todos-rows.js (`contract*` handlers): filtering, paging, closure and neighbour assembly run
 * in the storage worker, so no method pulls a whole workspace page by page onto the main thread.
 *
 * Contract details kept identical to the JSON repository:
 * - `listPage` / `listChildren` return `{ rows, nextCursor, revision, stale? }`; `nextCursor` is an opaque
 *   base64url string bound to workspace + filter + sort (a cursor of another filter is a VALIDATION error);
 * - `counts` returns `{ byStatus, byReviewCode, total, revision }` and honours the filter;
 * - `getDetail(ws, id, { enrich })` passes the item, its ancestors and its subtree to `enrich`;
 * - `resolveItem` never throws on an ambiguous prefix (it returns the candidates), while
 *   `getRow` / `getDetail` / `listChildren` refuse one with `AMBIGUOUS`;
 * - revision tokens are the facade strings (`rev:<n>`, '' for an empty workspace).
 */
import { createHash } from 'node:crypto';
import { clampTodoPageLimit, normalizeTodoPageFilter, toReadyLeafRow } from '../todo-light-row.js';
import { todoDetailProjection } from '../todo-widget-source-row.js';

const SORTS = new Set(['updated', 'tree']);

/** @param {string} code @param {string} message @returns {Error & { code: string }} */
function contractError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/** @param {unknown} v */
function text(v) {
  return v == null ? '' : String(v).trim();
}

/** @param {number} n */
function revisionToken(n) {
  return Number(n) > 0 ? `rev:${Number(n)}` : '';
}

/**
 * @param {{
 *   rows: Record<string, (args: any) => Promise<any>>,
 *   keyOf: (workspaceFolder: string) => string,
 *   readyLeaves: (key: string, opts: Record<string, any>) => Promise<Record<string, any>>,
 *   scope?: string,
 * }} deps `rows` is the store's row query surface (`queryContractPage`, ...); `scope` salts cursor bindings
 */
export function createSqliteContractRepository(deps) {
  const { rows, keyOf } = deps;
  const scope = text(deps.scope);

  /** @param {string} name @param {Record<string, any>} args */
  async function query(name, args) {
    try {
      return await rows[name](args);
    } catch (err) {
      const kind = /** @type {any} */ (err)?.details?.conflictKind;
      if (kind === 'todo_ambiguous_prefix') throw contractError('AMBIGUOUS', `Ambiguous todo id prefix "${text(args.id)}"`);
      if (kind === 'todo_not_found') throw contractError('NOT_FOUND', 'Item not found');
      throw err;
    }
  }

  /** @param {string} ws @param {string} sort @param {ReturnType<typeof normalizeTodoPageFilter>} f */
  function binding(ws, sort, f) {
    return createHash('sha1')
      .update(JSON.stringify([scope, ws, sort, f.statuses, f.reviewSubject, f.reviewState, f.parentId, f.q]))
      .digest('base64url').slice(0, 16);
  }

  /** @param {unknown} cursor @param {string} bound */
  function decodeCursor(cursor, bound) {
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    } catch {
      throw contractError('VALIDATION', 'Invalid cursor');
    }
    if (!parsed || parsed.v !== 1 || !parsed.c || typeof parsed.c !== 'object') throw contractError('VALIDATION', 'Invalid cursor');
    if (parsed.b !== bound) throw contractError('VALIDATION', 'Cursor does not match this workspace, filter or sort');
    return /** @type {{ c: Record<string, any>, r: string }} */ (parsed);
  }

  /**
   * @param {string} workspace
   * @param {{ status?: string, review?: string, parentId?: string, q?: string, sort?: string, cursor?: string, limit?: unknown }} [opts]
   */
  async function listPage(workspace, opts = {}) {
    const sort = text(opts.sort) || 'updated';
    if (!SORTS.has(sort)) throw contractError('VALIDATION', `Unknown sort: ${String(opts.sort)}`);
    const f = normalizeTodoPageFilter(opts);
    const ws = keyOf(workspace);
    const bound = binding(ws, sort, f);
    const cursor = opts.cursor ? decodeCursor(opts.cursor, bound) : null;
    const page = await query('queryContractPage', {
      ws, sort, cursor: cursor?.c ?? null, limit: clampTodoPageLimit(opts.limit),
      filter: { status: f.statuses ? f.statuses.join(',') : '', review: f.reviewState ? `${f.reviewSubject}:${f.reviewState}` : '', parentId: f.parentId ?? '', q: f.q },
    });
    const revision = revisionToken(page.revision);
    return {
      rows: page.items,
      nextCursor: page.nextCursor ? Buffer.from(JSON.stringify({ v: 1, b: bound, c: page.nextCursor, r: revision })).toString('base64url') : null,
      revision,
      ...(cursor && cursor.r !== revision ? { stale: true } : {}),
    };
  }

  /** @param {string} workspace @param {string} id @param {boolean} [closure] @param {string} [project] */
  async function detail(workspace, id, closure = false, project = '') {
    if (!text(id)) return null;
    return query('queryContractDetail', { ws: keyOf(workspace), id: text(id), closure, ...(project ? { project } : {}) });
  }

  return {
    /** Light row of one todo (id or unique >=8-char prefix); null when absent. */
    async getRow(workspace, id) {
      const out = await detail(workspace, id);
      return out ? { ...out.light } : null;
    },

    /**
     * Full item; `enrich` receives the item, its ancestors and its subtree (the rows a review or
     * integration aggregate depends on). The derived integration summary of the store wins, as on JSON.
     * `project: 'widget'` projects the rows in the worker (lib/todo-widget-source-row.js).
     */
    async getDetail(workspace, id, options = {}) {
      const out = await detail(workspace, id, Boolean(options.enrich), todoDetailProjection(options.project));
      if (!out) return null;
      if (!options.enrich) return { ...out.item };
      const enriched = await options.enrich(out.closure.map((row) => ({ ...row })));
      const found = enriched.find((row) => row?.id === out.item.id) || null;
      if (found && found.integrationSummary) return { ...found, integrationSummary: out.integration };
      return found;
    },

    listPage,

    /** Direct children of `parentId` in tree order. */
    async listChildren(workspace, parentId, opts = {}) {
      const parent = await detail(workspace, parentId);
      if (!parent) throw contractError('NOT_FOUND', 'Item not found');
      return listPage(workspace, { parentId: parent.item.id, sort: 'tree', cursor: opts.cursor, limit: opts.limit });
    },

    /** Counters, optionally filtered (same filter as `listPage`). */
    async counts(workspace, opts = {}) {
      const f = normalizeTodoPageFilter(opts.filter || {});
      const out = await query('queryContractCounts', {
        ws: keyOf(workspace),
        filter: { status: f.statuses ? f.statuses.join(',') : '', review: f.reviewState ? `${f.reviewSubject}:${f.reviewState}` : '', parentId: f.parentId ?? '', q: f.q },
      });
      return { byStatus: out.byStatus, byReviewCode: out.byReviewCode, total: out.total, revision: revisionToken(out.revision) };
    },

    /** Window of the MCP `todo_list` contract with the exact filtered total (filtered in the worker). */
    async listWindow(workspace, filter = {}, window = {}) {
      const out = await query('queryContractWindow', {
        ws: keyOf(workspace), filter, offset: window.offset, limit: window.limit,
      });
      return { entries: out.entries, total: out.total, revision: revisionToken(out.revision) };
    },

    /** Raw item for an exact id or a unique prefix; an ambiguous prefix returns its candidates. */
    async resolveItem(workspace, id, options = {}) {
      return query('queryContractResolve', { ws: keyOf(workspace), id: text(id), ignoreCase: options.ignoreCase === true });
    },

    /** The item, all direct children and all follow-ups with derived integration summaries. */
    async readNeighbours(workspace, id) {
      const out = await query('queryContractNeighbours', { ws: keyOf(workspace), id: text(id) });
      return out ? { ...out, revision: revisionToken(out.revision) } : null;
    },

    /** Plan-gate closure of `ids` (chains, one child per chain node, source chains). */
    async gateClosure(workspace, ids) {
      return (await query('queryContractGateClosure', { ws: keyOf(workspace), ids: Array.isArray(ids) ? ids : [] })).items;
    },

    /** Ready leaves in `(priority, id)` order; rows normalised exactly like the JSON repository. */
    async readyLeaves(workspace, opts = {}) {
      const cursor = opts.cursor && typeof opts.cursor === 'object' ? opts.cursor : null;
      if (cursor && (typeof cursor.p !== 'string' || typeof cursor.id !== 'string')) throw contractError('VALIDATION', 'Invalid readyLeaves cursor');
      const out = await deps.readyLeaves(keyOf(workspace), { ...opts, limit: clampTodoPageLimit(opts.limit) });
      return { ...out, items: out.items.map((row) => toReadyLeafRow(row)), revision: revisionToken(typeof out.revision === 'number' ? out.revision : Number(String(out.revision).replace(/^rev:/, ''))) };
    },

    /** Opaque revision token; equality only. */
    async revision(workspace) {
      return revisionToken((await query('queryRevision', { ws: keyOf(workspace) })).revision);
    },
  };
}
