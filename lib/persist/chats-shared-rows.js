/**
 * Links a private copy of the chat list (`loadChats`) to the shared, read-only list it was made from.
 *
 * Every row of a copy is a copy-on-write proxy, so walking a copy of ~20k chats is several times slower than walking
 * the shared rows, and each copy is a new array that no per-list memo recognises. A reader that only needs what the
 * store holds (the synchronous row indexes) looks up the shared list here instead.
 */

/** @type {WeakMap<object, Record<string, any>[]>} */
const sharedLists = new WeakMap();

/** @param {Record<string, any>[]} copy @param {Record<string, any>[]} shared */
export function linkSharedChatRows(copy, shared) {
  sharedLists.set(copy, shared);
}

/** @param {object} list @returns {Record<string, any>[] | null} null when `list` is not a fresh copy of the store */
export function sharedChatRowsOf(list) {
  return sharedLists.get(list) || null;
}
