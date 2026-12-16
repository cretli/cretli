/**
 * Per-day view of archived chats for the date-grouped sidebar list.
 *
 * The archive is far too large to ship to the browser, so the server counts it
 * by calendar day (in the client's time zone) and returns the rows of one day
 * only when the user unfolds it. Only top-level chats take part: subchats stay
 * reachable through their parent and through search.
 */

export const ARCHIVE_DAY_ROW_LIMIT = 100;

const AUTOMATIC_TITLE_RE = /^\s*\[(Watcher|Scout|Todo plan)\]/i;
const AUTOMATIC_PURPOSES = new Set(['watcher-orchestrator', 'scout']);

/** @param {unknown} value */
function parseMs(value) {
  const ms = typeof value === 'string' && value ? Date.parse(value) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Timestamp the sidebar sorts by in the given mode.
 *
 * @param {any} chat
 * @param {'updated' | 'created'} field
 */
function sortMs(chat, field) {
  if (field === 'created') return parseMs(chat.createdAt);
  return Math.max(
    parseMs(chat.updatedAt),
    parseMs(chat.lastPromptAt),
    parseMs(chat.lastFinishedAt),
    parseMs(chat.createdAt),
  );
}

/** @param {string} timeZone */
function dayFormatter(timeZone) {
  const options = /** @type {const} */ ({ year: 'numeric', month: '2-digit', day: '2-digit' });
  try {
    return new Intl.DateTimeFormat('en-CA', { ...options, timeZone: timeZone || undefined });
  } catch (_) {
    return new Intl.DateTimeFormat('en-CA', options);
  }
}

/**
 * @param {any} chat
 * @param {{ hideAutomatic: boolean, onlyManual: boolean }} filters
 */
function isListedArchivedChat(chat, { hideAutomatic, onlyManual }) {
  if (!chat?.id || !String(chat.archivedAt || '').trim()) return false;
  if (String(chat.forkParentChatId || '').trim()) return false;
  if (chat.watcherPinned === true || chat.operatorChat === true) return false;
  if (!hideAutomatic && !onlyManual) return true;
  if (AUTOMATIC_PURPOSES.has(String(chat.pickPurpose || '').trim())) return false;
  if (chat.todoPlanCoordinator === true || AUTOMATIC_TITLE_RE.test(String(chat.title || ''))) return false;
  return !(onlyManual && String(chat.todoId || '').trim());
}

/**
 * @param {any[]} chats whole chat index
 * @param {{
 *   field?: string, timeZone?: string, day?: string,
 *   hideAutomatic?: boolean, onlyManual?: boolean, limit?: number,
 * }} [query]
 * @returns {{ days?: Record<string, number>, rows?: any[], total?: number }}
 *   `days` counts, or the newest `rows` of `day` when one is asked for
 */
export function selectArchiveDays(chats, query = {}) {
  const field = query.field === 'created' ? 'created' : 'updated';
  const filters = { hideAutomatic: query.hideAutomatic === true, onlyManual: query.onlyManual === true };
  const format = dayFormatter(String(query.timeZone || ''));
  const wanted = String(query.day || '');
  /** @type {Record<string, number>} */
  const days = {};
  /** @type {{ chat: any, ms: number }[]} */
  const matches = [];
  for (const chat of Array.isArray(chats) ? chats : []) {
    if (!isListedArchivedChat(chat, filters)) continue;
    const ms = sortMs(chat, field);
    if (ms <= 0) continue;
    const day = format.format(ms);
    if (!wanted) days[day] = (days[day] || 0) + 1;
    else if (day === wanted) matches.push({ chat, ms });
  }
  if (!wanted) return { days };
  matches.sort((a, b) => b.ms - a.ms);
  return {
    rows: matches.slice(0, query.limit || ARCHIVE_DAY_ROW_LIMIT).map((entry) => entry.chat),
    total: matches.length,
  };
}
