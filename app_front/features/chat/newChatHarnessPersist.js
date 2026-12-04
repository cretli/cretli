/**
 * Persisted new-chat harness snapshot (stale-while-revalidate).
 *
 * The in-memory readiness/catalog caches are lost on every page reload, which on a phone PWA
 * happens often, so the new-chat modal used to open with an empty model picker and wait for every
 * status/catalog request. This store keeps the last successful result per harness in
 * localStorage so the modal can render it immediately and refresh in the background.
 *
 * Only positive results are persisted: a stale "not ready" must never disable Create after the
 * user fixed the configuration elsewhere. Failures are always rechecked.
 */

export const NEW_CHAT_HARNESS_PERSIST_KEY = 'cretli-new-chat-harness-cache-v1';
/** A persisted snapshot younger than this skips the status re-check on modal open. */
export const NEW_CHAT_HARNESS_FRESH_MS = 5 * 60 * 1000;
/** Older snapshots are ignored entirely (model ids and settings drift). */
export const NEW_CHAT_HARNESS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** Catalog payloads above this serialized size are not persisted (localStorage quota). */
export const NEW_CHAT_HARNESS_MAX_ENTRY_CHARS = 400_000;

/**
 * @typedef {{ ready?: boolean, checkedAt?: number, catalog?: unknown, catalogAt?: number, sdkStatus?: unknown }} PersistedHarnessEntry
 */

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * @param {{ storage?: Storage | null, now?: () => number }} [options]
 */
export function createNewChatHarnessPersist(options = {}) {
  const storage = options.storage === undefined ? defaultStorage() : options.storage;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();

  /** @returns {Record<string, PersistedHarnessEntry>} */
  function readAll() {
    if (!storage) return {};
    try {
      const parsed = JSON.parse(storage.getItem(NEW_CHAT_HARNESS_PERSIST_KEY) || '{}');
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  /** @param {Record<string, PersistedHarnessEntry>} all */
  function writeAll(all) {
    if (!storage) return;
    try {
      storage.setItem(NEW_CHAT_HARNESS_PERSIST_KEY, JSON.stringify(all));
    } catch {
      // Quota exceeded or storage disabled: the cache is an optimisation only.
    }
  }

  /**
   * @param {string} harness
   * @param {(entry: PersistedHarnessEntry) => PersistedHarnessEntry | null} update
   */
  function patch(harness, update) {
    if (!harness) return;
    const all = readAll();
    const next = update({ ...(all[harness] || {}) });
    if (next && Object.keys(next).length) all[harness] = next;
    else delete all[harness];
    writeAll(all);
  }

  /** @param {unknown} value */
  function fitsQuota(value) {
    try {
      return JSON.stringify(value).length <= NEW_CHAT_HARNESS_MAX_ENTRY_CHARS;
    } catch {
      return false;
    }
  }

  return {
    /**
     * Snapshot usable for hydration, or null when missing/expired.
     * @param {string} harness
     * @returns {PersistedHarnessEntry | null}
     */
    read(harness) {
      const entry = readAll()[harness];
      if (!entry || typeof entry !== 'object') return null;
      const t = now();
      const out = /** @type {PersistedHarnessEntry} */ ({});
      if (entry.ready === true && Number.isFinite(entry.checkedAt) && t - entry.checkedAt < NEW_CHAT_HARNESS_MAX_AGE_MS) {
        out.ready = true;
        out.checkedAt = entry.checkedAt;
        if (entry.sdkStatus) out.sdkStatus = entry.sdkStatus;
      }
      if (entry.catalog && Number.isFinite(entry.catalogAt) && t - entry.catalogAt < NEW_CHAT_HARNESS_MAX_AGE_MS) {
        out.catalog = entry.catalog;
        out.catalogAt = entry.catalogAt;
      }
      return Object.keys(out).length ? out : null;
    },

    /** @returns {string[]} */
    harnesses() {
      return Object.keys(readAll());
    },

    /**
     * Whether the harness was confirmed ready recently enough to skip a re-check.
     * @param {string} harness
     */
    isFresh(harness) {
      const entry = readAll()[harness];
      return !!entry && entry.ready === true && Number.isFinite(entry.checkedAt)
        && now() - entry.checkedAt < NEW_CHAT_HARNESS_FRESH_MS;
    },

    /**
     * Record a status result. A non-ready result drops the readiness so it is rechecked.
     * @param {string} harness
     * @param {boolean | null} ready
     * @param {unknown} [sdkStatus] raw SDK status payload (its models feed the picker)
     */
    writeReadiness(harness, ready, sdkStatus) {
      patch(harness, (entry) => {
        if (ready === true) {
          entry.ready = true;
          entry.checkedAt = now();
          if (sdkStatus !== undefined && fitsQuota(sdkStatus)) entry.sdkStatus = sdkStatus;
        } else {
          delete entry.ready;
          delete entry.checkedAt;
          delete entry.sdkStatus;
        }
        return entry;
      });
    },

    /**
     * @param {string} harness
     * @param {unknown} catalog successful `GET …/models` payload
     */
    writeCatalog(harness, catalog) {
      if (!fitsQuota(catalog)) return;
      patch(harness, (entry) => {
        entry.catalog = catalog;
        entry.catalogAt = now();
        return entry;
      });
    },

    /**
     * Forget a harness (credentials/models changed) or everything.
     * @param {string} [harness]
     */
    clear(harness) {
      if (!harness) {
        writeAll({});
        return;
      }
      patch(harness, () => null);
    },
  };
}
