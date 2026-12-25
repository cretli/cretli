import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidLiveState } from '../app_front/features/devices/androidLive.js';
import { AndroidLiveActions } from '../app_front/features/devices/androidLiveActions.js';

const json = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });

test('live session starts with control off, handles unchanged frames, and releases its lease', async () => {
  const calls = [], revoked = [];
  const state = new AndroidLiveState({ request: async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/live/start')) return json({ id: 'lease' });
    if (url.includes('/live/frame')) return new Response(null, { status: 204, headers: { 'X-Android-Width': '720', 'X-Android-Height': '1280' } });
    return json({ ok: true });
  }, urls: { createObjectURL: () => 'blob:frame', revokeObjectURL: value => revoked.push(value) } });
  state.workspace = '/project'; state.serial = 'emulator-5554';
  await state.connect();
  assert.equal(state.connected, true); assert.equal(state.control, false);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(state.width, 720); assert.equal(state.height, 1280);
  await state.stopLive();
  assert.equal(state.connected, false); assert.ok(calls.some(call => call.url.includes('/live/stop')));
  assert.equal(calls.find(call => call.url.includes('/live/start')).options.body, JSON.stringify({ serial: 'emulator-5554', quality: 'medium' }));
});

test('first live start failure waits at least one second before retrying', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const state = new AndroidLiveState({ request: async url => {
    if (url.includes('/live/start')) {
      starts++;
      if (starts === 1) return new Response(JSON.stringify({ error: 'android-busy' }), { status: 409 });
      return json({ id: 'retry-lease' });
    }
    if (url.includes('/live/frame')) return new Response(null, { status: 204 });
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'emulator-5554';

  const initialConnect = state.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  t.mock.timers.tick(999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);

  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 2);
  assert.equal(state.connected, true);

  await initialConnect;
  await state.stopLive();
});

test('cancel during a pending start clears the connection intent and prevents late auto-retry', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let resolveStart, starts = 0;
  const state = new AndroidLiveState({ request: async url => {
    if (url.includes('/live/start')) { starts++; return new Promise(resolve => { resolveStart = resolve; }); }
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'emulator-5554';
  const pending = state.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.connecting, true);
  await state.stopLive();
  resolveStart(json({ id: 'late-lease' }));
  await pending;
  assert.equal(state.connecting, false);
  assert.equal(state.connected, false);
  assert.equal(starts, 1);
});

test('cancel during start backoff prevents the next attempt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const state = new AndroidLiveState({ request: async url => {
    if (url.includes('/live/start')) { starts++; return new Response(JSON.stringify({ error: 'android-busy' }), { status: 409 }); }
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'emulator-5554';
  const attempt = state.connect();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.connecting, true);
  assert.equal(starts, 1);
  await state.stopLive();
  t.mock.timers.tick(30000);
  await new Promise(resolve => setImmediate(resolve));
  await attempt;
  assert.equal(starts, 1);
  assert.equal(state.connecting, false);
});

test('late control success or failure from a prior session cannot change the active session', async () => {
  for (const outcome of ['success', 'failure']) {
    let settleControl;
    const state = new AndroidLiveState({ request: async url => {
      if (url.includes('/live/control')) return new Promise((resolve, reject) => { settleControl = outcome === 'success' ? () => resolve(json({ ok: true })) : () => reject(new Error('stale-control-error')); });
      return json({ ok: true });
    } });
    state.workspace = '/project'; state.serial = 'emulator-5554'; state.session = 'session-A'; state.connected = true;
    const staleToggle = state.toggleControl();
    await new Promise(resolve => setImmediate(resolve));
    await state.stopLive();
    state.session = 'session-B'; state.connected = true;
    settleControl();
    await staleToggle;
    assert.equal(state.session, 'session-B');
    assert.equal(state.connected, true);
    assert.equal(state.control, false);
    assert.equal(state.gestures.enabled, false);
    assert.equal(state.error, '');
    assert.equal(state.busy, false);
    await state.stopLive();
  }
});

