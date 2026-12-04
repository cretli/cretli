/** Returns whether a pointer has moved far enough to stop being a tap. */
export function hasGestureMoved(start, point, slopPx) {
  return Math.hypot(point.x - start.x, point.y - start.y) > slopPx;
}

/** Converts finger movement into page scroll, preserving the preview scale. */
export function gestureScrollDelta(dx, dy, scale) {
  return { deltaX: dx ? -dx * scale : 0, deltaY: dy ? -dy * scale : 0 };
}

/** Creates the pointer gesture state machine used by the Browser frame. */
export function createBrowserGestureController({ getPoint, getScale, enqueueScroll, sendTap, tapSlopPx, requestFrame = (callback) => globalThis.requestAnimationFrame(callback), cancelFrame = (id) => globalThis.cancelAnimationFrame(id) }) {
  let gesture = null;

  function flush() {
    if (!gesture || (!gesture.dx && !gesture.dy)) return;
    const { deltaX, deltaY } = gestureScrollDelta(gesture.dx, gesture.dy, getScale());
    gesture.dx = 0;
    gesture.dy = 0;
    enqueueScroll(deltaX, deltaY, { x: gesture.lastX, y: gesture.lastY });
  }

  function discard(current) {
    if (gesture !== current) return;
    try { current.captureTarget?.releasePointerCapture?.(current.id); } catch { /* best-effort */ }
    if (current.raf != null) cancelFrame(current.raf);
    if (current.moved) flush();
    gesture = null;
  }

  function finish(event, canceled) {
    const current = gesture;
    if (!current || event.pointerId !== current.id) return;
    event.preventDefault();
    discard(current);
    if (canceled) return;
    if (current.button === 'right') sendTap({ x: current.startX, y: current.startY }, 'right');
    else if (!current.moved) sendTap({ x: current.startX, y: current.startY }, 'left');
  }

  return {
    down(event) {
      if (gesture) {
        const active = gesture.captureTarget?.hasPointerCapture?.(gesture.id) ?? true;
        if (event.pointerType !== 'mouse' && event.pointerId !== gesture.id && active) {
          event.preventDefault();
          return;
        }
        discard(gesture);
      }
      if (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2) return;
      const point = getPoint(event);
      if (!point) return;
      const button = event.pointerType === 'mouse' && event.button === 2 ? 'right' : 'left';
      gesture = { button, id: event.pointerId, startX: point.x, startY: point.y, lastX: point.x, lastY: point.y, moved: false, dx: 0, dy: 0, raf: null, captureTarget: event.target };
      try { event.target.setPointerCapture(event.pointerId); } catch { /* capture is best-effort */ }
      event.preventDefault();
    },
    move(event) {
      const current = gesture;
      if (!current || event.pointerId !== current.id) return;
      const point = getPoint(event);
      if (!point) return;
      const dx = point.x - current.lastX;
      const dy = point.y - current.lastY;
      current.lastX = point.x;
      current.lastY = point.y;
      if (current.button === 'right') return;
      if (!current.moved && hasGestureMoved({ x: current.startX, y: current.startY }, point, tapSlopPx)) current.moved = true;
      if (!current.moved) return;
      current.dx += dx;
      current.dy += dy;
      if (current.raf == null) current.raf = requestFrame(() => {
        if (gesture !== current) return;
        current.raf = null;
        flush();
      });
      event.preventDefault();
    },
    up(event) { finish(event, false); },
    cancel(event) { finish(event, true); },
  };
}
