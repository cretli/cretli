import test from 'node:test';
import assert from 'node:assert/strict';
import {
  captureSidebarFlipSnapshot,
  playSidebarFlipAnimation,
  cancelSidebarRowFlipAnimation,
  SIDEBAR_FLIP_DURATION_MS,
  SIDEBAR_FLIP_EASING,
} from '../app_front/features/sidebar/sidebarRowFlipAnimation.js';

function makeElement({
  classes = [],
  attrs = {},
  top = 0,
  height = 46,
  workspace = null,
} = {}) {
  const classSet = new Set(classes);
  const animations = [];
  const el = {
    _top: top,
    _height: height,
    _animations: animations,
    classList: {
      contains: (name) => classSet.has(name),
      add: (name) => classSet.add(name),
      remove: (name) => classSet.delete(name),
    },
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    closest: (selector) => (selector === '.sidebar-workspace' ? workspace : null),
    getBoundingClientRect: () => ({
      top: el._top,
      bottom: el._top + el._height,
      height: el._height,
      width: 320,
    }),
    animate(keyframes, options) {
      const anim = {
        keyframes,
        options,
        cancelled: false,
        onfinish: null,
        oncancel: null,
        cancel() {
          this.cancelled = true;
          this.oncancel?.();
        },
        finish() {
          this.onfinish?.();
        },
      };
      animations.push(anim);
      return anim;
    },
  };
  return el;
}

function makeBody({ height = 500, workspaces = [], tracked = [] } = {}) {
  return {
    getBoundingClientRect: () => ({ top: 0, bottom: height, height, width: 320 }),
    querySelectorAll(selector) {
      if (selector === '.sidebar-workspace.is-collapsed') {
        return workspaces.filter((ws) => ws.classList.contains('is-collapsed'));
      }
      return tracked;
    },
    setTracked(next) {
      tracked = next;
    },
  };
}

function withMatchMedia(t, reduced) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    writable: true,
    value: {
      matchMedia: (query) => ({
        matches: reduced && query === '(prefers-reduced-motion: reduce)',
      }),
    },
  });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'window', saved);
    else delete globalThis.window;
  });
}

test('archiving a chat row animates surviving rows below it smoothly upward', (t) => {
  withMatchMedia(t, false);
  const ws = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const rowA = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'a' }, top: 40, workspace: ws });
  const rowB = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'b' }, top: 86, workspace: ws });
  const rowC = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'c' }, top: 132, workspace: ws });
  const rowD = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'd' }, top: 178, workspace: ws });
  const body = makeBody({ workspaces: [ws], tracked: [rowA, rowB, rowC, rowD] });

  const snapshot = captureSidebarFlipSnapshot(body);
  assert.ok(snapshot);

  // Archive rowB: rowC and rowD move up by 46px; rowA stays put.
  rowC._top = 86;
  rowD._top = 132;
  body.setTracked([rowA, rowC, rowD]);

  const count = playSidebarFlipAnimation(body, snapshot);
  assert.equal(count, 2);
  assert.equal(rowA._animations.length, 0);
  assert.equal(rowC._animations.length, 1);
  assert.equal(rowD._animations.length, 1);
  assert.deepEqual(rowC._animations[0].keyframes, [
    { transform: 'translateY(46.0px)' },
    { transform: 'translateY(0)' },
  ]);
  assert.deepEqual(rowC._animations[0].options, {
    duration: SIDEBAR_FLIP_DURATION_MS,
    easing: SIDEBAR_FLIP_EASING,
  });
});

test('archiving a collapsed settled-subchat group animates rows below it', (t) => {
  withMatchMedia(t, false);
  const ws = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const group = makeElement({
    classes: ['sidebar-subchat-group'],
    attrs: { 'data-sidebar-key': 'ws-1', 'data-parent-id': 'p1' },
    top: 86,
    height: 36,
    workspace: ws,
  });
  const rowBelow = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'next' }, top: 122, workspace: ws });
  const body = makeBody({ workspaces: [ws], tracked: [group, rowBelow] });

  const snapshot = captureSidebarFlipSnapshot(body);
  assert.ok(snapshot);

  rowBelow._top = 86;
  body.setTracked([rowBelow]);

  const count = playSidebarFlipAnimation(body, snapshot);
  assert.equal(count, 1);
  assert.deepEqual(rowBelow._animations[0].keyframes, [
    { transform: 'translateY(36.0px)' },
    { transform: 'translateY(0)' },
  ]);
});

