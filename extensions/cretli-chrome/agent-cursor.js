// Agent cursor: right before the agent clicks, fills or uploads, a pointer glides to
// the target element, the element gets an outline in the glow colour and a short
// label names the action, so the user sees what is about to happen and can stop it.
// Purely visual: the overlay lives in a closed shadow root, ignores pointer events
// (it can never become a click target) stays visible between actions. Callers may request full motion explicitly.

/** Default cursor travel time; every action waits for the pointer to arrive. */
export const AGENT_CURSOR_MOVE_MS = 700;
export const AGENT_CURSOR_MAX_MOVE_MS = 1000;
/** How long the target outline and action label stay after the move. */
export const AGENT_CURSOR_LINGER_MS = 1800;
/** User-facing action labels (Polish UI strings, as specified for the extension). */
export const AGENT_CURSOR_LABELS = Object.freeze({
  click: 'Klik',
  fill: 'Wpisuję',
  type: 'Wpisuję',
  upload: 'Wysyłam plik',
});

/**
 * Injected with chrome.scripting.executeScript into the ISOLATED world of the agent
 * tab's main frame; must stay self-contained (no imports, no closures). State lives
 * in an ISOLATED-world global the page cannot read.
 * @param {{ action?: 'show'|'hide', rect?: { x: number, y: number, w: number, h: number } | null,
 *   label?: string, rgb?: string, moveMs?: number, lingerMs?: number, click?: boolean, motion?: 'full'|'system' }} opts
 * @returns {Promise<{ shown: boolean, moveMs: number }>} resolves once the cursor arrived
 */
