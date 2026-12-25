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
 * @typedef {{ ready?: boolean, readyScope?: string, checkedAt?: number, catalog?: unknown, catalogAt?: number, catalogScope?: string, sdkStatus?: unknown }} PersistedHarnessEntry
 */

/** A managed account may expose a different catalog, including after a re-login. */
function catalogScope(profile) {
  return profile ? JSON.stringify([profile.credentialProfileId, profile.credentialProfileGeneration]) : '';
}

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

  // Decode the shared snapshot only once across all harnesses. Compare the raw
  // value on each read to pick up writes from other tabs.
  let lastRaw;
  let decoded;
  /** @returns {Record<string, PersistedHarnessEntry>} */
  function readAll() {
    if (!storage) return {};
    try {
      const raw = storage.getItem(NEW_CHAT_HARNESS_PERSIST_KEY) || '{}';
      if (raw === lastRaw) return decoded;
      const parsed = JSON.parse(raw);
      lastRaw = raw;
      return decoded = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  /** @param {Record<string, PersistedHarnessEntry>} all */
  function writeAll(all) {
    if (!storage) return;
    try {
      const raw = JSON.stringify(all);
      if (raw === lastRaw) return;
      storage.setItem(NEW_CHAT_HARNESS_PERSIST_KEY, raw);
      lastRaw = raw;
      decoded = all;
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
    const all = { ...readAll() };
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

  function fresh(entry, time) {
    return !!entry && entry.ready === true && Number.isFinite(entry.checkedAt)
      && time - entry.checkedAt < NEW_CHAT_HARNESS_FRESH_MS;
  }

  return {
    /** Read storage once for the entire dropdown's speculative queue. */
    freshHarnesses(profileFor = (_id) => null) {
      const time = now();
      return new Set(Object.entries(readAll()).filter(([id, entry]) =>
        fresh(entry, time) && (entry.readyScope || '') === catalogScope(profileFor(id))).map(([id]) => id));
    },

    /**
     * Snapshot usable for hydration, or null when missing/expired.
     * @param {string} harness
     * @param {object | null} [profile]
     * @returns {PersistedHarnessEntry | null}
     */
    read(harness, profile = null) {
      const entry = readAll()[harness];
      if (!entry || typeof entry !== 'object') return null;
      const t = now();
      const out = /** @type {PersistedHarnessEntry} */ ({});
      if ((entry.readyScope || '') === catalogScope(profile) && entry.ready === true && Number.isFinite(entry.checkedAt) && t - entry.checkedAt < NEW_CHAT_HARNESS_MAX_AGE_MS) {
        out.ready = true;
        out.checkedAt = entry.checkedAt;
        if (entry.sdkStatus) out.sdkStatus = entry.sdkStatus;
      }
      if ((entry.catalogScope || '') === catalogScope(profile)
        && entry.catalog && Number.isFinite(entry.catalogAt) && t - entry.catalogAt < NEW_CHAT_HARNESS_MAX_AGE_MS) {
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
    isFresh(harness, profile = null) {
      const entry = readAll()[harness];
      return fresh(entry, now()) && (entry.readyScope || '') === catalogScope(profile);
    },

    /**
     * Record a status result. A non-ready result drops the readiness so it is rechecked.
     * @param {string} harness
     * @param {boolean | null} ready
     * @param {unknown} [sdkStatus] raw SDK status payload (its models feed the picker)
     */
    writeReadiness(harness, ready, sdkStatus, profile = null) {
      patch(harness, (entry) => {
        if (ready === true) {
          entry.readyScope = catalogScope(profile);
          entry.ready = true;
          entry.checkedAt = now();
          if (sdkStatus !== undefined && fitsQuota(sdkStatus)) entry.sdkStatus = sdkStatus;
        } else {
          delete entry.readyScope;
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
     * @param {object | null} [profile]
     */
    writeCatalog(harness, catalog, profile = null) {
      if (!fitsQuota(catalog)) return;
      patch(harness, (entry) => {
        entry.catalogScope = catalogScope(profile);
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
        lastRaw = undefined;
        writeAll({});
        return;
      }
      patch(harness, () => null);
    },
  };
}
