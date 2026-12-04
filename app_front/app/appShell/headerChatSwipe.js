import { haptic } from '../../lib/haptics.js';

/** Match the short vertical steps on the sidebar's workspace icon. */
export const HEADER_CHAT_STEP_PX = 14;

/**
 * Browse a snapshot of the sidebar order while dragging the header title.
 * Opening a chat can reorder the flat list, so a gesture owns its own cursor.
 * @param {HTMLElement} element
 * @param {{ getChatIds: () => string[], getActiveChatId: () => string, selectChat: (id: string) => void }} deps
 */
export function bindHeaderChatSwipe(element, { getChatIds, getActiveChatId, selectChat }) {
  let drag = null;
  let suppressUntil = 0;
  element.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    suppressUntil = 0;
    const ids = [...new Set(getChatIds())];
    const index = ids.indexOf(getActiveChatId());
    if (index < 0 || ids.length < 2) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, lastY: event.clientY, ids, index, active: false };
    element.setPointerCapture(event.pointerId);
  });
  element.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    if (!drag.active) {
      const dx = Math.abs(event.clientX - drag.x);
      const dy = Math.abs(event.clientY - drag.y);
      if (Math.max(dx, dy) < 8) return;
      if (dx >= dy) { finish(event); return; }
      drag.active = true;
      element.classList.add('is-chat-swiping');
    }
    event.preventDefault();
    let delta = event.clientY - drag.lastY;
    while (Math.abs(delta) >= HEADER_CHAT_STEP_PX) {
      const direction = delta < 0 ? 1 : -1;
      const next = drag.index + direction;
      if (next < 0 || next >= drag.ids.length) { drag.lastY = event.clientY; break; }
      drag.index = next;
      drag.lastY -= direction * HEADER_CHAT_STEP_PX;
      selectChat(drag.ids[next]);
      haptic('tick');
      delta = event.clientY - drag.lastY;
    }
  });
  function finish(event) {
    if (event.type === 'lostpointercapture' && event.target !== element) return;
    if (!drag || event.pointerId !== drag.id) return;
    if (drag.active) suppressUntil = performance.now() + 350;
    drag = null;
    element.classList.remove('is-chat-swiping');
    if (element.hasPointerCapture(event.pointerId)) element.releasePointerCapture(event.pointerId);
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) element.addEventListener(name, finish);
  element.addEventListener('click', (event) => {
    if (event.detail === 0 || performance.now() >= suppressUntil) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
}
