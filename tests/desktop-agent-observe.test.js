/**
 * Stage 3 of the desktop agent (C2-C5): the read-only observer of an agent session, one-step takeover,
 * forced frames that never clash with the agent's screenshots, and the workspace flag / application list.
 * The helper is a mock; the observer socket is a fake `ws`.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as auth from '../lib/auth.js';
import { handleDesktopStream, FRAME_HEADER_BYTES } from '../lib/desktop/stream.js';
import { monitorRegions } from '../lib/desktop/service.js';
import { setup, tick } from './helpers/desktop-agent-fixture.js';
import { normalizePolicy } from '../lib/browser/url-policy.js';
import { desktopAgentBannerView } from '../app_front/features/devices/desktopAgentBannerModel.js';
import { announceDesktopTakeover, consumeDesktopTakeover } from '../app_front/features/devices/desktopTakeover.js';

auth.setPassword('desktop-agent-observe-password');
const ownerId = () => auth.getSessionIdFromRequest(/** @type {any} */ ({ headers: { cookie: `cr_session=${auth.createSession()}` } }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');

function fakeSocket() {
  const ws = new EventEmitter();
  Object.assign(ws, { readyState: 1, sent: [], closed: null, bufferedAmount: 0,
    send(data) { ws.sent.push(data); },
    close(code) { ws.closed = code; ws.readyState = 3; ws.emit('close'); } });
  return ws;
}
const frames = (ws) => ws.sent.filter((m) => Buffer.isBuffer(m));
const messages = (ws) => ws.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m));
/** Waits (real time) until `check` holds; the observer paces itself with real timers. */
async function until(check, ms = 3000) { for (let i = 0; i < ms / 25 && !check(); i += 1) await sleep(25); }
const send = (ws, msg) => ws.emit('message', Buffer.from(JSON.stringify(msg)), false);

/** A manager with a granted agent session; the helper answers `frame` with `same` unless the frame is forced. */
async function granted(level = 'view') {
  const fx = setup();
  fx.helper.handlers.frame = (event) => (event.force ? { ok: true, jpeg: JPEG, cursorX: 0.4, cursorY: 0.6 } : { ok: true, same: true });
  const owner = auth.getSessionIdFromRequest(/** @type {any} */ ({ headers: { cookie: `cr_session=${auth.createSession()}` } }));
  fx.state.ownerActive = () => true;
  const result = await fx.grant({ level, ownerSessionId: owner });
  assert.equal(result.answered?.ok, true, JSON.stringify(result));
  return { fx, owner };
}

test('C1/C2: the observer gets forced JPEG frames of the agent session and can do nothing else', async () => {
  const { fx, owner } = await granted('control');
  try {
    const ws = fakeSocket();
    handleDesktopStream(ws, { owner, service: fx.service });
    send(ws, { type: 'hello', observe: true });
    await until(() => frames(ws).length >= 1);
    assert.deepEqual(messages(ws)[0], { type: 'ready', observe: true });
    assert.ok(frames(ws).length >= 1, 'a picture arrives without opening a second session');
    assert.equal(frames(ws)[0].readUInt8(0), 1, 'JPEG kind');
    assert.equal(frames(ws)[0].length, FRAME_HEADER_BYTES + Buffer.from(JPEG, 'base64').length);
    assert.equal(fx.launches.length, 1, 'no second helper');
    // Read-only: input, settings, a second hello and unknown frames never reach the service.
    const before = fx.helper.events.length;
    for (const msg of [{ type: 'input', event: { type: 'key', code: 13, down: true } }, { type: 'settings', settings: { fps: 60 } }, { type: 'control', enabled: true }, { type: 'hello', id: 'x' }]) send(ws, msg);
    await tick(4);
    assert.ok(messages(ws).filter((m) => m.type === 'error').length >= 3);
    assert.equal(fx.helper.events.slice(before).filter((e) => ['key', 'pointer', 'text', 'stream-start', 'stream-config', 'control'].includes(e.type)).length, 0);
    assert.equal(fx.helper.events.filter((e) => e.type === 'stream-start').length, 0, 'no stream, no monitor change');
    ws.close(1000);
  } finally { fx.cleanup(); }
});

test('C2: a signed-out browser, a manual session and a missing agent cannot be observed', async () => {
  const fx = setup();
  try {
    const owner = ownerId();
    // No agent session: refused and the socket closed.
    const none = fakeSocket();
    handleDesktopStream(none, { owner, service: fx.service });
    send(none, { type: 'hello', observe: true });
    await tick(3);
    assert.equal(none.closed, 4404);
    assert.throws(() => fx.service.observe({ frame() {}, state() {} }), { code: 'desktop-no-agent' });
    // A manual (non agent) session is not observable either.
    await fx.service.start(owner, { client: 'client-12345678' });
    assert.throws(() => fx.service.observe({ frame() {}, state() {} }), { code: 'desktop-no-agent' });
  } finally { fx.cleanup(); }
});

