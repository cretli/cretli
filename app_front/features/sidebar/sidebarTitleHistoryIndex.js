/**
 * Lazy-loaded, in-memory index of historical chat titles for the sidebar title filter.
 * Keeps `GET /api/chats` small by fetching `/api/chats/title-history-index` only when
 * the user actually searches, and caches pre-lowercased strings for O(1) lookup per chat.
 */

const DEFAULT_REFRESH_TTL_MS = 60_000;

/** @type {Map<string, { raw: string[], lower: string[] }>} */
let entriesByChatId = new Map();
let revision = 0;
let lastFetchedAt = 0;
/** @type {Promise<boolean> | null} */
let inFlight = null;
/** @type {Set<() => void>} */
const listeners = new Set();

function notifyListeners() {
  for (const fn of listeners) {
    try { fn(); } catch { /* Listener errors must not break index updates. */ }
  }
}

/**
 * @param {string} chatId
 * @returns {{ raw: string[], lower: string[] } | null}
 */
export function getSidebarTitleHistoryEntry(chatId) {
  if (!chatId) return null;
  return entriesByChatId.get(chatId) || null;
}

/** @returns {number} */
export function getSidebarTitleHistoryRevision() {
  return revision;
}

/**
 * Subscribe to index updates (e.g. to trigger a coalesced sidebar render once loaded).
 * @param {() => void} listener
 * @returns {() => void}
 */
export function subscribeSidebarTitleHistoryIndex(listener) {
  if (typeof listener !== 'function') return () => {};
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Replace the cached map with `{ [chatId]: string[] }` from the server.
 * Only bumps revision and notifies listeners when the contents actually changed.
 *
 * @param {Record<string, string[]> | null | undefined} titlesByChatId
 * @returns {boolean} whether the index changed
 */
export function replaceSidebarTitleHistoryIndex(titlesByChatId) {
  const source = titlesByChatId && typeof titlesByChatId === 'object' ? titlesByChatId : {};
  /** @type {Map<string, { raw: string[], lower: string[] }>} */
  const next = new Map();
  let changed = false;

  for (const [chatId, list] of Object.entries(source)) {
    if (!chatId || !Array.isArray(list) || !list.length) continue;
    const raw = [];
    const lower = [];
    for (let i = 0; i < list.length; i += 1) {
      const value = typeof list[i] === 'string' ? list[i].trim() : '';
      if (!value) continue;
      raw.push(value);
      lower.push(value.toLowerCase());
    }
    if (!raw.length) continue;
    next.set(chatId, { raw, lower });
    if (!changed) {
      const prev = entriesByChatId.get(chatId);
      if (!prev || prev.raw.length !== raw.length || prev.raw.some((v, idx) => v !== raw[idx])) {
        changed = true;
      }
    }
  }
  if (!changed && next.size !== entriesByChatId.size) changed = true;

  entriesByChatId = next;
  if (changed) {
    revision += 1;
    notifyListeners();
  }
  return changed;
}

/**
 * Record a former title locally (e.g. when a chat is renamed live during the session)
 * so title-history search finds it immediately without waiting for a refresh.
 *
 * @param {string} chatId
 * @param {string} formerTitle
 * @returns {boolean}
 */
export function recordSidebarFormerTitle(chatId, formerTitle) {
  const id = typeof chatId === 'string' ? chatId.trim() : '';
  const title = typeof formerTitle === 'string' ? formerTitle.trim() : '';
  if (!id || !title) return false;
  const lowerTitle = title.toLowerCase();
  const existing = entriesByChatId.get(id);
  if (existing) {
    if (existing.raw.includes(title)) return false;
    entriesByChatId.set(id, {
      raw: [title, ...existing.raw],
      lower: [lowerTitle, ...existing.lower],
    });
  } else {
    entriesByChatId.set(id, { raw: [title], lower: [lowerTitle] });
  }
  revision += 1;
  notifyListeners();
  return true;
}

/**
 * Lazily fetch the compact title-history index if missing or stale.
 * Concurrent calls share one in-flight request.
 *
 * @param {() => Promise<{ ok?: boolean, titles?: Record<string, string[]> } | null>} fetchIndex
 * @param {{ force?: boolean, ttlMs?: number }} [options]
 * @returns {Promise<boolean>}
 */
export function ensureSidebarTitleHistoryIndex(fetchIndex, options = {}) {
  if (typeof fetchIndex !== 'function') return Promise.resolve(false);
  const ttlMs = Number.isFinite(Number(options.ttlMs)) ? Math.max(0, Number(options.ttlMs)) : DEFAULT_REFRESH_TTL_MS;
  const now = Date.now();
  if (!options.force && lastFetchedAt > 0 && (now - lastFetchedAt) < ttlMs) {
    return Promise.resolve(false);
  }
  if (inFlight) return inFlight;
  inFlight = Promise.resolve()
    .then(() => fetchIndex())
    .then((res) => {
      if (res && res.ok !== false && res.titles && typeof res.titles === 'object') {
        lastFetchedAt = Date.now();
        return replaceSidebarTitleHistoryIndex(res.titles);
      }
      return false;
    })
    .catch(() => false)
    .finally(() => { inFlight = null; });
  return inFlight;
}

/** Reset module state for unit tests. */
export function resetSidebarTitleHistoryIndexForTest() {
  entriesByChatId = new Map();
  revision = 0;
  lastFetchedAt = 0;
  inFlight = null;
  listeners.clear();
}
