/**
 * Fast case-insensitive substring matching for the sidebar chat filter,
 * covering current title, workspace name, and optional historical titles.
 */

/**
 * Normalize a sidebar search query once before filtering a list of chats.
 * @param {string | null | undefined} query
 * @returns {string}
 */
export function normalizeSidebarSearchNeedle(query) {
  return String(query || '').trim().toLowerCase();
}

/**
 * Case-insensitive substring match for the sidebar chat filter.
 *
 * @param {string} query
 * @param {{
 *   title?: string,
 *   workspaceName?: string,
 *   titleHistory?: string[],
 *   titleHistoryLower?: string[],
 * }} item
 * @param {string} [preNormalizedNeedle]
 * @returns {boolean}
 */
export function matchesSidebarSearch(query, item, preNormalizedNeedle) {
  const needle = preNormalizedNeedle !== undefined ? preNormalizedNeedle : normalizeSidebarSearchNeedle(query);
  if (!needle) return true;
  const title = String(item?.title || '').toLowerCase();
  if (title.includes(needle)) return true;
  const workspaceName = String(item?.workspaceName || '').toLowerCase();
  if (workspaceName.includes(needle)) return true;
  const lowerHistory = item?.titleHistoryLower;
  if (Array.isArray(lowerHistory) && lowerHistory.length) {
    for (let i = 0; i < lowerHistory.length; i += 1) {
      if (lowerHistory[i].includes(needle)) return true;
    }
    return false;
  }
  const history = item?.titleHistory;
  if (Array.isArray(history) && history.length) {
    for (let i = 0; i < history.length; i += 1) {
      const entry = /** @type {string | { title?: unknown } | null | undefined} */ (history[i]);
      const text = typeof entry === 'string' ? entry : (typeof entry?.title === 'string' ? entry.title : '');
      if (text && text.toLowerCase().includes(needle)) return true;
    }
  }
  return false;
}

/**
 * Return the most recent historical title that matched `query` when neither the
 * current title nor workspace name already matched (so the row can show why it
 * appeared in search results). Returns '' for direct matches or empty queries.
 *
 * @param {string} query
 * @param {{
 *   title?: string,
 *   workspaceName?: string,
 *   titleHistory?: string[],
 *   titleHistoryLower?: string[],
 * }} item
 * @param {string} [preNormalizedNeedle]
 * @returns {string}
 */
export function findMatchedSidebarTitleHistory(query, item, preNormalizedNeedle) {
  const needle = preNormalizedNeedle !== undefined ? preNormalizedNeedle : normalizeSidebarSearchNeedle(query);
  if (!needle) return '';
  const currentTitle = String(item?.title || '');
  const currentLower = currentTitle.toLowerCase();
  if (currentLower.includes(needle)) return '';
  const workspaceName = String(item?.workspaceName || '').toLowerCase();
  if (workspaceName.includes(needle)) return '';
  const rawHistory = item?.titleHistory;
  if (!Array.isArray(rawHistory) || !rawHistory.length) return '';
  const lowerHistory = Array.isArray(item?.titleHistoryLower) ? item.titleHistoryLower : null;
  for (let i = 0; i < rawHistory.length; i += 1) {
    const raw = typeof rawHistory[i] === 'string' ? rawHistory[i].trim() : '';
    if (!raw) continue;
    const low = lowerHistory && i < lowerHistory.length ? lowerHistory[i] : raw.toLowerCase();
    if (low === currentLower) continue;
    if (low.includes(needle)) return raw;
  }
  return '';
}

/**
 * Escape `text` and wrap the first case-insensitive occurrence of `query` in a
 * `<mark class="sidebar-search-mark">` tag.
 *
 * @param {string} text
 * @param {string} query
 * @param {(value: string) => string} escapeHtml
 * @returns {string}
 */
export function highlightSidebarSearchMatchHtml(text, query, escapeHtml) {
  const raw = String(text || '');
  const escape = typeof escapeHtml === 'function' ? escapeHtml : (v) => String(v ?? '');
  const needle = normalizeSidebarSearchNeedle(query);
  if (!needle || !raw) return escape(raw);
  const idx = raw.toLowerCase().indexOf(needle);
  if (idx < 0) return escape(raw);
  const end = idx + needle.length;
  return (
    escape(raw.slice(0, idx))
    + '<mark class="sidebar-search-mark">'
    + escape(raw.slice(idx, end))
    + '</mark>'
    + escape(raw.slice(end))
  );
}
