import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as auth from '../lib/auth.js';
import { createDesktopService, validateStreamSettings } from '../lib/desktop/service.js';
import { encodeFrame, handleDesktopStream, FRAME_HEADER_BYTES, isDesktopStreamPath } from '../lib/desktop/stream.js';

/** Fake helper that records commands and lets the test push stream events. */
function streamHelper() {
  const helper = { events: [], listener: null, closed: false,
    onEvent(fn) { this.listener = fn; },
    async call(event) { this.events.push(event); return { ok: true }; },
    close() { this.closed = true; },
    emit(event) { this.listener?.(event); } };
  return helper;
}

function fakeSocket() {
  const ws = new EventEmitter();
  Object.assign(ws, { readyState: 1, sent: [], closed: null,
    send(data) { ws.sent.push(data); },
    close(code) { ws.closed = code; ws.readyState = 3; ws.emit('close'); } });
  return ws;
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Session id (not the cookie token) of a fresh owner login. */
auth.setPassword('desktop-stream-password');
const ownerId = () => auth.getSessionIdFromRequest(/** @type {any} */ ({ headers: { cookie: `cr_session=${auth.createSession()}` } }));

test('stream frames carry a 20-byte header with kind, keyframe flag, sequence, cursor and time', () => {
  const frame = encodeFrame({ kind: 'h264', key: true, seq: 7, timestamp: 1234, data: Buffer.from([0xff, 0xd8]), cursorX: 0.25, cursorY: NaN });
  assert.equal(frame.length, FRAME_HEADER_BYTES + 2);
  assert.equal(frame.readUInt8(0), 2);
  assert.equal(frame.readUInt8(1), 1);
  assert.equal(frame.readUInt32LE(4), 7);
  assert.equal(frame.readFloatLE(8), 0.25);
  assert.equal(frame.readFloatLE(12), -1);
  assert.equal(frame.readUInt32LE(16), 1234);
  assert.ok(isDesktopStreamPath('/ws-desktop'));
  assert.ok(!isDesktopStreamPath('/ws'));
  assert.deepEqual(validateStreamSettings({ fps: 999, quality: 1 }), { fps: 60, quality: 20, maxSize: 1280, format: 'jpeg' });
  assert.equal(validateStreamSettings({ format: 'h264' }).format, 'h264');
  assert.equal(validateStreamSettings({ format: 'vp9' }).format, 'jpeg');
});

test('service stream forwards helper events, returns credits and stops cleanly', async () => {
  const helper = streamHelper();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  const { id } = await service.start('owner');
  const frames = [], states = [];
  const sink = { frame: (f) => frames.push(f), state: (s) => states.push(s) };
  await service.streamStart('owner', id, { fps: 30, quality: 50, maxSize: 960 }, sink, 2);
  assert.deepEqual(helper.events.at(-1), { type: 'stream-start', fps: 30, quality: 50, maxSize: 960, credits: 2 });
  helper.emit({ ev: 'frame', seq: 1, jpeg: Buffer.from('abc').toString('base64'), cursorX: 0.5, cursorY: 0.5 });
  helper.emit({ ev: 'state', state: 'locked' });
  helper.emit({ ev: 'state', state: 'bogus' });
  assert.equal(frames[0].data.toString(), 'abc');
  assert.equal(frames[0].kind, 'jpeg');
  assert.deepEqual(states, ['locked']);
  await service.streamAck('owner', id, 99);
  assert.deepEqual(helper.events.at(-1), { type: 'stream-credit', count: 4 });
  await assert.rejects(service.streamAck('other', id), { code: 'session-expired' });
  await service.streamStop('owner', id, sink);
  assert.equal(helper.events.at(-1).type, 'stream-stop');
  helper.emit({ ev: 'frame', seq: 2, jpeg: '', cursorX: 0, cursorY: 0 });
  assert.equal(frames.length, 1);
  service.stop('owner', id);
  assert.equal(helper.closed, true);
});

test('stream socket binds to the owner session, forwards input and closes with the session', async (t) => {
  const owner = ownerId();
  const helper = streamHelper();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  t.after(() => service.dispose());
  const { id } = await service.start(owner);
  await service.control(owner, id, true);
  const ws = fakeSocket();
  handleDesktopStream(ws, { owner, service });
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'hello', id, settings: { fps: 0 } })), false);
  await tick(); await tick();
  assert.deepEqual(JSON.parse(ws.sent.at(-1)), { type: 'ready' });
  helper.emit({ ev: 'frame', seq: 3, jpeg: Buffer.from('jpg').toString('base64'), cursorX: 0.1, cursorY: 0.2 });
  const binary = ws.sent.at(-1);
  assert.ok(Buffer.isBuffer(binary));
  assert.equal(binary.subarray(FRAME_HEADER_BYTES).toString(), 'jpg');
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', event: { type: 'key', key: 65, down: true } })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'input', event: { type: 'exec', text: 'calc' } })), false);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'ack' })), false);
  await tick(); await tick();
  assert.ok(helper.events.some((e) => e.type === 'key' && e.key === 65));
  assert.ok(!helper.events.some((e) => e.type === 'exec'));
  assert.ok(ws.sent.some((m) => typeof m === 'string' && JSON.parse(m).code === 'invalid-input'));
  assert.ok(helper.events.some((e) => e.type === 'stream-credit'));
  service.stop(owner, id);
  assert.equal(ws.closed, 4410);
});

