/**
 * One-handed reach for the sidebar lists on a phone: pulling down past the top
 * adds empty space above the first row and keeps it there after release, so the
 * row stays under the thumb. Pushing up removes the space before the list scrolls.
 */

/** Largest space, as a share of the list height. */
export const THUMB_REACH_RATIO = 0.55;

const BUSY_CLASSES = ['sidebar-swiping', 'sidebar-swipe-settling', 'sidebar-chat-drag-active', 'sidebar-workspace-drag-active'];

/**
 * Split a finger step between the space above the list and the list itself.
 *
 * @param {{ offset: number, scrollTop: number, deltaY: number, max: number }} step deltaY is positive downward
 * @returns {{ offset: number, scrollTop: number }}
 */
export function applyThumbReachDelta({ offset, scrollTop, deltaY, max }) {
  if (deltaY >= 0) {
    const scrolled = Math.min(scrollTop, deltaY);
    const room = Math.max(0, max - offset);
    return { offset: offset + Math.min(deltaY - scrolled, room), scrollTop: scrollTop - scrolled };
  }
  const lifted = Math.min(offset, -deltaY);
  return { offset: offset - lifted, scrollTop: scrollTop - deltaY - lifted };
}

/** @param {HTMLElement | null | undefined} scroller */
export function initSidebarThumbReach(scroller) {
  if (!scroller) return;
  let offset = 0;
  /** @type {null | { x: number, y: number, pulling: boolean }} */
  let touch = null;
  scroller.classList.add('has-thumb-reach');

  /** @param {TouchEvent} ev */
  function canPull(ev, deltaX, deltaY) {
    if (!ev.cancelable || Math.abs(deltaY) <= Math.abs(deltaX)) return false;
    if (!window.matchMedia('(max-width: 768px)').matches) return false;
    if (BUSY_CLASSES.some((name) => document.body.classList.contains(name))) return false;
    if (deltaY < 0) return offset > 0;
    // A scrolled list nested in a row finishes its own scroll first.
    for (let node = /** @type {Element | null} */ (ev.target); node; node = node.parentElement) {
      if (node.scrollTop > 0) return false;
      if (node === scroller) break;
    }
    return true;
  }

  scroller.addEventListener('touchstart', (ev) => {
    touch = ev.touches.length === 1
      ? { x: ev.touches[0].clientX, y: ev.touches[0].clientY, pulling: false }
      : null;
  }, { passive: true });

  scroller.addEventListener('touchmove', (ev) => {
    if (!touch) return;
    const { clientX, clientY } = ev.touches[0];
    const deltaY = clientY - touch.y;
    if (!touch.pulling) {
      // The first move decides: once native scrolling starts it cannot be taken back.
      if (!canPull(ev, clientX - touch.x, deltaY)) { touch = null; return; }
      touch.pulling = true;
    }
    touch.y = clientY;
    ev.preventDefault();
    const max = scroller.clientHeight * THUMB_REACH_RATIO;
    const { scrollTop } = scroller;
    const next = applyThumbReachDelta({ offset: Math.min(offset, max), scrollTop, deltaY, max });
    offset = next.offset;
    scroller.style.setProperty('--sidebar-thumb-reach', `${offset}px`);
    if (next.scrollTop !== scrollTop) scroller.scrollTop = next.scrollTop;
  }, { passive: false });

  for (const type of ['touchend', 'touchcancel']) scroller.addEventListener(type, () => { touch = null; });
}
