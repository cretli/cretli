/**
 * Differences between two sanitized views. Platform independent.
 *
 * Privacy: an entry carries only the role, the sanitized label, the boolean
 * state flags and a sanitized name used for conditions. There is no field for a
 * value, a length or a digest, so a changed value cannot show up in a diff. A
 * changed element reports which fields changed and its current content only,
 * never the previous one.
 */

import { GUI_STATE_FLAGS } from './contract.js';

/** Elements listed per group; more are reported through `truncated`. */
export const GUI_DIFF_LIMIT = 50;

/**
 * Whitelists what may be kept and compared. `key` is the adapter's identity of
 * the element within one document or window and is never published.
 * @param {Array<{ key: string, role: string, label: string, state: Record<string, boolean>, name?: string }>} elements
 * @param {(text: string) => string} [redact] removes hidden values known to the caller
 */
export function viewEntries(elements, redact = (text) => text) {
  return elements.map(({ key, role, label, state, name }) => ({
    key: String(key),
    role,
    label: redact(label),
    name: redact(name || ''),
    state: Object.fromEntries(GUI_STATE_FLAGS.filter((flag) => typeof state?.[flag] === 'boolean').map((flag) => [flag, state[flag]])),
  }));
}

const content = (entry) => JSON.stringify([entry.role, entry.label, entry.state]);

/** Pairs unmatched entries with the same `id`, in document order. */
function pair(before, after, id, onPair) {
  const free = new Map();
  for (const [index, entry] of before.entries()) {
    if (!entry) continue;
    const at = id(entry);
    if (!free.has(at)) free.set(at, []);
    free.get(at).push(index);
  }
  for (const [index, entry] of after.entries()) {
    if (!entry) continue;
    const match = free.get(id(entry))?.shift();
    if (match === undefined) continue;
    onPair(before[match], entry, index);
    before[match] = null;
    after[index] = null;
  }
}

/**
 * @param {ReturnType<typeof viewEntries>} previous
 * @param {ReturnType<typeof viewEntries>} current
 * `index` in the result points into `current`.
 */
export function diffViews(previous, current) {
  const before = [...previous], after = [...current];
  const changed = [];
  pair(before, after, (entry) => JSON.stringify([entry.key, content(entry)]), () => {});
  // The same content at another place is a move, not a change.
  pair(before, after, content, () => {});
  pair(before, after, (entry) => entry.key, (old, entry, index) => {
    const fields = ['role', 'label', 'state'].filter((field) => JSON.stringify(old[field]) !== JSON.stringify(entry[field]));
    changed.push({ index, entry, fields });
  });
  return {
    added: after.flatMap((entry, index) => (entry ? [{ index, entry }] : [])),
    changed: changed.sort((a, b) => a.index - b.index),
    removed: before.filter(Boolean),
  };
}

/** Indexes (into the current view) of the listed elements that can get a ref. */
export function shownIndexes(diff) {
  return [...diff.added.slice(0, GUI_DIFF_LIMIT), ...diff.changed.slice(0, GUI_DIFF_LIMIT)].map((item) => item.index).sort((a, b) => a - b);
}

const publicElement = ({ role, label, state }) => ({ role, label, state });

/**
 * The published form of a diff.
 * @param {ReturnType<typeof diffViews>} diff
 * @param {(index: number) => string | undefined} [refOf] ref of a current element
 */
export function publicChanges(diff, refOf = () => undefined) {
  const withRef = ({ index, entry }) => {
    const id = refOf(index);
    return { ...(id ? { id } : {}), ...publicElement(entry) };
  };
  return {
    added: diff.added.slice(0, GUI_DIFF_LIMIT).map(withRef),
    changed: diff.changed.slice(0, GUI_DIFF_LIMIT).map((item) => ({ ...withRef(item), fields: item.fields })),
    removed: diff.removed.slice(0, GUI_DIFF_LIMIT).map(publicElement),
    truncated: [diff.added, diff.changed, diff.removed].some((group) => group.length > GUI_DIFF_LIMIT),
  };
}