test('stream socket refuses a foreign session id and binary or oversized messages', async (t) => {
  const owner = ownerId();
  const helper = streamHelper();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper });
  t.after(() => service.dispose());
  const { id } = await service.start(owner);
  const stranger = fakeSocket();
  handleDesktopStream(stranger, { owner: ownerId(), service });
  stranger.emit('message', Buffer.from(JSON.stringify({ type: 'hello', id })), false);
  await tick(); await tick();
  assert.equal(stranger.closed, 4410);
  assert.ok(!helper.events.some((e) => e.type === 'stream-start'));
  const binary = fakeSocket();
  handleDesktopStream(binary, { owner, service });
  binary.emit('message', Buffer.from([1, 2, 3]), true);
  assert.equal(binary.closed, 1009);
  const big = fakeSocket();
  handleDesktopStream(big, { owner, service });
  big.emit('message', Buffer.from('x'.repeat(70 * 1024)), false);
  assert.equal(big.closed, 1009);
});

/** Fake ffmpeg: the test drives config, frames and exit. */
function fakeVideo({ available = true } = {}) {
  const v = { started: [], stopped: 0, on: null,
    status: () => ({ available, encoder: 'h264_nvenc' }),
    detect: async () => (available ? { available: true, ffmpeg: 'ffmpeg.exe', encoder: 'h264_nvenc' } : { available: false, reason: 'ffmpeg-missing' }),
    start(options, on) { v.started.push(options); v.on = on; return { stop: () => { v.stopped++; } }; } };
  return v;
}

function displayHelper(display = { id: 'D1', primary: true, width: 1080, height: 2256 }) {
  const helper = streamHelper();
  helper.call = async (event) => {
    helper.events.push(event);
    if (event.type === 'display-list') return { ok: true, display: { displays: [display], selected: null } };
    if (event.type === 'cursor') return { ok: true, cursorX: 0.3, cursorY: 0.4 };
    return { ok: true };
  };
  return helper;
}

test('H.264 stream: config first, keyframe gate, congestion drops deltas until a keyframe', async (t) => {
  const helper = displayHelper(), video = fakeVideo();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, video });
  t.after(() => service.dispose());
  const { id } = await service.start('owner');
  const frames = [], configs = [], states = [], cursors = [];
  let backlog = 0;
  const sink = { frame: (f) => frames.push(f), state: (s) => states.push(s), video: (c) => configs.push(c), cursor: (x, y) => cursors.push([x, y]), backlog: () => backlog };
  await service.streamStart('owner', id, { format: 'h264', fps: 30, quality: 82, maxSize: 2560 }, sink);
  assert.deepEqual(video.started[0], { ffmpeg: 'ffmpeg.exe', encoder: 'h264_nvenc', fps: 30, bitrate: 8000, width: 1080, height: 2256, native: true });
  assert.ok(!helper.events.some((e) => e.type === 'stream-start'));
  video.on.config({ codec: 'avc1.640032', description: Buffer.from([1, 2, 3]) });
  assert.deepEqual(configs[0], { codec: 'avc1.640032', description: 'AQID', width: 1080, height: 2256, encoder: 'h264_nvenc' });
  video.on.frame({ key: false, timestamp: 1, data: Buffer.from('p') });
  assert.equal(frames.length, 0, 'a delta before the first keyframe is useless to the decoder');
  video.on.frame({ key: true, timestamp: 2, data: Buffer.from('i') });
  for (let i = 0; i < 8; i++) video.on.frame({ key: false, timestamp: 3 + i, data: Buffer.from('p') });
  assert.equal(frames.length, 9, 'unacknowledged frames alone never throttle the stream');
  backlog = 10 * 1024 * 1024;
  video.on.frame({ key: false, timestamp: 20, data: Buffer.from('p') });
  backlog = 0;
  video.on.frame({ key: false, timestamp: 21, data: Buffer.from('p') });
  assert.equal(frames.length, 9, 'after a socket backlog only a keyframe resumes the stream');
  const stats = service.streamStats('owner', id);
  assert.equal(stats.format, 'h264');
  assert.equal(stats.dropped, 3, 'the delta before the first keyframe counts as dropped too');
  video.on.frame({ key: true, timestamp: 22, data: Buffer.from('i') });
  assert.equal(frames.at(-1).key, true);
  assert.equal(frames.at(-1).kind, 'h264');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(cursors[0], [0.3, 0.4]);
  video.on.exit('video-failed', 'gone');
  await tick(); await tick();
  assert.deepEqual(states, ['video-failed'], 'ffmpeg ending on the normal desktop is a real failure');
});

