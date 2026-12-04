/**
 * Day separators ("Today", "Yesterday", a date) between root chats of a
 * date-sorted sidebar list. The separator follows the same timestamp the list
 * is sorted by, so it never contradicts the order.
 */

import { computeEffectiveUpdatedMsById } from './sidebarListSort.js';
import { chatOpenedMs } from './sidebarOpenedOrder.js';

/** Sort modes whose order is chronological and therefore gets day separators. */
const DATED_SORT_MODES = new Set(['opened', 'created', 'updated']);

/** Bucket of favorites floated to the top by "favorites first". */
export const FAVORITES_BUCKET = 'fav';

/**
 * @param {string} mode
 * @returns {boolean}
 */
export function sortModeHasDateSeparators(mode) {
  return DATED_SORT_MODES.has(String(mode || ''));
}

/** @param {unknown} value */
function parseMs(value) {
  const ms = typeof value === 'string' && value ? Date.parse(value) : 0;
  return Number.isFinite(ms) ? ms : 0;
}

/**
 * Local calendar day of a timestamp, `YYYY-MM-DD`; empty for a missing time.
 *
 * @param {number} ms
 * @returns {string}
 */
export function localDayKey(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/**
 * Build the per-chat timestamp reader the given sort mode orders by.
 *
 * @param {string} mode
 * @param {any[]} chats every chat of the list (the "updated" mode bumps a root by its subchats)
 * @returns {(chat: any) => number}
 */
export function createSortTimeReader(mode, chats) {
  if (mode === 'opened') {
    return (chat) => Math.max(chatOpenedMs(chat), parseMs(chat?.createdAt));
  }
  if (mode === 'updated') {
    const effective = computeEffectiveUpdatedMsById(Array.isArray(chats) ? chats : []);
    return (chat) => effective.get(chat?.id) ?? Math.max(parseMs(chat?.updatedAt), parseMs(chat?.createdAt));
  }
  return (chat) => parseMs(chat?.createdAt);
}

/**
 * Day bucket of every root item that starts a new day group. Child rows and
 * subchat groups follow their root and never get a separator.
 *
 * @param {any[]} items flattened list items (`{ chat, level, isGroup }`)
 * @param {{
 *   readTime: (chat: any) => number,
 *   isFavoriteFirst?: (chat: any) => boolean,
 * }} options
 * @returns {Map<number, string>} item index → bucket (`YYYY-MM-DD`, `fav`, or `''` for no date)
 */
export function planDateSeparators(items, { readTime, isFavoriteFirst = () => false }) {
  /** @type {Map<number, string>} */
  const plan = new Map();
  if (!Array.isArray(items)) return plan;
  let previous = null;
  items.forEach((item, index) => {
    if (!item || item.isGroup || !item.chat?.id || (Number(item.level) || 0) > 0) return;
    const bucket = isFavoriteFirst(item.chat) ? FAVORITES_BUCKET : localDayKey(readTime(item.chat));
    if (bucket === previous) return;
    previous = bucket;
    plan.set(index, bucket);
  });
  return plan;
}

/**
 * Human label of a day bucket relative to `now`.
 *
 * @param {string} bucket
 * @param {{ now?: number, lang?: string, t: (key: string, params?: Record<string, unknown>) => string }} options
 * @returns {string}
 */
export function formatDateSeparatorLabel(bucket, { now = Date.now(), lang = 'en', t }) {
  if (bucket === FAVORITES_BUCKET) return t('sidebar.dateSeparatorFavorites');
  if (!bucket) return '—';
  const today = localDayKey(now);
  if (bucket === today) return t('sidebar.dateSeparatorToday');
  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  if (bucket === localDayKey(yesterdayDate.getTime())) return t('sidebar.dateSeparatorYesterday');
  const [y, m, d] = bucket.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  const ageDays = Math.round((new Date(now).setHours(0, 0, 0, 0) - date.getTime()) / 86_400_000);
  /** @type {Intl.DateTimeFormatOptions} */
  const format = ageDays >= 0 && ageDays < 7
    ? { weekday: 'long', day: 'numeric', month: 'long' }
    : (y === new Date(now).getFullYear()
      ? { day: 'numeric', month: 'long' }
      : { day: 'numeric', month: 'long', year: 'numeric' });
  try {
    const label = new Intl.DateTimeFormat(lang || undefined, format).format(date);
    return label.charAt(0).toLocaleUpperCase(lang || undefined) + label.slice(1);
  } catch (_) {
    return bucket;
  }
}
