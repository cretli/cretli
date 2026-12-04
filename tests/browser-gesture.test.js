import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserGestureController, gestureScrollDelta, hasGestureMoved } from '../app_front/features/browser/browserGesture.js';

test('gesture tap slop uses distance from the initial pointer position', () => {
  assert.equal(hasGestureMoved({ x: 10, y: 10 }, { x: 16, y: 17 }, 10), false);
  assert.equal(hasGestureMoved({ x: 10, y: 10 }, { x: 18, y: 18 }, 10), true);
});

test('finger drag maps to oppositely signed page scroll at preview scale', () => {
  assert.deepEqual(gestureScrollDelta(4, -12, 2), { deltaX: -8, deltaY: 24 });
});

function createController() {
  const scrolls = [];
  const taps = [];
  const frames = new Map();
  let nextFrame = 0;
  let captureActive = false;
  const target = {
    setPointerCapture() { captureActive = true; },
    hasPointerCapture() { return captureActive; },
    releasePointerCapture() { captureActive = false; },
  };
  const controller = createBrowserGestureController({
    getPoint: (event) => event.point,
    getScale: () => 2,
    enqueueScroll: (...args) => scrolls.push(args),
    sendTap: (...args) => taps.push(args),
    tapSlopPx: 10,
    requestFrame: (callback) => { const id = ++nextFrame; frames.set(id, callback); return id; },
    cancelFrame: (id) => frames.delete(id),
  });
  return { controller, scrolls, taps, frames, target, loseCapture: () => { captureActive = false; } };
}

function pointer(pointerId, x, y, { pointerType = 'touch', button = 0, target = {} } = {}) {
  return {
    pointerId, pointerType, button, point: { x, y }, target,
    preventDefault() {},
  };
}

test('pointercancel does not tap and pointerup flushes the final queued drag delta', () => {
  const { controller, scrolls, taps, frames } = createController();
  controller.down(pointer(1, 20, 20));
  controller.move(pointer(1, 20, 40));
  controller.cancel(pointer(1, 20, 40));
  assert.equal(taps.length, 0);
  assert.deepEqual(scrolls, [[0, -40, { x: 20, y: 40 }]]);
  assert.equal(frames.size, 0);

  controller.down(pointer(2, 10, 10));
  controller.move(pointer(2, 10, 30));
  controller.up(pointer(2, 10, 30));
  assert.equal(scrolls.length, 2);
  assert.deepEqual(scrolls[1], [0, -40, { x: 10, y: 30 }]);
  assert.equal(taps.length, 0);
});

test('a second pointer cannot replace the first pointer gesture', () => {
  const { controller, scrolls, taps } = createController();
  controller.down(pointer(1, 10, 10));
  controller.down(pointer(2, 100, 100));
  controller.move(pointer(2, 100, 140));
  controller.up(pointer(2, 100, 140));
  assert.equal(scrolls.length, 0);
  assert.equal(taps.length, 0);
  controller.up(pointer(1, 10, 10));
  assert.deepEqual(taps, [[{ x: 10, y: 10 }, 'left']]);
});

test('mouse right button sends a right tap on release without scrolling', () => {
  const { controller, scrolls, taps } = createController();
  controller.down(pointer(1, 13, 17, { pointerType: 'mouse', button: 2 }));
  controller.move(pointer(1, 80, 90, { pointerType: 'mouse', button: 2 }));
  controller.up(pointer(1, 80, 90, { pointerType: 'mouse', button: 2 }));
  assert.equal(scrolls.length, 0);
  assert.deepEqual(taps, [[{ x: 13, y: 17 }, 'right']]);
});

test('mouse left button sends a left tap at the press point', () => {
  const { controller, taps } = createController();
  controller.down(pointer(2, 90, 90));
  controller.down(pointer(1, 13, 17, { pointerType: 'mouse', button: 0 }));
  controller.up(pointer(1, 14, 18, { pointerType: 'mouse', button: 0 }));
  assert.deepEqual(taps, [[{ x: 13, y: 17 }, 'left']]);
});

test('a repeated pointerdown recovers stale state and lost capture cancels without tapping', () => {
  const { controller, scrolls, taps, target, loseCapture } = createController();
  controller.down(pointer(7, 10, 10, { target }));
  controller.down(pointer(7, 30, 30, { target }));
  controller.up(pointer(7, 30, 30, { target }));
  assert.deepEqual(taps, [[{ x: 30, y: 30 }, 'left']]);

  controller.down(pointer(8, 10, 10, { target }));
  loseCapture();
  controller.down(pointer(9, 20, 20, { target }));
  controller.move(pointer(9, 20, 40, { target }));
  controller.up(pointer(9, 20, 40, { target }));
  assert.deepEqual(scrolls, [[0, -40, { x: 20, y: 40 }]]);

  controller.down(pointer(10, 50, 50, { target }));
  controller.cancel(pointer(10, 50, 50, { target }));
  assert.deepEqual(taps, [[{ x: 30, y: 30 }, 'left']]);
});
