import test from 'node:test';
import assert from 'node:assert/strict';
import { DesktopGestures } from '../app_front/features/devices/desktopGestures.js';

const touch = (pointerId, x, y) => ({ pointerType: 'touch', pointerId, clientX: x, clientY: y, button: 0 });
function fixture() {
  const sent = [];
  const g = new DesktopGestures({ send: (e) => sent.push(e), changed() {}, bounds: () => ({ left: 0, top: 0, width: 400, height: 240 }) });
  g.enabled = true;
  return { g, sent };
}

test('touchpad moves relative to cursor, taps click there and explicit drag stays held across strokes', () => {
  const { g, sent } = fixture(); g.mode = 'touchpad';
  g.down(touch(1, 20, 30)); g.move(touch(1, 60, 54)); g.up(touch(1, 60, 54));
  assert.deepEqual(g.position, { x: 0.6, y: 0.6 });
  assert.deepEqual(sent.map((e) => e.action), ['move']);
  g.down(touch(2, 300, 200)); g.up(touch(2, 300, 200));
  assert.deepEqual(sent.slice(-2).map((e) => [e.action, e.x, e.y]), [['down', 0.6, 0.6], ['up', 0.6, 0.6]]);
  g.toggleDrag(); g.down(touch(3, 100, 100)); g.move(touch(3, 130, 100)); g.up(touch(3, 130, 100));
  assert.equal(g.drag, true); assert.equal(sent.at(-1).action, 'move');
  g.toggleDrag(); assert.equal(sent.at(-1).action, 'up');
});

test('pinch zoom never clicks, suppresses the remaining finger, and stays bounded', () => {
  const { g, sent } = fixture();
  g.down(touch(1, 100, 100)); g.down(touch(2, 200, 100)); g.move(touch(2, 280, 100));
  assert.ok(g.scale > 1);
  g.up(touch(2, 280, 100)); g.move(touch(1, 130, 110)); g.up(touch(1, 130, 110));
  assert.deepEqual(sent, []);
  g.zoom(100); assert.equal(g.scale, 5);
  g.fit(); assert.deepEqual([g.scale, g.panX, g.panY], [1, 0, 0]);
  g.cancel();
});

test('direct dragging maps through zoom and releases on cancellation or switching mode', () => {
  const { g, sent } = fixture(); g.zoom(2, 200, 120);
  g.down(touch(1, 200, 120)); g.move(touch(1, 240, 120));
  assert.equal(sent[0].action, 'down'); assert.equal(sent[0].x, 0.5);
  assert.equal(sent[1].x, 0.55);
  g.setMode('touchpad'); assert.equal(sent.at(-1).type, 'release');
  assert.equal(g.points.size, 0); assert.equal(g.directDown, false);
});

test('parallel two-finger touchpad motion scrolls without clicking or zooming', () => {
  const { g, sent } = fixture(); g.mode = 'touchpad';
  g.down(touch(1, 100, 100)); g.down(touch(2, 200, 100));
  g.move(touch(1, 100, 125)); g.move(touch(2, 200, 125));
  g.up(touch(1, 100, 125)); g.up(touch(2, 200, 125));
  assert.equal(g.scale, 1);
  assert.deepEqual(sent.map((e) => e.action), ['wheel']);
});

test('long press sends one right click and suppresses the release tap', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { g, sent } = fixture();
  g.down(touch(1, 100, 100)); t.mock.timers.tick(550); g.up(touch(1, 100, 100));
  assert.deepEqual(sent.map((e) => [e.action, e.button]), [['down', 2], ['up', 2]]);
});

test('view-only navigation pans and zooms without remote input', () => {
  const { g, sent } = fixture(); g.enabled = false; g.zoom(2);
  g.down(touch(1, 100, 100)); g.move(touch(1, 130, 110)); g.up(touch(1, 130, 110));
  assert.equal(g.panX, -170); assert.deepEqual(sent, []);
});

test('zoomed touchpad follows the cursor near the edge without moving beyond the image', () => {
  const { g } = fixture(); g.mode = 'touchpad'; g.zoom(3);
  g.down(touch(1, 100, 100)); g.move(touch(1, 350, 100));
  assert.equal(g.cursor.x, 1); assert.equal(g.panX, -800);
  g.cancel();
});

test('watching centres the cursor, leaves small moves alone and stays inside the picture', () => {
  const { g } = fixture(); g.enabled = false; g.zoom(2);
  const seen = () => [g.cursor.x * 800 + g.panX, g.cursor.y * 480 + g.panY];
  g.cursor = { x: 0.7, y: 0.3 };
  assert.equal(g.centerCursor(), true);
  assert.deepEqual(seen().map(Math.round), [200, 120]);
  g.cursor = { x: 0.72, y: 0.3 };
  assert.equal(g.centerCursor(), false, 'a small move does not shake the picture');
  g.cursor = { x: 1, y: 1 }; g.centerCursor();
  assert.deepEqual([g.panX, g.panY], [-400, -240]);
  g.fit(); assert.equal(g.centerCursor(), false, 'nothing to move at 100%');
});

test('in full screen a zoomed picture uses the whole display and a fitting side stays centred', () => {
  // A 400x125 strip centred on a 400x800 phone screen.
  const g = new DesktopGestures({ send() {}, changed() {}, bounds: () => ({ left: 0, top: 337.5, width: 400, height: 125, view: { width: 400, height: 800 } }) });
  g.zoom(2);
  assert.deepEqual([g.panX, g.panY], [-200, -62.5], 'still shorter than the screen: centred');
  g.zoom(5); g.panX = 0; g.panY = 1000; g.constrain();
  assert.equal(337.5 + g.panY + 625, 712.5 + 0, 'height 625 still fits and stays centred');
  assert.ok(g.panX === 0);
  assert.deepEqual(g.normalize(200, 400), { x: 0.1, y: 0.5 });
  const wide = new DesktopGestures({ send() {}, changed() {}, bounds: () => ({ left: 0, top: 275, width: 400, height: 250, view: { width: 400, height: 800 } }) });
  wide.zoom(4); wide.panY = 1000; wide.constrain();
  assert.equal(wide.panY, -275, 'a taller picture may reach the top edge');
  wide.panY = -5000; wide.constrain();
  assert.equal(275 + wide.panY + 1000, 800, 'and the bottom edge');
});