test('C4: observer frames and agent screenshots do not disturb each other', async () => {
  const { fx, owner } = await granted('view');
  try {
    const ws = fakeSocket();
    handleDesktopStream(ws, { owner, service: fx.service });
    send(ws, { type: 'hello', observe: true });
    await until(() => frames(ws).length >= 1);
    const watchedBefore = frames(ws).length;
    assert.ok(watchedBefore >= 1);
    // The agent still gets a full picture (forced), not the helper's "unchanged" marker.
    const shot = await fx.agent.screenshot('chat-1');
    assert.ok(shot.jpeg && shot.jpeg.length > 0);
    // Every observer request is forced as well, so the agent's captures cannot starve the observer.
    for (const event of fx.helper.events.filter((e) => e.type === 'frame')) assert.equal(event.force, true);
    // An unchanged screen is not sent again; a new picture is.
    const asked = fx.helper.events.filter((e) => e.type === 'frame').length;
    await until(() => fx.helper.events.filter((e) => e.type === 'frame').length > asked + 1);
    assert.equal(frames(ws).length, watchedBefore, 'a still screen costs no traffic');
    fx.helper.handlers.frame = () => ({ ok: true, jpeg: Buffer.from([0xff, 0xd8, 1, 0xff, 0xd9]).toString('base64'), cursorX: 0.4, cursorY: 0.6 });
    await until(() => frames(ws).length > watchedBefore);
    assert.ok(frames(ws).length > watchedBefore, 'the observer keeps receiving frames');
    ws.close(1000);
  } finally { fx.cleanup(); }
});

test('C1: closing the view does not interrupt the agent, and a new view can be opened again', async () => {
  const { fx, owner } = await granted('control');
  try {
    const first = fakeSocket();
    handleDesktopStream(first, { owner, service: fx.service });
    send(first, { type: 'hello', observe: true });
    await tick(6);
    first.close(1000);
    assert.equal(fx.agent.state('chat-1').active, true, 'the consent survives');
    const again = fakeSocket();
    handleDesktopStream(again, { owner, service: fx.service });
    send(again, { type: 'hello', observe: true });
    assert.deepEqual(messages(again)[0], { type: 'ready', observe: true });
    for (let i = 0; i < 20 && !frames(again).length; i += 1) await sleep(50);
    assert.ok(frames(again).length >= 1);
    assert.ok(!fx.helper.closed, 'the helper stayed up');
    again.close(1000);
  } finally { fx.cleanup(); }
});

test('observing does not extend the consent and at most three viewers attach', async () => {
  const { fx, owner } = await granted('view');
  try {
    const until = fx.agent.state('chat-1').consent.until;
    const sockets = [];
    for (let i = 0; i < 4; i += 1) {
      const ws = fakeSocket();
      handleDesktopStream(ws, { owner, service: fx.service });
      send(ws, { type: 'hello', observe: true });
      sockets.push(ws);
    }
    await tick(8);
    assert.equal(sockets.filter((ws) => ws.closed !== null).length, 1, 'the fourth viewer is refused');
    assert.equal(fx.agent.state('chat-1').consent.until, until);
    for (const ws of sockets) ws.close(1000);
  } finally { fx.cleanup(); }
});

test('C3: takeover closes the viewers, rejects the agent\'s next action and the owner starts a session at once', async () => {
  const { fx, owner } = await granted('control');
  try {
    const ws = fakeSocket();
    handleDesktopStream(ws, { owner, service: fx.service });
    send(ws, { type: 'hello', observe: true });
    await tick(6);
    const pending = fx.agent.takeover({ ownerSessionId: owner });
    // The lock comes off one grace period after the helper confirmed the release (fake clock).
    await tick(6); await fx.clock.advance(1500);
    const state = await pending;
    assert.equal(state.active, false);
    assert.equal(state.lock, 'inactive');
    assert.equal(ws.closed, 4410, 'the viewer learns that the session ended');
    await assert.rejects(fx.agent.act('chat-1', { op: 'key', key: 13 }), (err) => ['desktop-no-consent', 'session-expired'].includes(err?.code));
    // The owner's regular session starts without retrying.
    const started = await fx.service.start(owner, { client: 'client-12345678' });
    assert.ok(started.id);
    assert.equal(fx.service.status(owner).session, 'own');
  } finally { fx.cleanup(); }
});