test('rapid consecutive archives cancel in-flight animation before measuring and retarget cleanly', (t) => {
  withMatchMedia(t, false);
  const ws = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const rowA = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'a' }, top: 40, workspace: ws });
  const rowB = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'b' }, top: 86, workspace: ws });
  const rowC = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'c' }, top: 132, workspace: ws });
  const body = makeBody({ workspaces: [ws], tracked: [rowA, rowB, rowC] });

  // First archive removes rowA.
  const snap1 = captureSidebarFlipSnapshot(body);
  rowB._top = 40;
  rowC._top = 86;
  body.setTracked([rowB, rowC]);
  assert.equal(playSidebarFlipAnimation(body, snap1), 2);
  const firstAnimC = rowC._animations[0];
  assert.equal(firstAnimC.cancelled, false);

  // Mid-flight, rowC is visually at 108px (22px below its layout top of 86px).
  rowC._top = 108;
  const snap2 = captureSidebarFlipSnapshot(body);

  // Second archive removes rowB; cancelling firstAnimC reveals rowC's true final top of 40px.
  firstAnimC.oncancel = () => {
    rowC._top = 40;
  };
  body.setTracked([rowC]);
  assert.equal(playSidebarFlipAnimation(body, snap2), 1);
  assert.equal(firstAnimC.cancelled, true);
  assert.equal(rowC._animations.length, 2);
  assert.deepEqual(rowC._animations[1].keyframes, [
    { transform: 'translateY(68.0px)' },
    { transform: 'translateY(0)' },
  ]);
});

test('collapsing a workspace does not trigger row-removal FLIP animation', (t) => {
  withMatchMedia(t, false);
  const ws1 = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const ws2 = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-2' } });
  const row1 = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'a' }, top: 40, workspace: ws1 });
  const header2 = makeElement({ classes: ['sidebar-workspace-header'], top: 100, workspace: ws2 });
  const body = makeBody({ workspaces: [ws1, ws2], tracked: [row1, header2] });

  const snapshot = captureSidebarFlipSnapshot(body);
  assert.ok(snapshot);

  ws1.classList.add('is-collapsed');
  header2._top = 40;
  body.setTracked([header2]);

  assert.equal(playSidebarFlipAnimation(body, snapshot), 0);
  assert.equal(header2._animations.length, 0);
});

test('prefers-reduced-motion skips FLIP capture and playback', (t) => {
  withMatchMedia(t, true);
  const ws = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const row = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'a' }, top: 40, workspace: ws });
  const body = makeBody({ workspaces: [ws], tracked: [row] });

  assert.equal(captureSidebarFlipSnapshot(body), null);
});

test('cancelSidebarRowFlipAnimation cancels an active animation on swipe handoff', (t) => {
  withMatchMedia(t, false);
  const ws = makeElement({ classes: ['sidebar-workspace'], attrs: { 'data-sidebar-key': 'ws-1' } });
  const rowA = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'a' }, top: 40, workspace: ws });
  const rowB = makeElement({ classes: ['sidebar-chat-item'], attrs: { 'data-chat-id': 'b' }, top: 86, workspace: ws });
  const body = makeBody({ workspaces: [ws], tracked: [rowA, rowB] });

  const snap = captureSidebarFlipSnapshot(body);
  rowB._top = 40;
  body.setTracked([rowB]);
  assert.equal(playSidebarFlipAnimation(body, snap), 1);
  assert.equal(rowB._animations[0].cancelled, false);

  cancelSidebarRowFlipAnimation(rowB);
  assert.equal(rowB._animations[0].cancelled, true);
});
