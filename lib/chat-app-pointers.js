/**
 * What a chat message sent from the phone bubble points at: the app, its view and the element
 * under an arrow, pin or frame on the screenshot. Pure and synchronous.
 *
 * The phone resolves the element; here the input is only bounded. An invalid pointer is dropped
 * and never refuses the message it came with.
 */

/** Pointers accepted with one message. */
export const MAX_MESSAGE_POINTERS = 10;
/** Distinct pointers kept per chat, the latest ones. */
export const MAX_CHAT_POINTERS = 20;
const MAX_LABEL = 100;

/** Accepted text fields and their length limits; anything else is dropped. */
const TEXT_LIMITS = Object.freeze({
  package: 200,
  version: 120,
  site: 200,
  view: 80,
  label: 80,
  resourceId: 160,
  role: 40,
  context: 80,
});
const MARKS = new Set(['arrow', 'pin', 'rectangle', 'select']);

/**
 * One line of at most `limit` UTF-16 units, never ending in half of a surrogate pair.
 *
 * @param {unknown} value
 * @param {number} limit
 */
function line(value, limit) {
  if (typeof value !== 'string') return '';
  // Bounded before the regular expressions run over it.
  return value.slice(0, limit * 4)
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
    .slice(0, limit)
    .replace(/[\ud800-\udbff]$/, '')
    .trim();
}

/**
 * @param {unknown} input
 * @returns {Record<string, any>[]}
 */
export function normalizeAppPointers(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const raw of input.slice(0, MAX_MESSAGE_POINTERS)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    /** @type {Record<string, any>} */
    const pointer = {};
    for (const [field, limit] of Object.entries(TEXT_LIMITS)) {
      const text = line(raw[field], limit);
      if (text) pointer[field] = text;
    }
    // The app alone says nothing about a place in it.
    if (!pointer.view && !pointer.label && !pointer.resourceId && !pointer.context) continue;
    if (MARKS.has(raw.mark)) pointer.mark = raw.mark;
    if (Number.isInteger(raw.image) && raw.image >= 1 && raw.image <= 100) pointer.image = raw.image;
    out.push(pointer);
  }
  return out;
}

/** The same place, whatever build it was seen in and however it was marked. */
function placeOf(pointer) {
  return JSON.stringify(['package', 'site', 'view', 'label', 'resourceId', 'context'].map((key) => pointer[key] || ''));
}

/**
 * Adds the pointers of one message. Repeating the same message changes nothing.
 *
 * @param {unknown} existing Pointers stored in the chat, the latest first.
 * @param {Record<string, any>[]} added Normalized pointers.
 * @param {string} at ISO time of the message.
 * @returns {Record<string, any>[]}
 */
export function mergeAppPointers(existing, added, at) {
  const all = [
    ...added.map((pointer) => ({ ...pointer, at })),
    ...(Array.isArray(existing) ? existing.filter((item) => item && typeof item === 'object') : []),
  ];
  // Stable: pointers of one message keep their order.
  all.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  const seen = new Set();
  return all.filter((pointer) => {
    const place = placeOf(pointer);
    if (seen.has(place)) return false;
    seen.add(place);
    return true;
  }).slice(0, MAX_CHAT_POINTERS);
}

/**
 * Short text for chat lists: the view and the element of the latest pointer.
 *
 * @param {unknown} pointers
 */
export function appPointerLabel(pointers) {
  const latest = Array.isArray(pointers) ? pointers[0] : null;
  if (!latest) return '';
  const element = latest.label || latest.context || latest.resourceId || '';
  return line([latest.view, element].filter((part, index, all) => part && all.indexOf(part) === index).join(' · '), MAX_LABEL);
}
