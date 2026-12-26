/**
 * Page-by-page loading of the sidebar archive sections.
 *
 * A group is read through `GET /api/chats/page?archived=only`: the first page when
 * its section renders open, the next ones on scroll. Loaded rows join the runtime
 * list, so open, restore and delete treat them like any other row. The server
 * cursor is a keyset over (last activity, id), so chats archived or restored while
 * paging never shift the following pages.
 *
 * Archiving does not change the last activity, so an old chat archived on another device is
 * not among the newest rows. Such chats, and rows that may have been deleted while this
 * window was disconnected, are asked for by id (chatIdCheck.js).
 */

import { collectArchivedAncestorIds } from '../../../lib/chat-tree.js';
import { createChatIdCheck, createRetry } from './chatIdCheck.js';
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
 *   fetchByIds: (ids: string[]) => Promise<any>,
 *   getChats: () => any[],
 *   getActiveChatId?: () => string | null | undefined,
 *   isRemoved?: (chatId: string) => boolean,
 *   isBusy?: () => boolean,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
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
  /** Archived rows that were read by id, so no group's pages returned them. */
  const strays = new Set();
  /** Chats missing from the newest live list, until the server says where they are. */
  const vanished = new Set();
  const timers = { setTimeoutFn: deps.setTimeoutFn, clearTimeoutFn: deps.clearTimeoutFn };
  const idCheck = createChatIdCheck({
    ...timers,
    fetchByIds: (ids) => deps.fetchByIds(ids),
    apply: applyChecked,
    canRun: () => [...groups.values()].some((group) => group.started && group.open),
  });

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
    if (group) stopGroup(group);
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
      /**
       * Rows this group's pages returned, the only ones it may drop: id to the page position.
       * A chat restored, used and archived again comes back under another position.
       */
      loaded: new Map(),
      /** A list change arrived while the group could not be refreshed. */
      stale: false,
      refreshing: null,
      /** `loadMore` waiting for the running refresh. */
      queued: null,
      /** Ids loaded before a refresh that failed; its repeat must reach one of them. */
      base: null,
      /** The refresh failed too many times; showing the section again repeats it. */
      missed: false,
      /** Loaded rows wait for a check by id until the section is shown. */
      unchecked: false,
      retry: null,
      revision,
    };
    const created = group;
    created.retry = createRetry(() => {
      if (created.open) void refreshGroup(created);
      else created.stale = true;
    }, timers);
    groups.set(key, group);
    return group;
  }

  /** Drop what a group still has in flight. */
  function stopGroup(group) {
    group.walk += 1;
    group.open = false;
    group.retry.reset();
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

  /** The part of a row that orders the pages (`lastActivityOf` on the server). */
  function positionOf(row) {
    return String(row?.updatedAt || row?.createdAt || '');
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
   * @param {Iterable<string>} candidates ids loaded before the request started, so rows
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
    for (const row of rows) if (row?.id) group.loaded.set(row.id, positionOf(row));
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

  /** Archived rows of a group that are listed now. @param {Iterable<string>} ids */
  function listedArchived(ids) {
    const archived = new Set(deps.getChats().filter((chat) => chat?.archivedAt).map((chat) => chat.id));
    return [...ids].filter((id) => archived.has(id));
  }

  /**
   * Answer of a read by id. Only ids the server named as missing leave the list.
   *
   * @param {{ chats: any[], missing: string[] }} answer
   */
  function applyChecked({ chats: rows, missing }) {
    const chats = deps.getChats();
    const byId = new Map(chats.map((chat) => [chat.id, chat]));
    const archived = rows.filter((row) => row.archivedAt);
    let moved = false;
    for (const row of archived) {
      const known = byId.get(row.id);
      if (known?.archivedAt) continue;
      // Still listed as live because its socket or pane is open. A newer live list that has the
      // chat again wins over this answer.
      if (known && (!vanished.has(row.id) || deps.isBusy?.())) continue;
      moved = true;
      strays.add(row.id);
      if (known) known.archivedAt = row.archivedAt;
    }
    adoptRows(archived);
    for (const row of rows) vanished.delete(row.id);
    for (const id of missing) {
      vanished.delete(id);
      strays.delete(id);
      forget(id);
    }
    if (moved) for (const group of groups.values()) changed(group);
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
    if (!cursor) {
      group.stale = false;
      group.missed = false;
      group.base = null;
      group.retry.reset();
    }
    changed(group);
    const before = cursor ? null : [...group.loaded.keys()];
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
    const shown = open === true && !group.open;
    group.open = open === true;
    if (group.open && group.started && !group.loading && !group.error && (group.stale || (shown && group.missed))) {
      // Cleared now so further renders do not queue another read.
      group.stale = false;
      group.retry.reset();
      queueMicrotask(() => void refreshGroup(group));
    }
    if (shown && group.started) {
      if (group.unchecked) idCheck.add(listedArchived(group.loaded.keys()));
      group.unchecked = false;
      queueMicrotask(() => void idCheck.run());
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
    // The new walk drops the rows it does not read again.
    group.unchecked = false;
    void idCheck.run();
    return walkPage(group);
  }

  /** The section left the screen without being closed (collapsed workspace). */
  function hide(key) {
    const group = groups.get(key);
    if (group) group.open = false;
  }

  /**
   * After a full sidebar render: groups it did not contain (another view, a filter) are off
   * screen, so they stop reading until they are shown again.
   *
   * @param {Set<string>} keys rendered groups
   */
  function keepShown(keys) {
    for (const group of groups.values()) if (!keys.has(group.key)) group.open = false;
  }

  /**
   * Read from the top until a page ends on a row the group already has, so more
   * than one page of newly archived chats is picked up.
   *
   * @param {any} group
   * @returns {Promise<boolean>} false when a request failed
   */
  async function readNewest(group) {
    const walk = group.walk;
    // A repeat after a failure compares with the rows from before the first try: stopping at
    // a row the failed try read would leave a gap below it.
    const before = group.base || new Map(group.loaded);
    group.base = before;
    const seen = new Set();
    let cursor = '';
    let reachedKnown = false;
    try {
      for (let page = 0; page < MAX_REFRESH_PAGES; page += 1) {
        const data = await readPage(group, cursor);
        if (walk !== group.walk) return true;
        takeRows(group, data.chats);
        for (const row of data.chats) seen.add(row?.id);
        cursor = typeof data.nextCursor === 'string' ? data.nextCursor : '';
        const last = data.chats.at(-1);
        reachedKnown = before.has(last?.id) && before.get(last.id) === positionOf(last);
        if (!cursor || reachedKnown) break;
        if (!group.open) {
          // Left the screen: showing it again repeats the refresh against the same known rows.
          group.stale = true;
          changed(group);
          return true;
        }
      }
    } catch {
      // The loaded rows stay; the refresh is repeated later.
      if (walk !== group.walk) return true;
      changed(group);
      return false;
    }
    group.base = null;
    if (!cursor) {
      dropMissing(group, before.keys(), seen);
      group.cursor = '';
      group.done = true;
    } else if (!reachedKnown) {
      // Page cap reached above the known rows: scrolling continues from here.
      group.cursor = cursor;
      group.done = false;
    }
    changed(group);
    return true;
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
    group.retry.stopTimer();
    group.missed = false;
    group.refreshing = (async () => {
      let ok;
      do {
        group.stale = false;
        ok = await readNewest(group);
      } while (ok && group.stale && group.open && !group.loading && !group.error);
      if (ok) {
        group.retry.reset();
        return;
      }
      // The repeat covers changes that arrived meanwhile.
      group.stale = false;
      group.missed = !group.retry.schedule();
    })().finally(() => {
      group.refreshing = null;
    });
    return group.refreshing;
  }

  /** @param {any} group */
  function hasNextPage(group) {
    return Boolean(groups.get(group?.key) === group && group?.open
      && !group.loading && !group.error && !group.done && group.cursor);
  }

  /**
   * Next page on scroll. A refresh may move the cursor, so the page waits for it.
   *
   * @returns {Promise<void> | null} null while loading, after an error or at the
   *   end, so a caller that re-checks after each page cannot spin on a no-op.
   */
  function loadMore(key) {
    const group = groups.get(key);
    if (!group || !hasNextPage(group)) return null;
    if (!group.refreshing) return walkPage(group);
    if (!group.queued) {
      group.queued = group.refreshing.then(() => {
        group.queued = null;
        return hasNextPage(group) ? walkPage(group) : undefined;
      });
    }
    return group.queued;
  }

  function retry(key) {
    const group = groups.get(key);
    if (!group || !group.error) return Promise.resolve();
    return walkPage(group);
  }

  /** Re-read the newest rows of each open section after the list changed. */
  async function refreshOpen() {
    const started = [...groups.values()].filter((group) => group.started);
    if (!started.length) return;
    for (const group of started) {
      group.retry.reset();
      // Sections off screen catch up when they are shown again.
      if (!group.open) group.stale = true;
    }
    await Promise.all([idCheck.run(), ...started.filter((group) => group.open).map(refreshGroup)]);
  }

  /**
   * After each load of the live list: archived chats that left it join the archive.
   *
   * @param {string[]} ids live rows here that the server no longer lists
   * @param {Set<string>} listed ids the server lists
   */
  function noteLiveList(ids, listed) {
    for (const id of vanished) if (listed.has(id)) vanished.delete(id);
    // Before the first page there is nothing to add to: the walk from the top reads them all.
    if (!ids.length || ![...groups.values()].some((group) => group.started)) return Promise.resolve();
    const asked = ids.filter((id) => !forgotten.has(id) && !deps.isRemoved?.(id));
    for (const id of asked) vanished.add(id);
    idCheck.add(asked);
    return idCheck.run();
  }

  /** The window was away or disconnected and missed changes: refresh and check the loaded rows. */
  function catchUp() {
    for (const group of groups.values()) {
      if (!group.started) continue;
      if (group.open) idCheck.add(listedArchived(group.loaded.keys()));
      else group.unchecked = true;
    }
    idCheck.add(listedArchived(strays));
    return refreshOpen();
  }

  /** Session boundary: cursors and in-flight pages belong to the previous session. */
  function reset() {
    for (const group of groups.values()) stopGroup(group);
    groups.clear();
    forgotten.clear();
    held.clear();
    strays.clear();
    vanished.clear();
    idCheck.reset();
  }

  return {
    view,
    open,
    hide,
    keepShown,
    loadMore,
    retry,
    refreshOpen,
    noteLiveList,
    catchUp,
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