test('H.264 stream refuses a missing ffmpeg and a virtual monitor; config switch restarts the encoder', async (t) => {
  const missing = createDesktopService({ enabled: true, supported: true, launch: () => displayHelper(), video: fakeVideo({ available: false }) });
  t.after(() => missing.dispose());
  const a = await missing.start('owner');
  await assert.rejects(missing.streamStart('owner', a.id, { format: 'h264' }, { frame() {}, state() {} }), { code: 'video-unavailable' });
  const virtual = createDesktopService({ enabled: true, supported: true, launch: () => displayHelper({ id: 'V', primary: false, width: 800, height: 600 }), video: fakeVideo() });
  t.after(() => virtual.dispose());
  const b = await virtual.start('owner');
  await assert.rejects(virtual.streamStart('owner', b.id, { format: 'h264' }, { frame() {}, state() {} }), { code: 'video-display-unsupported' });
  const helper = displayHelper(), video = fakeVideo();
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, video });
  t.after(() => service.dispose());
  const c = await service.start('owner');
  await service.streamStart('owner', c.id, { format: 'h264', quality: 45, maxSize: 960 }, { frame() {}, state() {}, video() {} });
  assert.deepEqual([video.started[0].width, video.started[0].height, video.started[0].bitrate, video.started[0].fps], [458, 960, 2500, 60]);
  await service.streamConfig('owner', c.id, { format: 'jpeg', fps: 15 });
  assert.equal(video.stopped, 1);
  assert.deepEqual(helper.events.at(-1), { type: 'stream-start', fps: 15, quality: 70, maxSize: 1280, credits: 2 });
});

test('H.264 pauses for the secure desktop: JPEG from the helper, then the encoder restarts on Default', async (t) => {
  const helper = displayHelper(), video = fakeVideo();
  let desktop = 'Default';
  const base = helper.call;
  helper.call = async (event) => {
    if (event.type === 'cursor') { helper.events.push(event); return { ok: true, cursorX: 0.3, cursorY: 0.4, desktop }; }
    if (event.type === 'desktop') { helper.events.push(event); return { ok: true, desktop }; }
    if (event.type === 'ping') { helper.events.push(event); return { ok: true, system: true }; }
    return base(event);
  };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, video });
  t.after(() => service.dispose());
  const { id, secure } = await service.start('owner');
  assert.equal(secure, true, 'a helper running as SYSTEM is reported to the page');
  const frames = [], states = [], desktops = [], configs = [];
  const sink = { frame: (f) => frames.push(f), state: (s) => states.push(s), video: (c) => configs.push(c), desktop: (n) => desktops.push(n), cursor() {}, backlog: () => 0 };
  await service.streamStart('owner', id, { format: 'h264', fps: 60, quality: 70, maxSize: 2560 }, sink);
  desktop = 'Winlogon';
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(video.stopped, 1, 'ffmpeg stops while the UAC prompt is shown');
  assert.deepEqual(helper.events.filter((e) => e.type === 'stream-start').at(-1), { type: 'stream-start', fps: 30, quality: 70, maxSize: 2560, credits: 2 });
  assert.deepEqual(desktops, ['Winlogon']);
  helper.emit({ ev: 'frame', seq: 1, jpeg: Buffer.from('uac').toString('base64'), cursorX: 0.5, cursorY: 0.5 });
  assert.equal(frames.at(-1).kind, 'jpeg');
  await service.streamAck('owner', id, 1);
  assert.equal(helper.events.at(-1).type, 'stream-credit', 'JPEG credits go to the helper while video is paused');
  assert.ok(!states.includes('video-failed'));
  desktop = 'Default';
  helper.emit({ ev: 'desktop', name: 'Default' });
  await tick(); await tick(); await tick();
  assert.equal(video.started.length, 2, 'the encoder restarts on the user desktop');
  assert.ok(helper.events.some((e) => e.type === 'stream-stop'));
  assert.deepEqual(desktops, ['Winlogon', 'Default']);
});

