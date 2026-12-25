/**
 * What an agent, a human or a test just did on an Android device, for the live view.
 *
 * In memory only and short-lived. Typed text never enters an event, only its length.
 *
 * @typedef {'agent' | 'human' | 'test'} ActionActor
 * @typedef {'tap' | 'swipe' | 'hold' | 'key' | 'text' | 'scroll' | 'wait'} ActionKind
 * @typedef {{ x: number, y: number }} UnitPoint Fractions 0..1 of the native screen.
 * @typedef {{
 *   seq: number, action: number, ts: number, serial: string, actor: ActionActor, chatId?: string, tool: string,
 *   kind: ActionKind, phase: 'start' | 'result' | 'error', point?: UnitPoint, from?: UnitPoint, to?: UnitPoint,
 *   box?: { x: number, y: number, w: number, h: number }, orientation?: 'portrait' | 'landscape',
 *   durationMs?: number, code?: number, length?: number, error?: string,
 * }} ActionEvent `action` is the seq of the start event, shared by its result or error.
 *
 * @typedef {{
 *   actor: ActionActor, tool: string, kind: ActionKind, chatId?: string,
 *   point?: UnitPoint, from?: UnitPoint, to?: UnitPoint, box?: { x1: number, y1: number, x2: number, y2: number },
 *   workspace?: string, unit?: boolean, screen?: { width: number, height: number } | null, durationMs?: number, code?: number, length?: number,
 * }} ActionInput Coordinates are device pixels unless `unit` is set.
 *   `workspace` is the project the action belongs to; it stays on the server.
 * @typedef {{ after?: number, since?: number, workspace?: string }} ActionFilter `since` drops whole actions started at or before it.
 */

import { normalizeProjectKey } from './emulator.js';

const ACTORS = new Set(['agent', 'human', 'test']);
const KINDS = new Set(['tap', 'swipe', 'hold', 'key', 'text', 'scroll', 'wait']);
export const ACTION_EVENT_LIMIT = 100;
export const ACTION_EVENT_TTL_MS = 60_000;
/** Queueing shorter than this is not worth showing. */
const WAIT_NOTICE_MS = 200;
const MAX_SERIALS = 64;

const isUnit = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1;
const errorCode = (err) => (typeof err?.code === 'string' && /^[a-z0-9-]{1,64}$/.test(err.code) ? err.code : 'action-failed');

