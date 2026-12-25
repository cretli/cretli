/**
 * Shared state of the desktop agent (`GET /api/desktop/agent/state`): one poller for the whole page,
 * faster while an agent controls the computer. Used by the desktop banners and by every card whose
 * answers the server refuses while the control lasts (lib/desktop/agent-lock.js).
 */
import { apiFetchJson } from '../../core/api/runtime.js';

const STATE_URL = '/api/desktop/agent/state';
const IDLE_POLL_MS = 5000;
const ACTIVE_POLL_MS = 1000;

/** @type {{ listeners: Set<(state: any) => void>, timer: any, last: any, busy: boolean }} */
const poller = { listeners: new Set(), timer: null, last: null, busy: false };

function locked(state) {
  return typeof state?.lock === 'string' && state.lock !== 'inactive';
}

async function tick() {
  if (poller.busy || !poller.listeners.size) return;
  poller.busy = true;
  try {
    // The state of the agent is host-wide; each banner filters it by its own chat id.
    if (!document.hidden) publishDesktopAgentState(await apiFetchJson(STATE_URL, undefined, 'getDesktopAgentState'));
  } catch {
    // Keep the last state; the next tick retries.
  }
  poller.busy = false;
  schedule();
}

function schedule() {
  clearTimeout(poller.timer);
  poller.timer = null;
  if (!poller.listeners.size) return;
  poller.timer = setTimeout(() => { void tick(); }, poller.last?.active || locked(poller.last) ? ACTIVE_POLL_MS : IDLE_POLL_MS);
}

/** Hands a state the server just returned (poll, or a Stop / Pause reply) to every listener. */
export function publishDesktopAgentState(state) {
  poller.last = state;
  for (const listener of [...poller.listeners]) listener(state);
}

/** Reads the state now instead of at the next tick, for example after a refused answer. */
export function refreshDesktopAgentState() {
  return tick();
}

/** @param {(state: any) => void} listener @returns {() => void} unsubscribe */
export function subscribeDesktopAgentState(listener) {
  poller.listeners.add(listener);
  if (poller.last) listener(poller.last);
  void tick();
  return () => {
    poller.listeners.delete(listener);
    if (!poller.listeners.size) { clearTimeout(poller.timer); poller.timer = null; }
  };
}

/**
 * What a card that waits for an answer has to know about the lock.
 *
 * @param {any} state
 * @returns {{ locked: boolean, releasing: boolean, chatId: string, canPause: boolean }}
 */
export function desktopLockView(state) {
  const consent = state?.consent && typeof state.consent === 'object' ? state.consent : null;
  const on = locked(state);
  const releasing = on && (state.lock === 'releasing' || consent?.ending === true || consent?.paused === true);
  return { locked: on, releasing, chatId: on ? String(consent?.chatId || '') : '', canPause: on && !releasing && Boolean(consent) };
}

/**
 * Lit controller: `lock` follows the desktop lock while the host waits for an answer. When the lock
 * comes off, `onRelease` runs, so the host can drop a refusal that no longer applies.
 */
export class DesktopLockController {
  /** @param {any} host @param {() => boolean} isWaiting @param {() => void} [onRelease] */
  constructor(host, isWaiting, onRelease = () => {}) {
    this.host = host;
    this.isWaiting = isWaiting;
    this.onRelease = onRelease;
    this.lock = desktopLockView(null);
    /** @type {(() => void) | null} */
    this._stop = null;
    host.addController(this);
  }

  get locked() { return this.lock.locked; }

  hostConnected() { this._sync(); }

  hostUpdated() { this._sync(); }

  hostDisconnected() { this._unsubscribe(); }

  _sync() {
    if (!this.host.isConnected || !this.isWaiting()) this._unsubscribe();
    else this._stop ??= subscribeDesktopAgentState((state) => this._apply(desktopLockView(state)));
  }

  _unsubscribe() {
    this._stop?.();
    this._stop = null;
  }

  _apply(next) {
    const before = this.lock;
    if (['locked', 'releasing', 'chatId', 'canPause'].every((key) => before[key] === next[key])) return;
    this.lock = next;
    if (before.locked && !next.locked) this.onRelease();
    this.host.requestUpdate();
  }
}
