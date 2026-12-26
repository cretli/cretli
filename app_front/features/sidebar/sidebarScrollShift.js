/**
 * Deliberate scroll corrections inside the sidebar body. A render puts the scroll position
 * back after the rows are painted; a list that moved it in between, to keep a visible row
 * in place, reports the distance here so the render does not undo it.
 */

/** @type {WeakMap<object, number>} */
const shiftByBody = new WeakMap();

/** @param {object} body @param {number} distance */
export function addSidebarScrollShift(body, distance) {
  shiftByBody.set(body, readSidebarScrollShift(body) + distance);
}

/** Sum of all corrections so far. @param {object} body @returns {number} */
export function readSidebarScrollShift(body) {
  return shiftByBody.get(body) || 0;
}
