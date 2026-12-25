// Session-scoped registry of tabs owned by the Cretli agent: tabs opened via
// open_url plus child tabs opened from them (chrome.tabs.onCreated with
// openerTabId). Persisted in chrome.storage.session so it survives MV3 service
// worker sleep and is cleared automatically when the browser session ends.
export const AGENT_TABS_STORAGE_KEY = 'cretliAgentTabs';
const MAX_CORRELATION_ENTRIES = 64;
const MAX_PENDING_CHILDREN = 64;
const DEFAULT_OPEN_CORRELATION_TTL_MS = 5000;
const DEFAULT_PENDING_CHILD_TTL_MS = 5000;

function isPositiveTabId(value) {
  return Number.isInteger(value) && value > 0;
}

function pruneTimestamps(map, currentTime, ttlMs) {
  for (const [key, value] of map) {
    const ts = typeof value === 'number' ? value : value.createdAt;
    if (currentTime - ts > ttlMs) map.delete(key);
  }
}

function setBounded(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function normalizeStoredEntries(raw) {
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.entries) ? raw.entries : []);
  const map = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (!isPositiveTabId(item.tabId)) continue;
    const openerTabId = isPositiveTabId(item.openerTabId) && item.openerTabId !== item.tabId
      ? item.openerTabId
      : null;
    const createdAt = Number.isFinite(item.createdAt) ? item.createdAt : 0;
    map.set(item.tabId, { tabId: item.tabId, openerTabId, createdAt });
  }
  return map;
}

/**
 * Serializes all reads and mutations behind initial hydration from
 * chrome.storage.session so tab events arriving during service-worker wakeup
 * (e.g. onRemoved or onCreated) cannot be overwritten by stale storage data.
 *
 * @param {{
 *   storage?: { get: Function, set: Function, remove?: Function } | null,
 *   chromeApi?: any,
 *   now?: () => number,
 *   openCorrelationTtlMs?: number,
 *   pendingChildTtlMs?: number,
 * }} [options]
 */
