/**
 * Page-by-page loading of the sidebar archive sections.
 *
 * A group is read through `GET /api/chats/page?archived=only`: the first page when
 * its section renders open, the next ones on scroll. Loaded rows join the runtime
 * list, so open, restore and delete treat them like any other row. The server
 * cursor is a keyset over (last activity, id), so chats archived or restored while
 * paging never shift the following pages.
 */

import { collectArchivedAncestorIds } from '../../../lib/chat-tree.js';
import { normalizeChatWorkspaceScopeForListLoad as normalizeScope } from './chatListLoadFreshness.js';

export const ARCHIVE_PAGE_LIMIT = 100;

/** Most pages one refresh reads; scrolling takes over from there. */
const MAX_REFRESH_PAGES = 10;

/**
 * @typedef {{ file: string, folder: string, folderOnly?: boolean }} ArchiveScope
 * `folderOnly` is a clone group: it shares the workspace file and owns its folder.
 */

/**
 * @param {{
 *   fetchPage: (query: ArchiveScope & { cursor: string, limit: number }) => Promise<any>,
 *   getChats: () => any[],
 *   getActiveChatId?: () => string | null | undefined,
 *   isRemoved?: (chatId: string) => boolean,
 *   isBusy?: () => boolean,
 * }} deps
 */