test('repeated start failures back off and disconnect cancels further retries', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const state = new AndroidLiveState({ request: async () => {
    starts++;
    return new Response(JSON.stringify({ error: 'android-busy' }), { status: 409 });
  } });
  state.workspace = '/project'; state.serial = 'emulator-5554';
  const initialConnect = state.connect();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 1);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  await initialConnect;
  assert.equal(starts, 2);
  t.mock.timers.tick(1999);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 2);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 3);
  await state.stopLive();
  t.mock.timers.tick(30000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts, 3);
  assert.equal(state.connected, false);
});

test('rotation is sent only for the selected emulator', async () => {
  const calls = [];
  const state = new AndroidLiveState({ request: async (url, options) => { calls.push({ url, options }); return json({ ok: true }); } });
  state.workspace = '/project'; state.serial = 'phone';
  await state.rotateEmulator();
  assert.equal(calls.length, 0);
  state.serial = 'emulator-5554';
  await state.rotateEmulator();
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /emulator\/rotate\?workspaceFolder=%2Fproject$/);
  assert.equal(calls[0].options.body, JSON.stringify({ serial: 'emulator-5554' }));
});

test('text rejects non-ASCII and every request carries workspace scope', async () => {
  const calls = [];
  const state = new AndroidLiveState({ request: async (url, options) => { calls.push({ url, options }); return json({ ok: true }); } });
  state.workspace = '/workspace/app'; state.serial = 'phone';
  await state.connect();
  await state.toggleControl();
  state.sendText('Zażółć');
  assert.equal(state.error, 'text-unsupported');
  state.sendText('hello'); await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(calls.every(call => call.url.includes('workspaceFolder=%2Fworkspace%2Fapp')));
  await state.stopLive();
});

test('emulator polling is visibility-aware and quiet polls preserve action errors', async () => {
  let statuses = 0;
  const state = new AndroidLiveState({ request: async () => { statuses++; return json({ avds: [], running: [] }); } });
  state.workspace = '/project'; state.emulatorError = 'emulator-limit';
  state.setPollingVisible(false); await state.pollEmulator();
  assert.equal(statuses, 0); assert.equal(state.emulatorError, 'emulator-limit'); assert.equal(state.emulatorBusy, false);
  state.setPollingVisible(true); await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(statuses, 1); assert.equal(state.emulatorError, 'emulator-limit'); assert.equal(state.emulatorBusy, false);
});

test('gesture adapter maps tap, swipe, wheel-up and hold to live input events', () => {
  const calls = [];
  let time = 10;
  const state = new AndroidLiveState({ request: async (_url, options) => { calls.push(JSON.parse(options.body)); return json({ ok: true }); }, now: () => time });
  state.workspace = '/project'; state.session = 'lease'; state.serial = 'phone'; state.control = true;
  state.gesture({ type: 'pointer', action: 'down', x: 0.1, y: 0.2 }); time = 120;
  state.gesture({ type: 'pointer', action: 'up', x: 0.1, y: 0.2 });
  state.gesture({ type: 'pointer', action: 'down', x: 0.2, y: 0.3 }); time = 320;
  state.gesture({ type: 'pointer', action: 'up', x: 0.4, y: 0.7 });
  state.gesture({ type: 'pointer', action: 'wheel', delta: 1 });
  state.gesture({ type: 'pointer', action: 'down', x: 0.6, y: 0.7 }); time = 920;
  state.gesture({ type: 'pointer', action: 'up', x: 0.6, y: 0.7 });
  state.gestures.longPress({ x: 0.5, y: 0.6 });
  assert.deepEqual(calls.map(call => call.event.type), ['tap', 'swipe', 'swipe', 'hold', 'hold']);
  assert.equal(calls[1].event.durationMs, 200);
  assert.ok(calls[2].event.y1 < calls[2].event.y2);
  assert.equal(calls[3].event.ms, 600);
  assert.equal(calls[4].event.ms, 650);
});

