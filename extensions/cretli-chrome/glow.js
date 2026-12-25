// Agent-activity glow: while the Cretli agent works in a tab, the page gets a soft
// green frame so the user can see which tab is being driven. The overlay ignores
// pointer events, lives in a closed shadow root and is removed after a short idle
// period or when the page navigates away. The only interactive part is the
// "Stop agent" button in the badge: it accepts trusted clicks only and can only
// stop the agent (resuming is reserved for the extension popup). Debugger input
// is trusted too, so the badge moves to another corner when the agent aims at a
// point under it: the click reaches the page and can never press "Stop agent".

export const GLOW_IDLE_MS = 6000;
export const GLOW_COLOR = '46, 204, 113';

/**
 * Injected with chrome.scripting.executeScript; must stay self-contained.
 * @param {boolean} on
 * @param {string} rgb "r, g, b"
 */
export function paintGlow(on, rgb) {
  const ID = '__cretli_agent_glow__';
  const existing = document.getElementById(ID);
  if (!on) {
    existing?.remove();
    delete globalThis.__cretliAgentGlowDodge;
    return;
  }
  if (existing) return;
  const host = document.createElement('div');
  host.id = ID;
  host.setAttribute('aria-hidden', 'true');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  const style = document.createElement('style');
  style.textContent = `
    .frame { position: fixed; inset: 0; pointer-events: none; border-radius: 0;
      box-shadow: inset 0 0 0 2px rgba(${rgb}, .9), inset 0 0 28px 6px rgba(${rgb}, .45);
      animation: cretli-glow 1.8s ease-in-out infinite alternate; }
    .badge { position: fixed; right: 12px; bottom: 12px; pointer-events: none;
      font: 600 12px/1.2 system-ui, -apple-system, Segoe UI, Roboto, sans-serif; color: #fff;
      background: rgba(${rgb}, .92); padding: 5px 10px; border-radius: 999px;
      box-shadow: 0 2px 10px rgba(0, 0, 0, .25); display: flex; align-items: center; gap: 8px; }
    .stop { pointer-events: auto; cursor: pointer; font: inherit; color: rgba(${rgb}, 1); background: #fff;
      border: 0; border-radius: 999px; padding: 3px 8px; }
    .stop:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
    @keyframes cretli-glow { from { opacity: .55; } to { opacity: 1; } }
    @media (prefers-reduced-motion: reduce) { .frame { animation: none; } }`;
  const frame = document.createElement('div');
  frame.className = 'frame';
  const badge = document.createElement('div');
  badge.className = 'badge';
  const name = document.createElement('span');
  name.textContent = 'Cretli agent';
  const stop = document.createElement('button');
  stop.type = 'button';
  stop.className = 'stop';
  stop.textContent = 'Zatrzymaj agenta';
  // Only a real user click stops the agent; page script cannot reach this closed
  // shadow root, and a synthetic event (isTrusted false) is ignored anyway.
  stop.addEventListener('click', (event) => {
    if (event.isTrusted !== true) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const sent = globalThis.chrome?.runtime?.sendMessage?.({ type: 'cretli-worker-command', command: 'stop-agent', source: 'badge' });
      sent?.catch?.(() => {});
    } catch { /* The worker may be restarting; the popup and Esc still stop the agent. */ }
  });
  badge.append(name, stop);
  root.append(style, frame, badge);
  (document.documentElement || document.body)?.appendChild(host);
  // Called by content-script.js (same isolated world) before it hit-tests a click.
  // It also leaves the point behind, so a badge painted afterwards starts clear of it.
  const dodge = (x, y) => {
    const corners = [['right', 'bottom'], ['left', 'bottom'], ['right', 'top'], ['left', 'top']];
    const covers = () => {
      const r = stop.getBoundingClientRect?.();
      return !!r && x >= r.left - 4 && x <= r.right + 4 && y >= r.top - 4 && y <= r.bottom + 4;
    };
    for (let i = 0; i < corners.length && covers(); i += 1) {
      const [h, v] = corners[(i + 1) % corners.length];
      Object.assign(badge.style, { left: 'auto', right: 'auto', top: 'auto', bottom: 'auto', [h]: '12px', [v]: '12px' });
    }
  };
  globalThis.__cretliAgentGlowDodge = dodge;
  const avoid = globalThis.__cretliAgentAvoidPoint;
  if (avoid) dodge(avoid.x, avoid.y);
}

/**
 * Keeps the glow on for tabs with recent agent commands.
 * @param {{
 *   execute: (tabId: number, on: boolean) => Promise<unknown>,
 *   idleMs?: number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 * }} options
 */
export function createGlowController({ execute, idleMs = GLOW_IDLE_MS, setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout }) {
  /** @type {Map<number, any>} tabId -> idle timer */
  const timers = new Map();
  const run = (tabId, on) => Promise.resolve().then(() => execute(tabId, on)).catch(() => { /* Best effort: a closed or restricted tab just has no glow. */ });

  return {
    /** Shows (or re-shows after a navigation) the glow and restarts the idle timer. */
    touch(tabId) {
      if (!Number.isInteger(tabId)) return Promise.resolve();
      clearTimeoutFn(timers.get(tabId));
      timers.set(tabId, setTimeoutFn(() => { timers.delete(tabId); void run(tabId, false); }, idleMs));
      return run(tabId, true);
    },
    clear(tabId) {
      if (!timers.has(tabId)) return Promise.resolve();
      clearTimeoutFn(timers.get(tabId));
      timers.delete(tabId);
      return run(tabId, false);
    },
    active: () => [...timers.keys()],
  };
}
