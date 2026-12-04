import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSwipeOffset,
  shouldCommitArchiveSwipe,
  initSidebarChatSwipeArchive,
} from '../app_front/features/sidebar/sidebarChatSwipeArchive.js';

test('swipe offset follows the finger then resists past the threshold', () => {
  assert.equal(resolveSwipeOffset(-20), 0);
  assert.equal(resolveSwipeOffset(40), 40);
  assert.ok(resolveSwipeOffset(200) < 200);
  assert.ok(resolveSwipeOffset(200) > 84);
});

test('commit needs the threshold or a quick flick', () => {
  assert.equal(shouldCommitArchiveSwipe({ dx: 90, velocityX: 0 }), true);
  assert.equal(shouldCommitArchiveSwipe({ dx: 50, velocityX: 0.1 }), false);
  assert.equal(shouldCommitArchiveSwipe({ dx: 50, velocityX: 1 }), true);
  assert.equal(shouldCommitArchiveSwipe({ dx: 20, velocityX: 2 }), false);
});

function swipeHarness(t, { blocked = false } = {}) {
  class ElementStub {
    constructor(id) {
      this.dataset = { chatId: id };
      const classes = new Set();
      this.classList = {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
      };
      this.style = { setProperty() {}, removeProperty() {} };
      this.handlers = {};
    }
    closest(selector) { return selector === '.sidebar-chat-item' ? this : null; }
    appendChild() {}
    setAttribute() {}
    setPointerCapture() {}
    remove() {}
    addEventListener(type, fn) { (this.handlers[type] ||= []).push(fn); }
    dispatch(type, event) { for (const fn of this.handlers[type] || []) fn(event); }
  }
  const body = new ElementStub();
  const win = new ElementStub();
  // Keep every animation timer pending: a committed gesture must not need one.
  win.setTimeout = () => 1;
  const saved = {};
  for (const [key, value] of Object.entries({
    window: win, document: { createElement: () => new ElementStub() },
    Element: ElementStub, HTMLElement: ElementStub,
  })) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  t.after(() => {
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const archived = [];
  const deleted = [];
  const api = initSidebarChatSwipeArchive({
    body, isBlocked: () => blocked,
    onArchive: (id) => {
      assert.equal(api.isInteracting(), false, 'release before triggering a list update');
      archived.push(id);
    },
    onDelete: (id) => deleted.push(id),
  });
  const event = (target, clientX) => ({
    target, clientX, clientY: 10, pointerId: 1, pointerType: 'touch', timeStamp: 100,
    preventDefault() {}, stopPropagation() {},
  });
  function swipe(id, { cancel = false, dx = 100 } = {}) {
    const row = new ElementStub(id);
    body.dispatch('pointerdown', event(row, 10));
    win.dispatch('pointermove', event(row, 110));
    win.dispatch(cancel ? 'pointercancel' : 'pointerup', event(row, 10 + dx));
    return row;
  }
  return { api, swipe, archived, deleted, body, win, event, ElementStub };
}

test('consecutive swipes archive immediately without running animation timers', (t) => {
  const h = swipeHarness(t);
  h.swipe('first');
  assert.deepEqual(h.archived, ['first']);
  h.swipe('second');
  assert.deepEqual(h.archived, ['first', 'second']);
  assert.equal(h.api.isInteracting(), false);
});

test('cancelled, blocked and delete gestures never archive a row', (t) => {
  const h = swipeHarness(t);
  h.swipe('cancelled', { cancel: true });
  h.swipe('delete', { dx: -100 });
  assert.deepEqual(h.archived, []);
  assert.deepEqual(h.deleted, ['delete']);
  const blocked = swipeHarness(t, { blocked: true });
  blocked.swipe('busy');
  assert.deepEqual(blocked.archived, []);
});

test('a lost pointer releases the render guard', (t) => {
  const h = swipeHarness(t);
  const row = new h.ElementStub('chat');
  h.body.dispatch('pointerdown', h.event(row, 10));
  assert.equal(h.api.isInteracting(), true);
  h.win.dispatch('lostpointercapture', h.event(row, 10));
  assert.equal(h.api.isInteracting(), false);
  assert.deepEqual(h.archived, []);
});

test('transferring implicit capture from a child to the row keeps the gesture alive', (t) => {
  const h = swipeHarness(t);
  const row = new h.ElementStub('chat');
  h.body.dispatch('pointerdown', h.event(row, 10));
  h.win.dispatch('pointermove', h.event(row, 110));
  h.win.dispatch('lostpointercapture', h.event(new h.ElementStub(), 110));
  assert.equal(h.api.isSwiping(), true);
  h.win.dispatch('pointerup', h.event(row, 110));
  assert.deepEqual(h.archived, ['chat']);
});