export function createChatArchivePager(deps) {
  /** @type {Map<string, any>} */
  const groups = new Map();
  /** @type {Set<() => void>} */
  const listeners = new Set();
  /** Ids the server reported as deleted; an older in-flight page must not revive them. */
  const forgotten = new Set();
  /** Ids other views hold (day rows); paging never drops them. */
  const held = new Set();

  function changed(group) {
    group.revision += 1;
    for (const listener of listeners) listener();
  }

  /** @param {string} key @param {ArchiveScope} scope */
  function ensureGroup(key, scope) {
    const signature = JSON.stringify([normalizeScope(scope.file), normalizeScope(scope.folder), scope.folderOnly === true]);
    let group = groups.get(key);
    if (group && group.signature === signature) return group;
    // Revisions keep growing across a scope change, so a render signature never repeats.
    const revision = group ? group.revision + 1 : 0;
    if (group) group.walk += 1;
    group = {
      key,
      signature,
      scope: { file: scope.file, folder: scope.folder, folderOnly: scope.folderOnly === true },
      open: false,
      started: false,
      cursor: '',
      done: false,
      loading: false,
      error: false,
      walk: 0,
      pending: null,
      /** Ids this group's pages returned: the only rows it may drop. */
      loaded: new Set(),
      /** A list change arrived while the group could not be refreshed. */
      stale: false,
      refreshing: null,
      revision,
    };
    groups.set(key, group);
    return group;
  }

  /** @param {any[]} rows */
  function adoptRows(rows) {
    const chats = deps.getChats();
    const byId = new Map(chats.map((chat) => [chat.id, chat]));
    for (const row of rows) {
      if (!row?.id || forgotten.has(row.id) || deps.isRemoved?.(row.id)) continue;
      const known = byId.get(row.id);
      if (!known) {
        const adopted = { ...row, _fromArchiveCatalog: true };
        byId.set(row.id, adopted);
        chats.push(adopted);
      } else if (known.archivedAt && row.title) {
        known.title = row.title;
      }
    }
  }

  /** A row something on screen still holds. */
  function isInUse(chat) {
    return chat.id === deps.getActiveChatId?.() || Boolean(chat.ws || chat.pane || chat._localCreate);
  }

  /**
   * Forget earlier rows of this group that a read from the top lacks: after a whole
   * group they were deleted or restored elsewhere; at the start of a new walk
   * scrolling reads them again. A row another group or view holds stays listed, as
   * clone groups share a workspace file and their pages overlap.
   *
   * @param {any} group
   * @param {Set<string>} candidates ids loaded before the request started, so rows
   *   archived while it was in flight are never dropped
   * @param {Set<string>} seen ids the read returned
   */
  function dropMissing(group, candidates, seen) {
    if (deps.isBusy?.()) return;
    const missing = new Set([...candidates].filter((id) => !seen.has(id)));
    for (const id of missing) group.loaded.delete(id);
    for (const other of groups.values()) {
      for (const id of missing) if (other.loaded.has(id)) missing.delete(id);
    }
    if (!missing.size) return;
    const chats = deps.getChats();
    // Archived parents of live chats belong to the live tree.
    const ancestors = collectArchivedAncestorIds(chats);
    for (let index = chats.length - 1; index >= 0; index -= 1) {
      const chat = chats[index];
      if (!chat?.archivedAt || !missing.has(chat.id) || held.has(chat.id)) continue;
      if (ancestors.has(chat.id) || isInUse(chat)) continue;
      chats.splice(index, 1);
    }
  }

  /** @param {any} group @param {any[]} rows */
  function takeRows(group, rows) {
    adoptRows(rows);
    for (const row of rows) if (row?.id) group.loaded.add(row.id);
  }

  /**
   * A chat deleted anywhere leaves the loaded pages at once; a page refresh reads
   * only the first one and would keep it on a later page.
   *
   * @param {string} chatId
   */
  function forget(chatId) {
    if (!chatId) return;
    forgotten.add(chatId);
    const chats = deps.getChats();
    const index = chats.findIndex((chat) => chat?.id === chatId);
    if (index === -1 || !chats[index].archivedAt || isInUse(chats[index])) return;
    chats.splice(index, 1);
    for (const group of groups.values()) changed(group);
  }

  /** @param {any} group @param {string} cursor */
  async function readPage(group, cursor) {
    const data = await deps.fetchPage({ ...group.scope, cursor, limit: ARCHIVE_PAGE_LIMIT });
    if (!data?.ok || !Array.isArray(data.chats)) throw new Error('Archive page failed');
    return data;
  }

  /**
   * Fetch the page at the group's cursor. A failed page keeps the cursor, so a
   * retry asks for the same rows again.
   *
   * @param {any} group
   * @returns {Promise<void>}
   */
  function walkPage(group) {
    const walk = group.walk;
    const cursor = group.cursor;
    group.started = true;
    group.loading = true;
    group.error = false;
    // A read from the top covers every change made before it.
    if (!cursor) group.stale = false;
    changed(group);
    const before = cursor ? null : new Set(group.loaded);
    group.pending = readPage(group, cursor).then((data) => {
      if (walk !== group.walk) return;
      takeRows(group, data.chats);
      if (before) dropMissing(group, before, new Set(data.chats.map((row) => row?.id)));
      group.cursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
      group.done = !group.cursor;
      group.loading = false;
      changed(group);
      if (group.stale && group.open) void refreshGroup(group);
    }).catch(() => {
      if (walk !== group.walk) return;
      group.loading = false;
      group.error = true;
      changed(group);
    });
    return group.pending;
  }

  /**
   * Called for every rendered section; the first open render starts the walk.
   *
   * @param {string} key
   * @param {ArchiveScope} scope
   * @param {boolean} open
   */
  function view(key, scope, open) {
    const group = ensureGroup(key, scope);
    group.open = open === true;
    if (group.open && group.started && group.stale && !group.loading && !group.error) {
      // Cleared now so further renders do not queue another read.
      group.stale = false;
      queueMicrotask(() => void refreshGroup(group));
    }
    if (group.open && !group.started) {
      group.started = true;
      group.loading = true;
      // Deferred: `view` runs inside a render pass, which must not re-enter.
      const walk = group.walk;
      queueMicrotask(() => {
        if (walk === group.walk) void walkPage(group);
      });
    }
    return { loading: group.loading, error: group.error, done: group.done };
  }

  /** The user opened the section: walk again from the first page. */
  function open(key, scope) {
    const group = ensureGroup(key, scope);
    group.open = true;
    group.walk += 1;
    group.cursor = '';
    group.done = false;
    return walkPage(group);
  }

  /** The section left the screen without being closed (collapsed workspace). */
  function hide(key) {
    const group = groups.get(key);
    if (group) group.open = false;
  }

  /**
   * Read from the top until a page ends on a row the group already has, so more
   * than one page of newly archived chats is picked up.
   *
   * @param {any} group
   */
  async function readNewest(group) {
    const walk = group.walk;
    const before = new Set(group.loaded);
    const seen = new Set();
    let cursor = '';
    try {
      for (let page = 0; page < MAX_REFRESH_PAGES; page += 1) {
        const data = await readPage(group, cursor);
        if (walk !== group.walk) return;
        takeRows(group, data.chats);
        for (const row of data.chats) seen.add(row?.id);
        cursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
        if (!cursor || before.has(data.chats.at(-1)?.id)) break;
      }
      if (!cursor) {
        dropMissing(group, before, seen);
        group.cursor = '';
        group.done = true;
      } else if (seen.size && ![...seen].some((id) => before.has(id))) {
        // Page cap reached before any known row: scrolling continues from here.
        group.cursor = cursor;
        group.done = false;
      }
      changed(group);
    } catch {
      // The loaded rows stay; the next refresh or reopening reads them again.
    }
  }

  /**
   * One refresh of a group at a time. Requests arriving while it cannot run are
   * remembered and replayed once, after the running read or page settles.
   *
   * @param {any} group
   * @returns {Promise<void>}
   */
  function refreshGroup(group) {
    if (group.loading || group.error || group.refreshing) {
      group.stale = true;
      return group.refreshing || Promise.resolve();
    }
    group.refreshing = (async () => {
      do {
        group.stale = false;
        await readNewest(group);
      } while (group.stale && group.open && !group.loading && !group.error);
    })().finally(() => {
      group.refreshing = null;
    });
    return group.refreshing;
  }

  /**
   * Next page on scroll.
   *
   * @returns {Promise<void> | null} null while loading, after an error or at the
   *   end, so a caller that re-checks after each page cannot spin on a no-op.
   */
  function loadMore(key) {
    const group = groups.get(key);
    if (!group || !group.open || group.loading || group.error || group.done || !group.cursor) return null;
    return walkPage(group);
  }

  function retry(key) {
    const group = groups.get(key);
    if (!group || !group.error) return Promise.resolve();
    return walkPage(group);
  }

  /** Re-read the newest rows of each open section after the list changed. */
  async function refreshOpen() {
    const started = [...groups.values()].filter((group) => group.started);
    // Sections off screen catch up when they are shown again.
    for (const group of started) if (!group.open) group.stale = true;
    await Promise.all(started.filter((group) => group.open).map(refreshGroup));
  }

  /** Session boundary: cursors and in-flight pages belong to the previous session. */
  function reset() {
    for (const group of groups.values()) {
      group.walk += 1;
      group.open = false;
    }
    groups.clear();
    forgotten.clear();
    held.clear();
  }

  return {
    view,
    open,
    hide,
    loadMore,
    retry,
    refreshOpen,
    forget,
    /** @param {Iterable<string>} ids rows another view keeps on screen */
    hold(ids) {
      for (const id of ids) if (id) held.add(id);
    },
    reset,
    getRevision: (/** @type {string} */ key) => groups.get(key)?.revision || 0,
    subscribe(/** @type {() => void} */ listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
