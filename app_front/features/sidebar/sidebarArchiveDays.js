/**
 * "Archived (n)" rows under the day separators of the flat chat list: the
 * client cache of per-day archive counts, the unfolded days, and the merge of
 * those rows into the list entries.
 */

import { FAVORITES_BUCKET } from './sidebarDateSeparators.js';

/**
 * @param {{
 *   fetchDays: (params: Record<string, string>) => Promise<any>,
 *   adoptRows: (rows: any[]) => void,
 *   onChange: () => void,
 * }} deps
 */
export function createArchiveDaysStore(deps) {
  /** @type {Record<string, number>} */
  let days = {};
  let queryKey = '';
  let requestKey = '';
  let revision = 0;
  /** @type {Set<string>} */
  const open = new Set();
  /** @type {Map<string, { ids: string[], total: number }>} */
  const loaded = new Map();

  function changed() {
    revision += 1;
    deps.onChange();
  }

  /** @param {string} day @param {Record<string, string>} params @param {string} key */
  async function loadDay(day, params, key) {
    const data = await deps.fetchDays({ ...params, day }).catch(() => null);
    if (key !== requestKey || !data?.ok || !Array.isArray(data.chats)) return;
    deps.adoptRows(data.chats);
    loaded.set(day, { ids: data.chats.map((chat) => chat.id), total: Number(data.total) || data.chats.length });
    changed();
  }

  /** @type {Record<string, string>} */
  let lastParams = {};

  /**
   * Make the cache match the current query; `token` changes whenever the
   * archive itself does. Stale counts stay visible while the reload runs.
   *
   * @param {Record<string, string>} params
   * @param {string} token
   */
  function sync(params, token) {
    const nextQuery = JSON.stringify(params);
    const nextRequest = nextQuery + '#' + token;
    if (nextRequest === requestKey) return;
    if (nextQuery !== queryKey) {
      days = {};
      loaded.clear();
      queryKey = nextQuery;
    }
    requestKey = nextRequest;
    lastParams = params;
    void deps.fetchDays(params).then((data) => {
      if (nextRequest !== requestKey || !data?.ok || !data.days) return;
      days = data.days;
      changed();
    }).catch(() => {});
    for (const day of open) void loadDay(day, params, nextRequest);
  }

  /** @param {string} day */
  function toggle(day) {
    if (open.has(day)) open.delete(day);
    else {
      open.add(day);
      void loadDay(day, lastParams, requestKey);
    }
    changed();
  }

  return {
    sync,
    toggle,
    getDays: () => days,
    getRevision: () => revision,
    isOpen: (/** @type {string} */ day) => open.has(day),
    getLoaded: (/** @type {string} */ day) => loaded.get(day) || null,
  };
}

/**
 * Put each archived day at the end of its day group, adding a separator for a
 * day that holds archived chats only. Days older than the oldest visible chat
 * are left out, so the list does not grow a tail of empty history.
 *
 * @param {any[]} entries list entries; separators carry `bucket`
 * @param {string[]} days days with archived chats
 * @param {{
 *   buildSeparator: (day: string) => any,
 *   buildDay: (day: string) => any[],
 * }} options
 * @returns {any[]}
 */
export function mergeArchiveDayEntries(entries, days, { buildSeparator, buildDay }) {
  const isDay = (/** @type {any} */ entry) => entry?.kind === 'date-separator'
    && Boolean(entry.bucket) && entry.bucket !== FAVORITES_BUCKET;
  const visible = entries.filter(isDay).map((entry) => String(entry.bucket)).sort();
  if (!visible.length) return entries;
  const oldest = visible[0];
  const pending = days.filter((day) => day >= oldest).sort().reverse();
  /** @type {any[]} */
  const out = [];
  /** Day group currently being copied. */
  let current = '';
  const closeGroup = () => {
    if (current && pending.includes(current)) {
      pending.splice(pending.indexOf(current), 1);
      out.push(...buildDay(current));
    }
    current = '';
  };
  const addArchiveOnly = (/** @type {(day: string) => boolean} */ wanted) => {
    while (pending.length && wanted(pending[0])) {
      const day = /** @type {string} */ (pending.shift());
      out.push(buildSeparator(day), ...buildDay(day));
    }
  };
  for (const entry of entries) {
    if (entry?.kind === 'date-separator' || entry?.kind === 'more') {
      closeGroup();
      if (isDay(entry)) {
        addArchiveOnly((day) => day > entry.bucket);
        current = String(entry.bucket);
      }
    }
    out.push(entry);
  }
  closeGroup();
  addArchiveOnly(() => true);
  return out;
}
