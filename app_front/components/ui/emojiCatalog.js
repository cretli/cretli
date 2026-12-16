/**
 * Lazy-loaded Unicode emoji catalog backed by `emojibase-data`.
 *
 * Kept out of the initial bundle via dynamic `import()` so the SPA and pre-auth
 * login bundles stay small; the JSON chunks are fetched only when the emoji
 * picker is actually opened. Search indexes both the active locale and English
 * labels/tags with diacritic folding (including Polish `ł`).
 */

/** @typedef {{ unicode: string, hexcode: string, label: string, group?: number, order?: number, tags?: string[] }} RawEmojiEntry */
/** @typedef {{ emoji: string, label: string, groupId: string, search: string, labelNorm: string }} EmojiItem */
/** @typedef {{ id: string, group: number, icon: string, emojis: EmojiItem[] }} EmojiCategory */
/** @typedef {{ categories: EmojiCategory[], all: EmojiItem[] }} EmojiCatalog */

/** Standard Unicode emoji categories in display order (excludes group 2 components). */
export const EMOJI_CATEGORY_DEFS = [
  { id: 'smileys', group: 0, icon: '😀' },
  { id: 'people', group: 1, icon: '👋' },
  { id: 'animals', group: 3, icon: '🐶' },
  { id: 'food', group: 4, icon: '🍎' },
  { id: 'travel', group: 5, icon: '✈️' },
  { id: 'activities', group: 6, icon: '⚽' },
  { id: 'objects', group: 7, icon: '💡' },
  { id: 'symbols', group: 8, icon: '❤️' },
  { id: 'flags', group: 9, icon: '🏁' },
];

const GROUP_ID_BY_NUM = new Map(EMOJI_CATEGORY_DEFS.map((def) => [def.group, def.id]));

/**
 * Normalizes text for case- and diacritic-insensitive matching (handles Polish `ł`).
 *
 * @param {string} value
 * @returns {string}
 */
export function normalizeEmojiSearch(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Builds categorized and searchable emoji data from `emojibase-data` compact rows.
 *
 * @param {RawEmojiEntry[]} enRows
 * @param {RawEmojiEntry[] | null} [localeRows]
 * @returns {EmojiCatalog}
 */
export function buildEmojiCatalog(enRows, localeRows = null) {
  /** @type {Map<string, RawEmojiEntry>} */
  const localeByHex = new Map();
  if (Array.isArray(localeRows)) {
    for (const row of localeRows) {
      if (row && row.hexcode) localeByHex.set(row.hexcode, row);
    }
  }

  /** @type {Map<string, EmojiItem[]>} */
  const buckets = new Map(EMOJI_CATEGORY_DEFS.map((def) => [def.id, []]));
  /** @type {EmojiItem[]} */
  const all = [];

  for (const en of Array.isArray(enRows) ? enRows : []) {
    if (!en || typeof en.unicode !== 'string' || !en.unicode) continue;
    const groupId = GROUP_ID_BY_NUM.get(/** @type {number} */ (en.group));
    if (!groupId) continue;

    const loc = localeByHex.get(en.hexcode);
    const label = (loc && loc.label) || en.label || en.unicode;
    const parts = [label];
    if (loc && Array.isArray(loc.tags)) parts.push(...loc.tags);
    if (en.label && en.label !== label) parts.push(en.label);
    if (Array.isArray(en.tags)) parts.push(...en.tags);

    const item = {
      emoji: en.unicode,
      label,
      groupId,
      labelNorm: normalizeEmojiSearch(label),
      search: normalizeEmojiSearch(parts.join(' ')),
    };
    buckets.get(groupId)?.push(item);
    all.push(item);
  }

  const categories = EMOJI_CATEGORY_DEFS.map((def) => ({
    id: def.id,
    group: def.group,
    icon: def.icon,
    emojis: buckets.get(def.id) || [],
  }));

  return { categories, all };
}

/**
 * Filters a built catalog by a user query. Matches every space-separated token
 * against the normalized label/tags (or direct emoji paste), ranking label prefix
 * matches ahead of substring/tag matches.
 *
 * @param {EmojiCatalog} catalog
 * @param {string} rawQuery
 * @returns {EmojiItem[]}
 */
export function searchEmojiCatalog(catalog, rawQuery) {
  const trimmed = String(rawQuery || '').trim();
  if (!trimmed) return [];
  const norm = normalizeEmojiSearch(trimmed);
  const tokens = norm ? norm.split(' ') : [];

  /** @type {EmojiItem[]} */
  const exact = [];
  /** @type {EmojiItem[]} */
  const labelPrefix = [];
  /** @type {EmojiItem[]} */
  const labelContains = [];
  /** @type {EmojiItem[]} */
  const tagMatches = [];

  for (const item of catalog.all) {
    if (item.emoji === trimmed) {
      exact.push(item);
      continue;
    }
    if (!tokens.length) continue;
    let matched = true;
    for (const token of tokens) {
      if (!item.search.includes(token)) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    if (item.labelNorm === norm) exact.push(item);
    else if (item.labelNorm.startsWith(norm)) labelPrefix.push(item);
    else if (item.labelNorm.includes(norm)) labelContains.push(item);
    else tagMatches.push(item);
  }

  return [...exact, ...labelPrefix, ...labelContains, ...tagMatches];
}

/** @type {Map<string, Promise<EmojiCatalog>>} */
const catalogCache = new Map();

/**
 * Dynamically loads and caches the full Unicode emoji catalog for `lang`.
 *
 * @param {string} [lang='en']
 * @returns {Promise<EmojiCatalog>}
 */
export function loadEmojiCatalog(lang = 'en') {
  const key = lang === 'pl' ? 'pl' : 'en';
  const cached = catalogCache.get(key);
  if (cached) return cached;

  const promise = (async () => {
    const enMod = await import(/* webpackChunkName: "emoji-data-en" */ 'emojibase-data/en/compact.json');
    const enRows = /** @type {RawEmojiEntry[]} */ (enMod.default || enMod);
    if (key === 'pl') {
      const plMod = await import(/* webpackChunkName: "emoji-data-pl" */ 'emojibase-data/pl/compact.json');
      const plRows = /** @type {RawEmojiEntry[]} */ (plMod.default || plMod);
      return buildEmojiCatalog(enRows, plRows);
    }
    return buildEmojiCatalog(enRows, null);
  })();

  // Evict rejected loads so a transient network hiccup can be retried.
  promise.catch(() => catalogCache.delete(key));
  catalogCache.set(key, promise);
  return promise;
}