export function paintAgentCursor(opts) {
  const STATE = '__cretliAgentCursorState';
  const o = opts && typeof opts === 'object' ? opts : {};
  const previous = globalThis[STATE] || null;
  const drop = () => {
    const state = globalThis[STATE];
    if (!state) return;
    clearTimeout(state.timer);
    state.animation?.cancel();
    state.host.remove();
    globalThis[STATE] = null;
  };
  if (o.action !== 'show') {
    drop();
    return Promise.resolve({ shown: false, moveMs: 0 });
  }
  const rgb = typeof o.rgb === 'string' && /^\d{1,3}, \d{1,3}, \d{1,3}$/.test(o.rgb) ? o.rgb : '46, 204, 113';
  const reduced = o.motion !== 'full' && (() => {
    try { return globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true; } catch { return false; }
  })();
  const requested = Number.isFinite(o.moveMs) ? o.moveMs : 700;
  const moveMs = reduced ? 0 : Math.max(0, Math.min(1000, Math.round(requested)));
  const lingerMs = Number.isFinite(o.lingerMs) ? Math.max(0, Math.min(10000, o.lingerMs)) : 1800;
  const viewW = Number(globalThis.innerWidth) || 1024;
  const viewH = Number(globalThis.innerHeight) || 768;

  let state = previous;
  if (!state || state.host.isConnected === false) {
    drop();
    document.getElementById?.('__cretli_agent_cursor__')?.remove();
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.id = '__cretli_agent_cursor__';
    host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    // The top layer keeps the pointer visible over native dialogs and page stacking contexts.
    host.setAttribute('popover', 'manual');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      .cursor, .box, .label { position: fixed; left: 0; top: 0; pointer-events: none; }
      .cursor { width: 28px; height: 34px;
        filter: drop-shadow(0 2px 3px rgba(0, 0, 0, .6));
        transition-property: transform; transition-timing-function: ease-in-out; }
      .cursor::before, .cursor::after { content: ''; position: absolute; inset: 0;
        clip-path: polygon(0 0, 0 100%, 28% 74%, 48% 100%, 62% 93%, 43% 68%, 78% 68%); }
      .cursor::before { background: #10251c; }
      .cursor::after { background: #fff; transform-origin: 0 0; transform: translate(2px, 3px) scale(.78); }
      .ring { position: fixed; left: 0; top: 0; width: 36px; height: 36px;
        border: 3px solid rgba(${rgb}, 1); border-radius: 50%; pointer-events: none;
        box-shadow: 0 0 0 2px #fff, 0 0 12px rgba(${rgb}, .8); }
      .box { border: 2px solid rgba(${rgb}, .95); border-radius: 4px;
        box-shadow: 0 0 0 3px rgba(${rgb}, .25), 0 0 12px rgba(${rgb}, .5); }
      .label { font: 600 12px/1.2 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #fff;
        background: rgba(${rgb}, .92); padding: 3px 8px; border-radius: 999px; white-space: nowrap;
        box-shadow: 0 2px 8px rgba(0, 0, 0, .25); }
      .hidden { display: none; }
      :host { margin: 0; padding: 0; border: 0; background: transparent; overflow: visible; }
      @media (prefers-reduced-motion: reduce) {
        .cursor, .box, .label { transition: none !important; animation: none !important; }
      }`;
    const cursor = document.createElement('div');
    cursor.className = 'cursor';
    const box = document.createElement('div');
    box.className = 'box hidden';
    const label = document.createElement('div');
    label.className = 'label';
    const ring = document.createElement('div');
    ring.className = 'ring hidden';
    root.append(style, cursor, box, label, ring);
    (document.documentElement || document.body)?.appendChild(host);
    // A fresh cursor enters from the glow badge corner.
    state = { host, cursor, box, label, ring, animation: null, x: Math.max(0, viewW - 48), y: Math.max(0, viewH - 48), timer: null };
    globalThis[STATE] = state;
  }
  // Re-enter the top layer in case the preceding action opened a native dialog.
  try { state.host.hidePopover?.(); state.host.showPopover?.(); } catch { /* Older browsers use the fixed overlay. */ }
  state.host.setAttribute('data-motion', reduced ? 'reduced' : 'full');
  clearTimeout(state.timer);
  const { cursor, box, label, ring } = state;
  state.animation?.cancel();
  for (const animation of ring.getAnimations?.() || []) animation.cancel();
  ring.className = 'ring hidden';
  label.textContent = String(o.label || '').slice(0, 40);
  const r = o.rect && typeof o.rect === 'object' ? o.rect : null;
  const valid = !!r && [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0;
  let travel = 0;
  if (valid) {
    const tx = Math.max(0, Math.min(viewW - 4, r.x + r.w / 2));
    const ty = Math.max(0, Math.min(viewH - 4, r.y + r.h / 2));
    cursor.className = 'cursor';
    // Start from the last position, then glide; reading the box commits the start frame.
    cursor.style.transitionDuration = '0ms';
    cursor.style.transform = `translate(${Math.round(state.x)}px, ${Math.round(state.y)}px)`;
    cursor.getBoundingClientRect?.();
    const sx = state.x;
    const sy = state.y;
    const dx = tx - sx;
    const dy = ty - sy;
    const distance = Math.hypot(dx, dy);
    travel = distance > 0 ? moveMs : 0;
    cursor.style.transitionDuration = `${travel}ms`;
    cursor.style.transform = `translate(${Math.round(tx)}px, ${Math.round(ty)}px)`;
    if (travel > 0 && typeof cursor.animate === 'function') {
      // A small curved path with smooth acceleration stays readable without jitter.
      const bend = Math.min(64, distance * .12);
      const frames = Array.from({ length: 17 }, (_, i) => {
        const t = i / 16;
        const eased = t * t * (3 - 2 * t);
        const arc = Math.sin(Math.PI * eased) * bend;
        const x = sx + dx * eased - dy / distance * arc;
        const y = sy + dy * eased + dx / distance * arc;
        return { transform: `translate(${x}px, ${y}px)`, offset: t };
      });
      cursor.style.transitionDuration = '0ms';
      state.animation = cursor.animate(frames, { duration: travel, easing: 'linear' });
    }
    state.x = tx;
    state.y = ty;
    box.className = 'box';
    box.style.transform = `translate(${Math.round(r.x - 3)}px, ${Math.round(r.y - 3)}px)`;
    box.style.width = `${Math.round(r.w + 2)}px`;
    box.style.height = `${Math.round(r.h + 2)}px`;
    const above = r.y - 26 >= 0;
    const ly = above ? r.y - 26 : Math.min(viewH - 24, r.y + r.h + 6);
    const lx = Math.max(4, Math.min(viewW - 140, r.x));
    label.style.transform = `translate(${Math.round(lx)}px, ${Math.round(ly)}px)`;
  } else {
    // No visible box (for example a hidden file input): show only the label.
    cursor.className = 'cursor hidden';
    box.className = 'box hidden';
    label.style.transform = `translate(${Math.round(Math.max(4, viewW / 2 - 50))}px, 12px)`;
  }
  state.timer = setTimeout(() => {
    if (globalThis[STATE] !== state) return;
    box.className = 'box hidden';
    ring.className = 'ring hidden';
    // Keep the pointer at its last position until the next action or explicit hide.
    label.textContent = 'Cretli agent';
  }, travel + lingerMs);
  return new Promise((resolve) => {
    setTimeout(() => {
      if (globalThis[STATE] === state && valid && o.click === true) {
        ring.className = 'ring';
        ring.style.transform = `translate(${Math.round(state.x - 18)}px, ${Math.round(state.y - 18)}px)`;
        if (!reduced) ring.animate?.([
          { opacity: 1, scale: '.5' }, { opacity: 0, scale: '1.8' },
        ], { duration: 450, fill: 'forwards', easing: 'ease-out' });
      }
      resolve({ shown: true, moveMs: travel });
    }, travel);
  });
}