export function createAgentTabRegistry({
  storage = null,
  chromeApi = null,
  now = () => Date.now(),
  openCorrelationTtlMs = DEFAULT_OPEN_CORRELATION_TTL_MS,
  pendingChildTtlMs = DEFAULT_PENDING_CHILD_TTL_MS,
} = {}) {
  /** @type {Map<number, { tabId: number, openerTabId: number | null, createdAt: number }>} */
  const entries = new Map();
  /**
   * Non-agent onCreated tab ids seen recently, used to detect when onCreated
   * already fired before open_url's registerOpened ran.
   * @type {Map<number, number>}
   */
  const observedCreated = new Map();
  // Tab ids increase within a browser session, so only ids above every lost
  // history entry can safely use an id-only late-event token. Non-monotonic ids
  // fail closed by withholding the token.
  let maxLostId = 0;
  /**
   * Tab ids registered by open_url whose corresponding onCreated event has not
   * arrived yet; prevents a late onCreated (different object instance, same id)
   * from evicting the freshly opened tab while still allowing later reused ids
   * to evict once consumed or expired.
   * @type {Map<number, number>}
   */
  const awaitingCreated = new Map();
  /**
   * Bounded short-lived buffer of recently created tabs whose openerTabId was
   * not yet in `entries`, re-checked when a parent registration settles so a
   * child tab created before registerOpened completes is not dropped.
   * @type {Map<number, { tabId: number, openerTabId: number, createdAt: number }>}
   */
  const pendingChildren = new Map();

  function pruneObservedCreated(currentTime) {
    for (const [tabId, createdAt] of observedCreated) {
      if (currentTime - createdAt <= openCorrelationTtlMs) continue;
      observedCreated.delete(tabId);
      maxLostId = Math.max(maxLostId, tabId);
    }
  }

  function purgeTrackingFor(tabId) {
    observedCreated.delete(tabId);
    awaitingCreated.delete(tabId);
    pendingChildren.delete(tabId);
    for (const [childId, child] of pendingChildren) {
      if (child.openerTabId === tabId) pendingChildren.delete(childId);
    }
  }

  // Serialize group creation independently so a slow Chrome API cannot block ownership checks.
  const groupIds = new Map();
  let grouping = Promise.resolve();
  function groupNewTab(tabId) {
    if (!chromeApi?.tabGroups || !chromeApi.tabs?.group) return;
    const entry = entries.get(tabId);
    grouping = grouping.then(async () => {
      const { tabs, tabGroups } = chromeApi;
      const { windowId } = await tabs.get(tabId);
      // Never pick a personal group by name alone, even if an agent tab was moved into it.
      const key = 'cretliGroup:' + windowId;
      const saved = groupIds.get(windowId) ?? (await storage?.get?.(key))?.[key];
      const target = Number.isInteger(saved) && (await tabGroups.query({ windowId, title: 'Cretli' }))
        .find(group => group.id === saved);
      const tab = await tabs.get(tabId);
      if (entries.get(tabId) !== entry || tab.windowId !== windowId || tab.pinned || tab.groupId !== -1) return;
      if (target) {
        await tabs.group({ tabIds: [tabId], groupId: target.id });
      } else {
        const id = await tabs.group({ tabIds: [tabId], createProperties: { windowId } });
        await tabGroups.update(id, { title: 'Cretli', color: 'blue' });
        groupIds.set(windowId, id);
        await storage?.set?.({ [key]: id });
      }
    }).catch(() => {
      // A closed tab or a window that cannot host groups must not break browsing.
    });
  }

  /** Promotes any non-expired deferred child (and descendant) tabs of `rootTabId`. */
  function promotePendingChildren(rootTabId, currentTime) {
    pruneTimestamps(pendingChildren, currentTime, pendingChildTtlMs);
    const frontier = [rootTabId];
    let promoted = 0;
    while (frontier.length) {
      const parentId = frontier.shift();
      for (const [childId, child] of [...pendingChildren.entries()]) {
        if (child.openerTabId !== parentId) continue;
        pendingChildren.delete(childId);
        observedCreated.delete(childId);
        if (childId === parentId || entries.has(childId)) continue;
        entries.set(childId, { tabId: childId, openerTabId: parentId, createdAt: child.createdAt });
        groupNewTab(childId);
        frontier.push(childId);
        promoted += 1;
      }
    }
    return promoted;
  }

  async function persist() {
    if (!storage || typeof storage.set !== 'function') return;
    try {
      await storage.set({
        [AGENT_TABS_STORAGE_KEY]: {
          version: 1,
          entries: [...entries.values()],
        },
      });
    } catch {
      // Keep in-memory state consistent even if session storage write fails transiently.
    }
  }

  async function hydrate() {
    if (!storage || typeof storage.get !== 'function') return;
    try {
      const stored = await storage.get(AGENT_TABS_STORAGE_KEY);
      const loaded = normalizeStoredEntries(stored?.[AGENT_TABS_STORAGE_KEY]);
      for (const [tabId, entry] of loaded) {
        if (!entries.has(tabId)) entries.set(tabId, entry);
      }
    } catch {
      // Ignore storage read errors and start with an empty in-memory registry.
    }
  }

  let queue = hydrate().catch(() => {});

  function enqueue(fn) {
    const next = queue.then(fn, fn);
    queue = next.catch(() => {});
    return next;
  }

  return {
    /** Registers a tab created directly by open_url and resolves any deferred children. */
    registerOpened(tab) {
      const tabId = tab && typeof tab === 'object' ? tab.id : tab;
      if (!isPositiveTabId(tabId)) return Promise.resolve(false);
      return enqueue(async () => {
        const ts = now();
        pruneObservedCreated(ts);
        pruneTimestamps(awaitingCreated, ts, openCorrelationTtlMs);
        if (observedCreated.has(tabId)) {
          // onCreated already fired before chrome.tabs.create settled.
          observedCreated.delete(tabId);
          awaitingCreated.delete(tabId);
        } else if (tabId > maxLostId) {
          // onCreated has not arrived yet; tolerate its single matching event by tabId.
          setBounded(awaitingCreated, tabId, ts, MAX_CORRELATION_ENTRIES);
        }
        pendingChildren.delete(tabId);
        entries.set(tabId, { tabId, openerTabId: null, createdAt: ts });
        groupNewTab(tabId);
        promotePendingChildren(tabId, ts);
        await persist();
        return true;
      });
    },

    /**
     * Handles chrome.tabs.onCreated:
     * - If tabId matches a pending open_url registration awaiting its onCreated,
     *   consumes the correlation marker and preserves the freshly opened tab.
     * - If openerTabId belongs to a registered agent tab, tracks the child tab
     *   (and promotes any deferred grandchildren).
     * - Otherwise, evicts any stale entry sharing the same tabId (e.g. reused
     *   tab id after a missed onRemoved), records the tabId as recently seen in
     *   onCreated, and briefly defers tabs with an openerTabId in case their
     *   parent's registerOpened has not completed yet.
     */
    handleCreated(tab) {
      if (!tab || typeof tab !== 'object' || !isPositiveTabId(tab.id)) {
        return Promise.resolve(false);
      }
      const tabId = tab.id;
      const openerTabId = isPositiveTabId(tab.openerTabId) && tab.openerTabId !== tabId
        ? tab.openerTabId
        : null;
      return enqueue(async () => {
        const ts = now();
        pruneObservedCreated(ts);
        pruneTimestamps(awaitingCreated, ts, openCorrelationTtlMs);
        pruneTimestamps(pendingChildren, ts, pendingChildTtlMs);

        if (entries.has(tabId)) {
          if (awaitingCreated.has(tabId)) {
            awaitingCreated.delete(tabId);
            return true;
          }
          // An uncorrelated creation reusing a registered id is never adopted,
          // even when it has an agent-owned opener.
          entries.delete(tabId);
          await persist();
          return false;
        }
        if (openerTabId !== null && entries.has(openerTabId)) {
          entries.set(tabId, { tabId, openerTabId, createdAt: ts });
          groupNewTab(tabId);
          pendingChildren.delete(tabId);
          observedCreated.delete(tabId);
          promotePendingChildren(tabId, ts);
          await persist();
          return true;
        }
        if (entries.has(tabId)) {
          entries.delete(tabId);
          await persist();
        }
        if (!observedCreated.has(tabId) && observedCreated.size >= MAX_CORRELATION_ENTRIES) {
          const oldestId = observedCreated.keys().next().value;
          maxLostId = Math.max(maxLostId, oldestId);
        }
        setBounded(observedCreated, tabId, ts, MAX_CORRELATION_ENTRIES);
        if (openerTabId !== null) {
          setBounded(pendingChildren, tabId, { tabId, openerTabId, createdAt: ts }, MAX_PENDING_CHILDREN);
        } else {
          pendingChildren.delete(tabId);
        }
        return false;
      });
    },

    /** Handles chrome.tabs.onRemoved: deletes the closed tab from the registry. */
    handleRemoved(tabId) {
      if (!isPositiveTabId(tabId)) return Promise.resolve(false);
      return enqueue(async () => {
        purgeTrackingFor(tabId);
        if (!entries.delete(tabId)) return false;
        await persist();
        return true;
      });
    },

    /** Handles chrome.tabs.onReplaced (e.g. prerender swap). */
    handleReplaced(addedTabId, removedTabId) {
      return enqueue(async () => {
        const ts = now();
        let changed = false;
        if (isPositiveTabId(removedTabId)) {
          observedCreated.delete(removedTabId);
          awaitingCreated.delete(removedTabId);
          const pendingSelf = pendingChildren.get(removedTabId);
          if (pendingSelf) {
            pendingChildren.delete(removedTabId);
            if (isPositiveTabId(addedTabId) && addedTabId !== pendingSelf.openerTabId) {
              setBounded(pendingChildren, addedTabId, { ...pendingSelf, tabId: addedTabId }, MAX_PENDING_CHILDREN);
            }
          }
          for (const [childId, child] of [...pendingChildren.entries()]) {
            if (child.openerTabId !== removedTabId) continue;
            if (isPositiveTabId(addedTabId) && addedTabId !== childId) {
              pendingChildren.set(childId, { ...child, openerTabId: addedTabId });
            } else {
              pendingChildren.delete(childId);
            }
          }
        }
        if (isPositiveTabId(addedTabId)) {
          observedCreated.delete(addedTabId);
          awaitingCreated.delete(addedTabId);
        }
        if (isPositiveTabId(removedTabId) && entries.has(removedTabId)) {
          const prev = entries.get(removedTabId);
          entries.delete(removedTabId);
          changed = true;
          if (isPositiveTabId(addedTabId)) {
            entries.set(addedTabId, { tabId: addedTabId, openerTabId: prev.openerTabId, createdAt: ts });
            groupNewTab(addedTabId);
            promotePendingChildren(addedTabId, ts);
          }
        } else if (isPositiveTabId(addedTabId) && entries.delete(addedTabId)) {
          changed = true;
        }
        if (changed) await persist();
        return changed;
      });
    },

    /** Removes one tab id (e.g. after close_tab or when chrome.tabs.get reports missing). */
    remove(tabId) {
      if (!isPositiveTabId(tabId)) return Promise.resolve(false);
      return enqueue(async () => {
        purgeTrackingFor(tabId);
        if (!entries.delete(tabId)) return false;
        await persist();
        return true;
      });
    },

    /** Removes multiple tab ids in a single storage write. */
    removeMany(tabIds) {
      const valid = Array.isArray(tabIds) ? tabIds.filter(isPositiveTabId) : [];
      if (!valid.length) return Promise.resolve(0);
      return enqueue(async () => {
        let removed = 0;
        for (const id of valid) {
          purgeTrackingFor(id);
          if (entries.delete(id)) removed += 1;
        }
        if (removed > 0) await persist();
        return removed;
      });
    },

    /** Checks whether tabId is currently registered as an agent tab. */
    has(tabId) {
      if (!isPositiveTabId(tabId)) return Promise.resolve(false);
      return enqueue(() => entries.has(tabId));
    },

    /** Returns a shallow snapshot of registered entries in insertion order. */
    list() {
      return enqueue(() => [...entries.values()].map((entry) => ({ ...entry })));
    },

    /** Clears all entries (e.g. on kill switch). */
    clear() {
      return enqueue(async () => {
        entries.clear();
        observedCreated.clear();
        maxLostId = 0;
        awaitingCreated.clear();
        pendingChildren.clear();
        if (storage && typeof storage.remove === 'function') {
          try { await storage.remove(AGENT_TABS_STORAGE_KEY); } catch { /* best effort */ }
        } else {
          await persist();
        }
      });
    },
  };
}
