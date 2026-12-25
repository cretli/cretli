/**
 * Ref actions and waiting (`android_tap` with a ref, `android_fill`,
 * `android_wait`, `android_scroll`).
 *
 * Every input runs in the device slot right after a fresh capture, so the lease,
 * access policy, instance generation, Live epoch, window and the sanitized view
 * are proven again before it. A ref that no longer names exactly one element is
 * refused; there is no fallback to earlier coordinates. Once input may have
 * reached the device, a later failure is reported as `unknown` and nothing is
 * repeated. The typed text is never returned, logged or put into an error.
 *
 * With `expect` a tap or fill then only reads until the condition holds and
 * reports the changes against the view it acted on.
 */

import { androidError } from './adb.js';
import { quoteAndroidText } from './live.js';
import {
  bounded, createAndroidGuiSession, FIND_LIMIT, getAndroidGuiRefRegistry, placeOfRef, READ_TIMEOUT, refScope, TWIN_SUFFIX,
} from './gui-read.js';
import { diffElements, findItems, hiddenValue, redactor } from './gui-view.js';
import { awaitEffect, parseExpect } from '../gui-use/effect.js';
import { viewEntries } from '../gui-use/view-diff.js';
import { GUI_SCHEMA_VERSION } from '../gui-use/contract.js';
import { guiError, isGuiErrorCode } from '../gui-use/errors.js';

export const SCROLL_STEPS = Object.freeze({ min: 1, max: 10, default: 10 });
export const FILL_LENGTH = 512;
export const WAIT_STATES = Object.freeze(['appear', 'disappear']);
export const SCROLL_DIRECTIONS = Object.freeze(['down', 'up', 'left', 'right']);

const POLL_MS = 500;
const SETTLE_MS = 300;
const KEY_MOVE_END = '123';
const KEY_DELETE = '67';
/** Longer values are not cleared key by key. */
const MAX_CLEARED = 2000;
/** A second delete pass only follows one that changed the value. */
const CLEAR_PASSES = 2;
/** Observations after a delete pass; a dump can lag behind the input. */
const CLEAR_LOOKS = 3;
/** Failures of a single observation that a wait may outlive. */
const TRANSIENT = new Set(['stale-view', 'unsupported-window', 'ui-dump-not-idle', 'ui-dump-empty', 'ui-dump-failed', 'adb-failed', 'adb-timeout']);

/** Refusals of the lease, policy and ADB layers that have a counterpart in the GUI contract. */
const CONTRACT_CODES = Object.freeze({
  'lease-required': 'access-denied', 'lease-lost': 'access-denied',
  'device-not-in-pool': 'access-denied', 'device-not-released': 'access-denied',
  'device-busy': 'target-busy', 'android-busy': 'target-busy', 'device-in-human-use': 'target-busy',
  'device-locked': 'target-unavailable', 'device-use-unknown': 'target-unavailable', 'device-not-active': 'target-unavailable',
  'adb-missing': 'target-unavailable', 'adb-failed': 'target-unavailable', 'adb-timeout': 'timeout',
  'ui-dump-not-idle': 'target-unavailable', 'ui-dump-empty': 'target-unavailable', 'ui-dump-failed': 'target-unavailable',
});

/** The contract code of an error, or `null` when the contract has none. */
export function contractCode(error) {
  const code = String(error?.code || '');
  if (isGuiErrorCode(code)) return code;
  return Object.hasOwn(CONTRACT_CODES, code) ? CONTRACT_CODES[code] : null;
}

const dispatched = () => ({ schemaVersion: GUI_SCHEMA_VERSION, status: 'dispatched' });

/**
 * Runs the steps of one action. A failure after the first input means the
 * outcome is not known, which the error records as `dispatched`.
 */
function tracked(io, announce) {
  let sent = false;
  return {
    async send(args, about = {}) {
      // The checks of `input` are synchronous: a refusal there sends nothing.
      const pending = io.input(args);
      sent = true;
      const end = announce(args, about);
      try { await pending; end(); } catch (error) { end({ error }); throw error; }
    },
    async run(fn) {
      try { return await fn(); } catch (error) {
        throw sent ? Object.assign(/** @type {any} */ (error), { dispatched: true }) : error;
      }
    },
  };
}

/** What an input does, for the live view; typed text is reduced to its length. */
function describeInput([kind, ...rest], { element, length, tool }) {
  const at = (x, y) => ({ x: Number(x), y: Number(y) });
  const b = element?.bounds;
  const box = b ? { box: { x1: b.x, y1: b.y, x2: b.x + b.width, y2: b.y + b.height } } : {};
  if (kind === 'tap') return { tool, kind, point: at(rest[0], rest[1]), ...box };
  if (kind === 'swipe') return { tool, kind: 'scroll', from: at(rest[0], rest[1]), to: at(rest[2], rest[3]), durationMs: Number(rest[4]) };
  if (kind === 'text') return { tool, kind, length, ...box };
  return { tool, kind: 'key', code: Number(rest.at(-1)), ...box };
}