test('ffmpeg exiting on the secure desktop of a user-level helper is not a video failure', async (t) => {
  const helper = displayHelper(), video = fakeVideo();
  const base = helper.call;
  helper.call = async (event) => {
    if (event.type === 'desktop') { helper.events.push(event); throw Object.assign(new Error('desktop-unavailable'), { code: 'desktop-unavailable' }); }
    return base(event);
  };
  const service = createDesktopService({ enabled: true, supported: true, launch: () => helper, video });
  t.after(() => service.dispose());
  const { id, secure } = await service.start('owner');
  assert.equal(secure, false);
  const states = [];
  const sink = { frame() {}, state: (s) => states.push(s), video() {}, desktop() {}, cursor() {}, backlog: () => 0 };
  await service.streamStart('owner', id, { format: 'h264' }, sink);
  video.on.exit('video-failed', 'access lost');
  await tick(); await tick(); await tick();
  assert.ok(helper.events.some((e) => e.type === 'stream-start'), 'the helper JPEG stream takes over');
  helper.emit({ ev: 'state', state: 'locked' });
  assert.deepEqual(states, ['locked']);
  helper.emit({ ev: 'state', state: 'live', desktop: 'Default' });
  await tick(); await tick(); await tick();
  assert.equal(video.started.length, 2);
});

test('the SYSTEM service is used when installed and current; a failing relay falls back to the user helper', async (t) => {
  const launches = [];
  const tokens = [];
  const launch = ({ relay = false, token = null } = {}) => {
    launches.push(relay);
    if (relay) tokens.push(token);
    const helper = streamHelper();
    if (relay) helper.call = async () => { throw Object.assign(new Error('helper-unavailable'), { code: 'helper-unavailable' }); };
    return helper;
  };
  const quiet = { warn() {}, info() {} };
  const service = createDesktopService({ enabled: true, supported: true, launch, secure: { status: () => ({ installed: true, current: true, outdated: [], enabled: true }), token: () => 'cretli-token' }, log: quiet });
  t.after(() => service.dispose());
  const { id, secure } = await service.start('owner');
  assert.ok(id);
  assert.equal(secure, false);
  assert.deepEqual(launches, [true, false]);
  assert.deepEqual(tokens, ['cretli-token'], 'the relay presents Cretli\'s token');
  const outdated = createDesktopService({ enabled: true, supported: true, launch, secure: { status: () => ({ installed: true, current: false, outdated: ['cretli-desktop-worker.cs'], enabled: true }), token: () => 'cretli-token' }, log: quiet });
  t.after(() => outdated.dispose());
  launches.length = 0;
  await outdated.start('owner');
  assert.deepEqual(launches, [false], 'an outdated service is not used');
  assert.deepEqual(outdated.status().secure, { installed: true, current: false, enabled: true, active: false });
  const off = createDesktopService({ enabled: true, supported: true, launch, secure: { status: () => ({ installed: true, current: true, outdated: [], enabled: false }), token: () => null }, log: quiet });
  t.after(() => off.dispose());
  launches.length = 0;
  await off.start('owner');
  assert.deepEqual(launches, [false], 'switched off in Cretli: the service is not used');
});

test('secure service state: token kept by Cretli only, switch needs an install, uninstall forgets it', async () => {
  const { setSecureEnabled, secureToken, secureStatus } = await import('../lib/desktop/secure.js');
  const { resolveDataPath } = await import('../lib/runtime-paths.js');
  const fs = await import('node:fs');
  assert.equal(setSecureEnabled(true), false, 'no token before an install');
  fs.mkdirSync(resolveDataPath('desktop'), { recursive: true });
  fs.writeFileSync(resolveDataPath('desktop', 'desktopd.json'), JSON.stringify({ enabled: true, token: 'a'.repeat(64) }));
  assert.equal(secureToken(), 'a'.repeat(64));
  assert.equal(secureStatus({ dir: null }).enabled, true);
  assert.equal(setSecureEnabled(false), true);
  assert.equal(secureToken(), null, 'switched off: Cretli does not present the token');
  assert.equal((fs.statSync(resolveDataPath('desktop', 'desktopd.json')).mode & 0o777), 0o600);
});