export function createAndroidActionEvents({ now = Date.now, limit = ACTION_EVENT_LIMIT, ttlMs = ACTION_EVENT_TTL_MS } = {}) {
  let seq = 0;
  /** @type {Map<string, Array<{ project: string, event: ActionEvent }>>} */
  const buffers = new Map();
  /** Last known native size per serial: maps the pixels of MCP tools to fractions. @type {Map<string, { width: number, height: number }>} */
  const screens = new Map();
  /** @type {Map<string, Set<() => void>>} */
  const waiters = new Map();

  const bounded = (map, key, value) => {
    map.delete(key); map.set(key, value);
    if (map.size > MAX_SERIALS) map.delete(map.keys().next().value);
  };
  function push(project, event) {
    const kept = (buffers.get(event.serial) || []).filter((row) => row.event.ts > event.ts - ttlMs);
    kept.push({ project, event });
    bounded(buffers, event.serial, kept.slice(-limit));
    for (const wake of [...(waiters.get(event.serial) || [])]) wake();
  }
  /** @param {string} serial @param {ActionInput} input */
  function describe(serial, input) {
    if (!ACTORS.has(input.actor) || !KINDS.has(input.kind)) return null;
    // A frame or screenshot knows the real size; a UI dump only covers the window in front.
    const screen = screens.get(serial) || input.screen || null;
    const place = (p) => {
      if (!p) return undefined;
      const q = input.unit ? { x: p.x, y: p.y } : screen ? { x: p.x / Math.max(1, screen.width - 1), y: p.y / Math.max(1, screen.height - 1) } : null;
      // Outside the known screen the size is stale: no marker is better than a wrong one.
      return q && isUnit(q.x) && isUnit(q.y) ? q : undefined;
    };
    /** @type {any} */
    const base = { serial, actor: input.actor, tool: String(input.tool || '').slice(0, 64), kind: input.kind };
    if (input.chatId) base.chatId = String(input.chatId).slice(0, 128);
    for (const key of ['point', 'from', 'to']) { const value = place(input[key]); if (value) base[key] = value; }
    if (input.box && screen) {
      const clamp = (n) => Math.max(0, Math.min(1, n));
      const x = clamp(input.box.x1 / screen.width), y = clamp(input.box.y1 / screen.height);
      const w = clamp(input.box.x2 / screen.width) - x, h = clamp(input.box.y2 / screen.height) - y;
      const short = (n) => Math.round(n * 1e4) / 1e4;
      if (w > 0 && h > 0) base.box = { x: short(x), y: short(y), w: short(w), h: short(h) };
    }
    if (screen) base.orientation = screen.width > screen.height ? 'landscape' : 'portrait';
    for (const key of ['durationMs', 'code', 'length']) if (Number.isInteger(input[key]) && input[key] >= 0) base[key] = input[key];
    return base;
  }
  /** Announces an action; the returned function closes it. Never throws. @param {string} serial @param {ActionInput} input */
  function begin(serial, input) {
    const base = describe(serial, input);
    if (!base) return () => {};
    const started = now(), action = ++seq, project = normalizeProjectKey(input.workspace);
    push(project, { seq: action, action, ts: started, ...base, phase: 'start' });
    let closed = false;
    return (/** @type {{ error?: unknown }} */ { error } = {}) => {
      if (closed) return;
      closed = true;
      const ts = now();
      push(project, { seq: ++seq, action, ts, ...base, durationMs: Math.max(0, Math.round(ts - started)), ...(error ? { phase: 'error', error: errorCode(error) } : { phase: 'result' }) });
    };
  }
  /**
   * Runs `fn` between a start and a result/error event.
   * @template T @param {string} serial @param {ActionInput} input @param {() => Promise<T> | T} fn @returns {Promise<T>}
   */
  async function track(serial, input, fn) {
    const end = begin(serial, input);
    try { const value = await fn(); end(); return value; }
    catch (error) { end({ error }); throw error; }
  }
  /** Shows a wait only once it takes noticeably long. @param {string} serial @param {Omit<ActionInput, 'kind'>} input */
  function waiting(serial, input, delayMs = WAIT_NOTICE_MS) {
    let end = null;
    const timer = setTimeout(() => { end = begin(serial, { ...input, kind: 'wait' }); }, delayMs);
    timer.unref?.();
    return () => { clearTimeout(timer); end?.(); };
  }
  /**
   * A phone may be shared by projects: a reader only gets the actions of its own one.
   * @param {string} serial @param {ActionFilter} [filter] @returns {ActionEvent[]}
   */
  const read = (serial, { after = 0, since = 0, workspace } = {}) => {
    const project = normalizeProjectKey(workspace), oldest = now() - ttlMs;
    return (buffers.get(serial) || [])
      .filter((row) => row.project === project && row.event.seq > after && row.event.action > since && row.event.ts > oldest)
      .map((row) => row.event);
  };

  return {
    begin, track, waiting, read,
    get latest() { return seq; },
    noteScreen(serial, { width, height }) { if (width > 0 && height > 0) bounded(screens, serial, { width, height }); },
    /**
     * Matching events, waiting up to `timeoutMs` for the first one.
     * @param {string} serial @param {ActionFilter} filter @param {{ timeoutMs: number, signal: AbortSignal }} o @returns {Promise<ActionEvent[]>}
     */
    next(serial, filter, { timeoutMs, signal }) {
      const ready = read(serial, filter);
      if (ready.length || signal.aborted) return Promise.resolve(ready);
      return new Promise((resolve) => {
        const set = waiters.get(serial) || new Set();
        waiters.set(serial, set);
        const finish = () => {
          const events = read(serial, filter);
          // Somebody else's action must not end the wait.
          if (!events.length && !signal.aborted && !expired) return;
          clearTimeout(timer); signal.removeEventListener('abort', finish);
          set.delete(finish); if (!set.size && waiters.get(serial) === set) waiters.delete(serial);
          resolve(events);
        };
        let expired = false;
        const timer = setTimeout(() => { expired = true; finish(); }, timeoutMs);
        timer.unref?.();
        set.add(finish); signal.addEventListener('abort', finish, { once: true });
      });
    },
  };
}

let shared = null;
/** The process-wide log: MCP tools, live control and tests write, live views read. */
export function getAndroidActionEvents() { return (shared ||= createAndroidActionEvents()); }