test('C3: the takeover glue is single use and the banner offers Watch and Take over until the consent ends', () => {
  assert.equal(consumeDesktopTakeover(), false);
  const events = [];
  globalThis.window = /** @type {any} */ ({ dispatchEvent: (event) => { events.push(event.type); return true; } });
  globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(type) { this.type = type; } };
  announceDesktopTakeover();
  assert.deepEqual(events, ['cretli:desktop-takeover']);
  assert.equal(consumeDesktopTakeover(), true);
  assert.equal(consumeDesktopTakeover(), false);
  delete globalThis.window;
  const consent = { level: 'control', paused: false, ending: false };
  for (const paused of [false, true]) {
    const view = desktopAgentBannerView({ active: true, lock: 'active', consent: { ...consent, paused } });
    assert.equal(view.canObserve && view.canTakeover, true);
  }
  const ending = desktopAgentBannerView({ active: true, lock: 'releasing', consent: { ...consent, ending: true } });
  assert.equal(ending.canObserve || ending.canTakeover, false);
  assert.equal(desktopAgentBannerView({ active: false, consent: null }).canTakeover, false);
});

test('C5: switching the flag off ends a paused or view-only consent; the application list is stored normalised', async () => {
  for (const mode of ['paused-control', 'view']) {
    const { fx, owner } = await granted(mode === 'view' ? 'view' : 'control');
    try {
      if (mode === 'paused-control') { await fx.agent.pause({ ownerSessionId: owner }); await tick(6); assert.equal(fx.agent.state('chat-1').consent.paused, true); }
      fx.state.policy = false;
      const ended = fx.agent.policyChanged();
      await tick(6); await fx.clock.advance(1500);
      await ended;
      assert.equal(fx.agent.state('chat-1').active, false, `${mode}: consent ended`);
      assert.equal(fx.agent.lockState(), 'inactive');
    } finally { fx.cleanup(); }
  }
  const stored = normalizePolicy({ allowDesktopControl: true, desktopAllowedApps: [' Notepad ', 'C:\\Windows\\Code.EXE', '../evil', 'notepad.exe', ''] });
  assert.equal(stored.allowDesktopControl, true);
  assert.deepEqual(stored.desktopAllowedApps, ['notepad.exe', 'code.exe', 'evil.exe']); // a path is cut down to its file name, never kept
});

test('R2A1-G2: a failing observer frame never stops the agent session or the consent', async () => {
  const { fx, owner } = await granted('control');
  try {
    fx.helper.handlers.frame = (event) => { if (event.force && fx.failFrames) throw Object.assign(new Error('boom'), { code: 'helper-exited' }); return { ok: true, jpeg: JPEG }; };
    fx.failFrames = true;
    const ws = fakeSocket();
    handleDesktopStream(ws, { owner, service: fx.service });
    send(ws, { type: 'hello', observe: true });
    await until(() => fx.helper.events.filter((e) => e.type === 'frame').length >= 2, 2000);
    assert.ok(fx.helper.events.filter((e) => e.type === 'frame').length >= 1, 'the observer tried');
    assert.equal(fx.agent.state('chat-1').active, true, 'consent survives');
    assert.equal(fx.helper.closed, false, 'the helper was not closed');
    ws.close(1000);
  } finally { fx.cleanup(); }
});

test('a watcher may ask for quality and rate within limits, and learns where the monitors are', async () => {
  const { fx, owner } = await granted('view');
  try {
    const ws = fakeSocket();
    handleDesktopStream(ws, { owner, service: fx.service });
    send(ws, { type: 'hello', observe: true, settings: { fps: 1000, quality: 82, maxSize: 99999 } });
    await until(() => frames(ws).length >= 1);
    const frame = fx.helper.events.find((e) => e.type === 'frame');
    assert.deepEqual([frame.quality, frame.maxSize, frame.force], [82, 3840, true]);
    ws.close(1000);
    const odd = fakeSocket();
    handleDesktopStream(odd, { owner, service: fx.service });
    send(odd, { type: 'hello', observe: true, settings: 'nonsense' });
    await until(() => frames(odd).length >= 1);
    assert.equal(fx.helper.events.filter((e) => e.type === 'frame').at(-1).maxSize, 1280);
    odd.close(1000);
  } finally { fx.cleanup(); }
  const monitors = [{ id: 'A', x: 0, y: 0, width: 1000, height: 500 }, { id: 'B', x: 1000, y: 0, width: 3000, height: 1000 }];
  assert.deepEqual(monitorRegions({ monitors, monitor: '' }), [{ id: 'A', x: 0, y: 0, w: 0.25, h: 0.5 }, { id: 'B', x: 0.25, y: 0, w: 0.75, h: 1 }]);
  assert.deepEqual(monitorRegions({ monitors, monitor: 'A' }), [], 'the picture already shows one monitor');
  assert.deepEqual(monitorRegions({ monitors: monitors.slice(0, 1) }), []);
  assert.deepEqual(monitorRegions(undefined), []);
});
