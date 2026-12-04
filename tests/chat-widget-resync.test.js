/**
 * Live chat widgets re-read their data after a gap in socket frames (reconnect, a page back from
 * the background, back online) and offer a manual refresh button on live todo / app / decision
 * cards.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  createWidgetResync,
  WIDGET_RESYNC_EVENT,
  WIDGET_RESYNC_MIN_HIDDEN_MS,
} from '../app_front/features/chat/widgets/widgetResync.js';

function harness() {
  /** @type {Map<string, Set<Function>>} */
  const winListeners = new Map();
  /** @type {Map<string, Set<Function>>} */
  const docListeners = new Map();
  /** @type {string[]} */
  const fired = [];
  /** @type {Array<{ fn: () => void, at: number }>} */
  let timers = [];
  let clock = 1_000_000;
  const add = (/** @type {Map<string, Set<Function>>} */ map) => (/** @type {string} */ type, /** @type {Function} */ fn) => {
    if (!map.has(type)) map.set(type, new Set());
    map.get(type)?.add(fn);
  };
  const remove = (/** @type {Map<string, Set<Function>>} */ map) => (/** @type {string} */ type, /** @type {Function} */ fn) => { map.get(type)?.delete(fn); };
  const doc = { visibilityState: 'visible', addEventListener: add(docListeners), removeEventListener: remove(docListeners) };
  const win = {
    addEventListener: add(winListeners),
    removeEventListener: remove(winListeners),
    dispatchEvent: (/** @type {any} */ event) => { fired.push(event.reason); return true; },
  };
  const resync = createWidgetResync({
    win,
    doc,
    now: () => clock,
    setTimer: (fn, ms) => { const timer = { fn, at: clock + ms }; timers.push(timer); return timer; },
    clearTimer: (handle) => { timers = timers.filter((timer) => timer !== handle); },
    createEvent: (reason) => ({ reason }),
  });
  resync.install();
  return {
    resync,
    fired,
    get timers() { return timers.length; },
    advance(ms) {
      clock += ms;
      const due = timers.filter((timer) => timer.at <= clock);
      timers = timers.filter((timer) => timer.at > clock);
      for (const timer of due) timer.fn();
    },
    setVisibility(state) {
      doc.visibilityState = state;
      for (const fn of docListeners.get('visibilitychange') || []) fn();
    },
    online() { for (const fn of winListeners.get('online') || []) fn(); },
    listenerCount() {
      return (docListeners.get('visibilitychange')?.size || 0) + (winListeners.get('online')?.size || 0);
    },
  };
}

describe('widget resync', () => {
  it('coalesces a burst of reconnects into one event', () => {
    const h = harness();
    h.resync.request('reconnect');
    h.resync.request('reconnect');
    h.resync.request('online');
    h.advance(1000);
    assert.deepEqual(h.fired, ['reconnect']);
  });

  it('a page back from the background re-reads only after a real absence', () => {
    const h = harness();
    h.setVisibility('hidden');
    h.advance(2000);
    h.setVisibility('visible');
    h.advance(1000);
    assert.deepEqual(h.fired, [], 'a quick tab switch does not re-read');
    h.setVisibility('hidden');
    h.advance(WIDGET_RESYNC_MIN_HIDDEN_MS);
    h.setVisibility('visible');
    h.advance(1000);
    assert.deepEqual(h.fired, ['visible']);
  });

  it('back online re-reads; uninstall detaches everything', () => {
    const h = harness();
    h.online();
    h.advance(1000);
    assert.deepEqual(h.fired, ['online']);
    h.resync.request('reconnect');
    h.resync.uninstall();
    assert.equal(h.listenerCount(), 0);
    assert.equal(h.timers, 0);
  });

  it('uses one page-wide event name', () => {
    assert.equal(WIDGET_RESYNC_EVENT, 'cretli:widgets-resync');
  });
});

describe('wiring', () => {
  const read = (/** @type {string} */ path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

  it('the chat socket asks for a resync after a reconnect', () => {
    assert.match(read('app_front/features/chat/chatTransport.js'), /if \(reconnected\) dispatchReconnectEvents\(\)/);
    assert.match(read('app_front/features/chat/transport/events.js'), /requestWidgetResync\('reconnect'\)/);
  });

  it('todo, app and decision widgets follow resync and expose refresh()', () => {
    for (const path of [
      'app_front/features/chat/widgets/todo/cr-todo-widget.js',
      'app_front/features/chat/widgets/app/cr-app-widget.js',
      'app_front/features/chat/widgets/decision/cr-decision-widget.js',
    ]) {
      const source = read(path);
      assert.match(source, /onWidgetResync\(/, path);
      assert.match(source, /\n {2}(async )?refresh\(\) \{/, path);
    }
  });

  it('the widget frame shows the refresh button only on live refreshable cards', () => {
    const source = read('app_front/features/chat/widgets/cr-chat-widget.js');
    assert.match(source, /REFRESHABLE_TYPES = new Set\(\['todo', 'app', 'decision'\]\)/);
    assert.match(source, /resolveWidgetState\(this\.item\.state\)\.interactive && !resolvedWidgetView\(this\.item\)/);
    assert.match(source, /data-action="widget-refresh"/);
    assert.match(source, /onWidgetResync\(/);
  });
});
