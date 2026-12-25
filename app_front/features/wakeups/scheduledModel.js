/** Pure helpers of the Scheduled view (no DOM, no fetch). */

const PENDING = ['armed', 'resuming'];
/** Finished rows shown in the folded history. */
export const SCHEDULED_HISTORY_LIMIT = 30;

/**
 * Pending rows by nearest time (condition-only rows last), finished rows newest first.
 *
 * @param {Array<Record<string, any>>} items
 * @returns {{ pending: Array<Record<string, any>>, history: Array<Record<string, any>> }}
 */
export function splitScheduled(items) {
  const rows = Array.isArray(items) ? items : [];
  const time = (value, missing) => {
    const ms = Date.parse(String(value || ''));
    return Number.isFinite(ms) ? ms : missing;
  };
  return {
    pending: rows.filter((row) => PENDING.includes(row.state))
      .sort((a, b) => time(a.dueAt, Number.MAX_SAFE_INTEGER) - time(b.dueAt, Number.MAX_SAFE_INTEGER)),
    history: rows.filter((row) => !PENDING.includes(row.state))
      .sort((a, b) => time(b.updatedAt, 0) - time(a.updatedAt, 0))
      .slice(0, SCHEDULED_HISTORY_LIMIT),
  };
}

/**
 * Reason a pending row cannot run as things stand, or an empty string.
 *
 * @param {Record<string, any>} row
 * @returns {'' | 'archived' | 'missing'}
 */
export function scheduledProblem(row) {
  if (row.actionType !== 'resume_chat') return '';
  if (row.chatMissing) return 'missing';
  return row.chatArchived ? 'archived' : '';
}

/**
 * @param {string} iso
 * @returns {string} value of a `datetime-local` field in the browser's time zone
 */
export function toLocalInputValue(iso) {
  const date = new Date(iso || NaN);
  if (!Number.isFinite(date.getTime())) return '';
  const two = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}

/**
 * @param {string} value `datetime-local` value
 * @returns {string} ISO timestamp, or an empty string
 */
export function fromLocalInputValue(value) {
  const date = new Date(value || NaN);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}

/** @param {Date} date @param {number} days @param {number} [hour] */
const shifted = (date, days, hour = 0) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days, hour);

/**
 * Pending rows grouped by local calendar day, in the given order.
 * Rows without a time share one last group (`date: null`).
 *
 * @param {Array<Record<string, any>>} rows sorted by time
 * @param {number} [now]
 * @returns {Array<{ key: string, date: Date | null, days: number, rows: Array<Record<string, any>> }>}
 */
export function groupScheduledByDay(rows, now = Date.now()) {
  const groups = new Map();
  const today = shifted(new Date(now), 0).getTime();
  for (const row of rows) {
    const at = new Date(row.dueAt || NaN);
    const date = Number.isFinite(at.getTime()) ? shifted(at, 0) : null;
    const key = date ? toLocalInputValue(date.toISOString()).slice(0, 10) : 'condition';
    // Rounded because a day with a clock change has 23 or 25 hours.
    const days = date ? Math.round((date.getTime() - today) / 86_400_000) : 0;
    if (!groups.has(key)) groups.set(key, { key, date, days, rows: [] });
    groups.get(key).rows.push(row);
  }
  return [...groups.values()];
}

/**
 * Quick choices of the change-time dialog. The evening one disappears once it is too late for it.
 *
 * @param {number} [now]
 * @returns {Array<{ id: 'hour' | 'evening' | 'tomorrow' | 'week', at: string }>}
 */
export function scheduledPresets(now = Date.now()) {
  const date = new Date(now);
  const evening = shifted(date, 0, 19);
  return [
    { id: 'hour', at: new Date(now + 3_600_000).toISOString() },
    ...(evening.getTime() - now > 3_600_000 ? [{ id: /** @type {const} */ ('evening'), at: evening.toISOString() }] : []),
    { id: 'tomorrow', at: shifted(date, 1, 9).toISOString() },
    { id: 'week', at: shifted(date, 7, 9).toISOString() },
  ];
}