/** Centre of an element, refused when it is off screen or under the keyboard. */
function tapPoint(element, view) {
  const { x, y, width, height } = element.bounds;
  const point = { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) };
  if (point.x < 0 || point.y < 0) throw guiError('action-unavailable', { detail: 'the element is outside the screen' });
  if (view.imeTop !== null && point.y >= view.imeTop) throw guiError('unsupported-window', { detail: 'the keyboard covers the element; hide it and read again' });
  return point;
}

/**
 * @param {Parameters<typeof createAndroidGuiSession>[0] & {
 *   reader: Pick<ReturnType<typeof import('./gui-read.js').createAndroidGuiReader>, 'publish' | 'publishAll' | 'publishChanges'>, refs?: () => any,
 *   renewLease?: (serial: string, owner: string) => void,
 *   actionEvents?: Pick<ReturnType<typeof import('./action-events.js').createAndroidActionEvents>, 'begin'> | null }} services
 */
export function createAndroidGuiActions({ reader, refs = getAndroidGuiRefRegistry, renewLease = () => {}, actionEvents = null, ...services }) {
  /** Shows each input in the live view of this project. */
  const announcer = (request) => (args, about) => actionEvents?.begin(request.serial, {
    actor: 'agent', workspace: request.workspace, chatId: request.chatId, .../** @type {any} */ (describeInput(args, about)),
  }) || (() => {});
  const session = createAndroidGuiSession(services);

  /** The one element the ref still names in this view. */
  function resolve(request, view, ref, action) {
    const scope = refScope(request, view);
    let element;
    try {
      element = refs().resolve(ref, { scope, action, elements: view.items });
    } catch (error) {
      if (/** @type {any} */ (error).code !== 'element-not-found') throw error;
      // The ref was published for one of several look-alikes.
      const twins = view.items.map((item) => ({ ...item, key: `${item.key}${TWIN_SUFFIX}` }));
      try { refs().resolve(ref, { scope, action, elements: twins }); } catch (again) {
        if (/** @type {any} */ (again).code !== 'ambiguous-element') throw error;
      }
      throw guiError('ambiguous-element');
    }
    // The only look-alike left, but not where it was read.
    if (element.where !== placeOfRef(refs(), ref)) throw guiError('element-not-found', { detail: 'the element is not where it was read' });
    return element;
  }

  const act = (request, timeoutMs, fn) => {
    const limit = bounded(timeoutMs, READ_TIMEOUT, 'timeout');
    return session({ ...request, timeoutMs: limit, mutation: true }, async (io) => {
      const steps = tracked(io, announcer(request));
      const result = await steps.run(() => fn(io, steps.send));
      renewLease(request.serial, request.owner);
      return result;
    });
  };

  const matching = (view, query, role) => findItems(role === undefined ? view.items : view.items.filter((item) => item.role === role), query, FIND_LIMIT.max);

  /**
   * Waits for the expected effect of input that was sent. Every look is its own
   * read-only pass over the device, pinned to the lease and instance of the
   * action; nothing here sends input. Failures end as `unknown`, never as a refusal.
   */
  async function effect(request, { before, pin }, expectation, deadline, typed) {
    const hidden = new Set([...before.hidden, ...(typed === undefined ? [] : [hiddenValue(typed)])]);
    const comparable = (view) => {
      for (const value of view.hidden) hidden.add(value);
      const redact = redactor(hidden);
      const items = view.items.map((item) => ({ ...item, label: redact(item.label), resourceName: redact(item.resourceName) }));
      return { raw: view, items, entries: viewEntries(diffElements(items)), partial: view.partial };
    };
    const previous = comparable(before);
    const outcome = await awaitEffect({
      expect: expectation,
      before: previous,
      deadline,
      sleep: (ms) => delay(ms, request.signal),
      observe: async (remaining) => {
        try {
          return comparable(await session({ ...request, timeoutMs: remaining, pin }, (io) => io.capture()));
        } catch (error) {
          const { code, terminal } = /** @type {any} */ (error);
          // The deadline cutting a look short ends the wait with what was seen.
          if (terminal || (!TRANSIENT.has(code) && code !== 'timeout')) throw error;
          return null;
        }
      },
    });
    const { view, error } = outcome;
    /** @type {{ met: boolean, waitedMs: number, heldBefore?: boolean, fullRead?: string, view?: any, changes?: any }} */
    const report = { met: outcome.met, waitedMs: outcome.waitedMs, ...(outcome.heldBefore ? { heldBefore: true } : {}) };
    // After a refusal (lease, access, takeover) no screen content is returned.
    if (view && !error) {
      // A look-alike view of another window or rotation is no basis for a comparison.
      const lost = view.raw.stamp !== before.stamp ? 'access-changed'
        : view.raw.windowId !== before.windowId || view.raw.rotation !== before.rotation ? 'window-changed'
          : previous.partial || view.partial ? 'partial' : '';
      // Earlier entries are redacted again with everything hidden by now.
      if (lost) Object.assign(report, { fullRead: lost, view: reader.publishAll(request, view.raw, view.items) });
      else report.changes = reader.publishChanges(request, view.raw, viewEntries(previous.entries, redactor(hidden)), view.items);
    }
    const code = outcome.status !== 'unknown' ? null : error ? contractCode(error) : 'timeout';
    return { schemaVersion: GUI_SCHEMA_VERSION, status: outcome.status, ...(code ? { code } : {}), effect: report };
  }

  /**
   * Runs one action and, when asked for, the wait for its effect.
   * @param {any} request @param {{ timeoutMs?: number, expect?: unknown, typed?: string }} options
   * @param {(io: any, send: (args: string[], about?: Record<string, any>) => Promise<void>, remember: (view: any) => any) => Promise<any>} fn
   */
  async function perform(request, { timeoutMs, expect, typed }, fn) {
    const expectation = parseExpect(expect);
    const deadline = Date.now() + bounded(timeoutMs, READ_TIMEOUT, 'timeout');
    const seen = { before: null, pin: null };
    const result = await act(request, timeoutMs, (io, send) => fn(io, send, (view) => {
      seen.before ??= view;
      seen.pin = io.pin;
      return view;
    }));
    return expectation ? effect(request, seen, expectation, deadline, typed) : result;
  }

  const assertQuery = (query) => {
    if (typeof query !== 'string' || !query.trim() || query.length > 200) throw androidError('invalid-query', 400);
  };

  /** Refs for the matched elements only, like `android_find`. */
  const answer = (request, view, found) => {
    const snapshot = reader.publish(request, view, found.items, { truncated: found.truncated, withBounds: true });
    const refById = new Map(found.items.map((item, index) => [item.id, snapshot.elements[index].id]));
    return { ...snapshot, matches: found.matches.map((id) => refById.get(id)) };
  };

  return {
    /** @param {any} input */
    async tap({ ref, timeoutMs, expect, ...request }) {
      return perform(request, { timeoutMs, expect }, async (io, send, remember) => {
        const view = remember(await io.capture());
        const element = resolve(request, view, ref, 'click');
        const { x, y } = tapPoint(element, view);
        await send(['tap', String(x), String(y)], { tool: 'android_tap', element });
        // A click may show another screen in the same window; old refs must be read again.
        refs().invalidate({ chatId: request.chatId, workspace: request.workspace, targetId: request.serial });
        return dispatched();
      });
    },

    /** @param {any} input */
    async fill({ ref, text, timeoutMs, expect, ...request }) {
      if (typeof text !== 'string' || !text.length || text.length > FILL_LENGTH || !/^[\x20-\x7e]+$/.test(text)) throw androidError('invalid-text', 400);
      return perform(request, { timeoutMs, expect, typed: text }, async (io, send, remember) => {
        const target = async () => {
          const view = remember(await io.capture());
          const element = resolve(request, view, ref, 'fill');
          if (element.state.password) throw guiError('action-unavailable', { detail: 'password fields are not filled' });
          return { view, element };
        };
        const focused = async () => {
          const current = await target();
          if (!current.element.state.focused) throw guiError('stale-view', { detail: 'the field did not take the focus' });
          return current.element;
        };
        let { view, element } = await target();
        if (element.valueLength > MAX_CLEARED) throw guiError('capability-unavailable', { detail: 'the field value is too long to replace' });
        if (!element.state.focused) {
          const { x, y } = tapPoint(element, view);
          await send(['tap', String(x), String(y)], { tool: 'android_fill', element });
          await io.sleep(SETTLE_MS);
          element = await focused();
        }
        // The new text is typed only into a field proven empty, so old content never stays beside it.
        const notCleared = () => guiError('action-unavailable', { detail: 'the field could not be shown to be empty' });
        for (let pass = 0; element.valueLength > 0; pass++) {
          if (pass === CLEAR_PASSES) throw notCleared();
          const before = element.valueDigest;
          await send(['keyevent', KEY_MOVE_END, ...Array(Math.min(element.valueLength, MAX_CLEARED)).fill(KEY_DELETE)], { tool: 'android_fill', element });
          for (let look = 0; look < CLEAR_LOOKS && element.valueLength > 0; look++) {
            await io.sleep(SETTLE_MS);
            element = await focused();
          }
          if (element.valueLength > 0 && element.valueDigest === before) throw notCleared();
        }
        await send(['text', quoteAndroidText(text)], { tool: 'android_fill', element, length: text.length });
        return dispatched();
      });
    },

    /** @param {any} input */
    async wait({ query, role, state = 'appear', timeoutMs, ...request }) {
      assertQuery(query);
      if (!WAIT_STATES.includes(state)) throw androidError('invalid-state', 400);
      const started = Date.now();
      const deadline = started + bounded(timeoutMs, READ_TIMEOUT, 'timeout');
      let pin = null;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw guiError('timeout', { detail: 'the condition was not met' });
        try {
          const result = await session({ ...request, timeoutMs: remaining, pin }, async (io) => {
            pin = io.pin;
            const view = await io.capture();
            const found = matching(view, query, role);
            const waitedMs = Date.now() - started;
            if (state === 'appear') return found.matches.length ? { ...answer(request, view, found), matched: true, waitedMs } : null;
            // Absence from an incomplete view proves nothing.
            return !found.matches.length && !view.partial ? { schemaVersion: GUI_SCHEMA_VERSION, matched: true, waitedMs } : null;
          });
          if (result) return result;
        } catch (error) {
          const { code, terminal } = /** @type {any} */ (error);
          if (terminal || !TRANSIENT.has(code)) throw error;
        }
        const pause = Math.min(POLL_MS, deadline - Date.now());
        if (pause > 0) await delay(pause, request.signal);
      }
    },

    /** @param {any} input */
    async scroll({ query, role, direction = 'down', maxSteps, timeoutMs, ...request }) {
      assertQuery(query);
      if (!SCROLL_DIRECTIONS.includes(direction)) throw androidError('invalid-direction', 400);
      const limit = bounded(maxSteps, SCROLL_STEPS, 'max-steps');
      const deadline = Date.now() + bounded(timeoutMs, READ_TIMEOUT, 'timeout');
      let pin = null, previous = '', scrolled = 0;
      try {
        for (;;) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw guiError('timeout');
          const result = await session({ ...request, timeoutMs: remaining, pin, mutation: true }, async (io) => {
            pin = io.pin;
            const view = await io.capture();
            const found = matching(view, query, role);
            if (found.matches.length > 1) throw guiError('ambiguous-element');
            if (found.matches.length) return { ...answer(request, view, found), scrolled };
            const shown = JSON.stringify(view.items.map((item) => [item.label, item.bounds.x, item.bounds.y]));
            if (shown === previous) throw guiError('element-not-found', { detail: 'the end of the content was reached' });
            if (scrolled >= limit) throw guiError('element-not-found', { detail: 'the step limit was reached' });
            previous = shown;
            const steps = tracked(io, announcer(request));
            await steps.run(() => steps.send(['swipe', ...swipeFor(view, direction)], { tool: 'android_scroll' }));
            scrolled++;
            renewLease(request.serial, request.owner);
            await io.sleep(SETTLE_MS);
            return null;
          });
          if (result) return result;
        }
      } catch (error) {
        throw Object.assign(/** @type {any} */ (error), { scrolled });
      }
    },
  };
}