test('explicit takeover fails busy without retrying and succeeds after owner release', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let busy = true;
  const starts = [], inputs = [];
  const state = new AndroidLiveState({ request: async (url, opts) => {
    if (url.includes('/live/start')) {
      starts.push(JSON.parse(opts.body));
      return busy ? new Response(JSON.stringify({ error: 'device-busy' }), { status: 409 }) : json({ id: 'human' });
    }
    if (url.includes('/live/input')) inputs.push(JSON.parse(opts.body));
    if (url.includes('/live/frame')) return new Response(null, { status: 204 });
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'phone'; state.mode = 'observe';
  await state.requestControl();
  assert.equal(state.error, 'device-busy'); assert.equal(state.control, false);
  t.mock.timers.tick(30000);
  assert.equal(starts.length, 1);
  busy = false;
  await state.requestControl();
  assert.equal(state.control, true);
  await state.sendInput({ type: 'key', code: 4 });
  assert.equal(inputs.length, 1);
  await state.stopLive();
  assert.equal(state.control, false);
});

test('expired frame ends control without reacquiring a lease', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let starts = 0;
  const state = new AndroidLiveState({ request: async url => {
    if (url.includes('/live/start')) { starts++; return json({ id: 'expired' }); }
    if (url.includes('/live/frame')) return new Response(JSON.stringify({ error: 'session-expired' }), { status: 410 });
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'phone';
  await state.connect();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.control, false); assert.equal(state.connected, false); assert.equal(state.mode, 'observe'); assert.equal(starts, 1);
  await state.stopLive();
});

test('a lost stream clears input immediately and reconnects only as an observer', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const starts = [];
  let frameCalls = 0;
  const state = new AndroidLiveState({ request: async (url, opts) => {
    if (url.includes('/live/start')) { starts.push(JSON.parse(opts.body)); return json({ id: `session-${starts.length}` }); }
    if (url.includes('/live/frame')) {
      if (++frameCalls === 1) throw new Error('network-disconnected');
      return new Response(null, { status: 204 });
    }
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'phone';
  await state.connect();
  state.control = true; state.gestures.enabled = true;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.control, false); assert.equal(state.gestures.enabled, false);
  t.mock.timers.tick(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(starts.length, 2); assert.equal(starts[1].mode, 'observe'); assert.equal(state.control, false);
  await state.stopLive();
});

test('input expiry immediately disables gestures and further inputs', async () => {
  let inputs = 0;
  const state = new AndroidLiveState({ request: async url => {
    if (url.includes('/live/input')) { inputs++; return new Response(JSON.stringify({ error: 'session-expired' }), { status: 410 }); }
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'phone'; state.session = 'old'; state.connected = true; state.control = true; state.gestures.enabled = true;
  await state.sendInput({ type: 'key', code: 4 });
  assert.equal(state.control, false); assert.equal(state.gestures.enabled, false); assert.equal(state.mode, 'observe');
  await state.sendInput({ type: 'key', code: 4 });
  assert.equal(inputs, 1);
});

test('R1A1-F4: failed control enable releases the control session and returns to observation', async () => {
  const calls = [];
  const state = new AndroidLiveState({ request: async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/live/start')) return json({ id: 'human' });
    if (url.includes('/live/control')) return new Response(JSON.stringify({ error: 'control-failed' }), { status: 502 });
    if (url.includes('/live/frame')) return new Response(null, { status: 204 });
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'phone';
  await state.requestControl();
  assert.equal(state.connected, false); assert.equal(state.session, ''); assert.equal(state.mode, 'observe');
  assert.equal(state.error, 'control-failed'); assert.ok(calls.some(c => c.url.includes('/live/stop')));
});

const action = (seq, phase, extra = {}) => ({ seq, action: 1, phase, actor: 'agent', kind: 'tap', tool: 'android_tap', point: { x: 0.25, y: 0.75 }, ...extra });

test('live actions map to the frame colour and fade when nothing happens', () => {
  const a = new AndroidLiveActions({ demo: false });
  assert.equal(a.view(0).frame, '');
  a.apply([action(1, 'start')], 0);
  assert.equal(a.view(0).frame, 'agent'); assert.equal(a.view(0).pointer.y, 0.75);
  a.apply([action(2, 'result')], 100);
  assert.equal(a.view(3000).frame, 'agent'); assert.equal(a.view(3101).frame, ''); assert.equal(a.view(3101).pointer, null); assert.equal(a.view(3101).next, Infinity);
  a.apply([action(3, 'start', { action: 3, actor: 'human' })], 4000); assert.equal(a.view(4000).frame, 'human');
  a.apply([action(4, 'error', { action: 3, actor: 'human', error: 'adb-failed' })], 4100);
  assert.equal(a.view(9000).frame, 'error'); assert.equal(a.view(9000).event.error, 'adb-failed'); assert.equal(a.view(9101).frame, '');
  a.apply([action(5, 'start', { action: 5, kind: 'wait', point: undefined })], 10_000);
  assert.equal(a.view(60_000).frame, 'waiting'); assert.equal(a.view(400_000).frame, '');
});

test('rotation hides positions of the other orientation and an old pointer does not come back', () => {
  const a = new AndroidLiveActions({ demo: false });
  a.apply([action(1, 'start', { orientation: 'portrait' }), action(2, 'result', { orientation: 'portrait' })], 0);
  assert.equal(a.view(10, 'portrait').mark, true); assert.ok(a.view(10, 'portrait').pointer);
  const turned = a.view(10, 'landscape');
  assert.equal(turned.mark, false); assert.equal(turned.pointer, null); assert.equal(turned.frame, 'agent');
  a.apply([action(3, 'start', { action: 3, kind: 'key', code: 4, point: undefined, orientation: 'portrait' })], 9000);
  assert.equal(a.view(9000, 'portrait').pointer, null);
  a.apply([action(4, 'start', { action: 4, actor: 'human', kind: 'key' }), action(5, 'result', { action: 4, actor: 'human', kind: 'key' })], 20_000);
  a.demo = true; assert.equal(a.view(23_500).label, true); assert.equal(a.view(23_500).tone, 'human');
});

test('demo mode only keeps labels longer and never delays input', async () => {
  const normal = new AndroidLiveActions({ demo: false }), demo = new AndroidLiveActions({ demo: true });
  for (const a of [normal, demo]) a.apply([action(1, 'start'), action(2, 'result')], 0);
  assert.equal(normal.view(1900).label, false); assert.equal(demo.view(4700).label, true); assert.equal(demo.view(4900).label, false);
  for (const on of [false, true]) {
    const calls = [];
    const state = new AndroidLiveState({ request: async (url) => { calls.push(url); return json({ ok: true }); } });
    state.control = true; state.session = 's'; state.actions.demo = on;
    void state.sendInput({ type: 'tap', x: 0, y: 0 });
    assert.equal(calls.length, 1, 'sent in the same tick');
  }
});

test('events are followed by seq, stop with the session and tolerate a server without the route', async () => {
  const asked = []; let release;
  const state = new AndroidLiveState({ request: async (url, options) => {
    if (url.includes('/live/start')) return json({ id: 'lease' });
    if (url.includes('/live/frame')) return new Response(null, { status: 204 });
    if (url.includes('/live/events')) {
      asked.push(JSON.parse(options.body).after);
      if (asked.length === 1) return json({ events: [action(7, 'start')] });
      return new Promise((resolve) => { release = () => resolve(json({ events: [action(8, 'result')] })); });
    }
    return json({ ok: true });
  } });
  state.workspace = '/project'; state.serial = 'emulator-5554';
  await state.connect(); await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(asked, [0, 7]); assert.equal(state.actions.view(state.now()).frame, 'agent');
  await state.stopLive(); release(); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(asked, [0, 7]); assert.equal(state.actions.view(state.now()).frame, '');
  let tries = 0;
  const old = new AndroidLiveState({ request: async (url) => { if (url.includes('/live/events')) { tries++; return new Response('', { status: 404 }); } return url.includes('/start') ? json({ id: 'x' }) : new Response(null, { status: 204 }); } });
  old.workspace = '/project'; old.serial = 'emulator-5554'; await old.connect(); await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(tries, 1); assert.equal(old.connected, true); await old.stopLive();
});