/** A pause between observations that ends with the MCP request. */
function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(androidError('adb-cancelled', 409));
    const done = () => { clearTimeout(timer); reject(androidError('adb-cancelled', 409)); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', done); resolve(undefined); }, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** Swipe inside the largest scrollable element, above the keyboard. */
function swipeFor(view, direction) {
  const area = ({ bounds }) => bounds.width * bounds.height;
  // Of equally large ones the innermost is the list itself.
  const container = view.items.filter((item) => item.scrollable).sort((a, b) => area(b) - area(a) || b.depth - a.depth)[0];
  if (!container) throw guiError('action-unavailable', { detail: 'nothing on screen can be scrolled' });
  const { x, y, width, height } = container.bounds;
  const bottom = view.imeTop === null ? y + height : Math.min(y + height, view.imeTop);
  if (bottom - y < 40 || width < 40) throw guiError('action-unavailable', { detail: 'the scrollable area is too small or covered' });
  const at = (from, size, part) => String(Math.floor(from + size * part));
  const vertical = direction === 'down' || direction === 'up';
  const [start, end] = direction === 'down' || direction === 'right' ? [0.75, 0.25] : [0.25, 0.75];
  if (vertical) return [at(x, width, 0.5), at(y, bottom - y, start), at(x, width, 0.5), at(y, bottom - y, end), '300'];
  return [at(x, width, start), at(y, bottom - y, 0.5), at(x, width, end), at(y, bottom - y, 0.5), '300'];
}
