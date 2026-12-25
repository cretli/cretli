import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { validateChatWidget, isServerOnlyChatWidgetType } from '../lib/chat-widgets/registry.js';
import { buildDesktopWidgetModel, describeDesktopWidgetFallback, desktopCropPoint, desktopSelection, FULL_DESKTOP_REGION } from '../lib/chat-widgets/types/desktop.js';
import { DesktopWidgetSession } from '../app_front/features/chat/widgets/desktop/desktopWidgetSession.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';

const region = { x: .2, y: .1, w: .6, h: .8 };
test('desktop props strictly validate title and normalized region', () => {
  assert.equal(isServerOnlyChatWidgetType('desktop'), false);
  for (const props of [{ title: 'Kliknij Zapisz' }, { title: 'Kliknij Zapisz', region }]) assert.equal(validateChatWidget('desktop', props).ok, true);
  for (const props of [{}, { title: '' }, { title: ' ' }, { title: 'a'.repeat(201) }, { title: 'x', extra: true }, ...[
    null, [], { ...region, x: -1 }, { ...region, x: 1 }, { ...region, w: .01 }, { ...region, w: 1 }, { ...region, y: .9 }, { ...region, h: NaN }, { ...region, x: Infinity }, { ...region, extra: 1 }, { x: 0, y: 0, w: 1 },
  ].map((region) => ({ title: 'x', region }))]) assert.equal(validateChatWidget('desktop', props).code, 'invalid_widget_props', JSON.stringify(props));
});
test('crop mapping covers corners, center, full screen and reverse selection; restoring copies props', () => {
  assert.deepEqual(desktopCropPoint(region, 0, 0), { x: .2, y: .1 });
  assert.deepEqual(desktopCropPoint(region, 1, 1), { x: .8, y: .9 });
  assert.deepEqual(desktopCropPoint(region, .5, .5), { x: .5, y: .5 });
  assert.deepEqual(desktopCropPoint(FULL_DESKTOP_REGION, .5, 1), { x: .5, y: 1 });
  for (const [a, b] of [[{ x: .2, y: .1 }, { x: .8, y: .9 }], [{ x: .8, y: .1 }, { x: .2, y: .9 }]]) {
    assert.deepEqual(desktopSelection(a, b), desktopSelection(b, a));
    assert.equal(validateChatWidget('desktop', { title: 'x', region: desktopSelection(a, b) }).ok, true);
  }
  assert.deepEqual(desktopSelection({ x: -1, y: 2 }, { x: 2, y: -1 }), FULL_DESKTOP_REGION);
  assert.equal(validateChatWidget('desktop', { title: 'x', region: desktopSelection({ x: 1, y: 1 }, { x: 1, y: 1 }) }).ok, true);
  const props = { title: 'x', region }; const model = buildDesktopWidgetModel(props); model.region.x = 0;
  assert.deepEqual(buildDesktopWidgetModel(props).region, region);
});
test('widget_show creates desktop with pure fallback and never accesses desktop service', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-widget-'));
  try {
    setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }) });
    const client = new Proxy({}, { get() { return () => { throw new Error('Desktop must not be accessed'); }; } });
    const result = await WIDGET_MCP_TOOLS[0].handler({ type: 'desktop', props: { title: 'Zapisz', region } }, { session: { chatId: 'desktop-chat', workspaceFolder: dataDir }, client });
    assert.match(result.content[0].text, /Pulpit: "Zapisz" — wycinek 20%,10% 60%×80%/);
    assert.match(result.content[0].text, /cretli-widget id=/);
    assert.equal(describeDesktopWidgetFallback({ title: 'Zapisz' }), 'Pulpit: "Zapisz" — cały ekran');
  } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
});
const pressed = (m) => m.type === 'input' && m.event.action === 'down';
const tap = (s, point) => { for (const action of ['down', 'up']) s.input({ type: 'pointer', action, button: 0, ...point }); };
function fixture({ status = {}, confirm = true, error = '', start = {} } = {}) {
  const calls = [], sent = [], timers = new Map(), repeaters = new Map(); let timer = 0, confirmations = 0;
  const ws = { readyState: 1, send: (msg) => sent.push(JSON.parse(msg)), close() { this.readyState = 3; this.onclose?.(); } };
  const s = new DesktopWidgetSession({
    client: 'widget-client', request: async (action, body) => {
      calls.push({ action, body });
      if (action === 'status') { if (status.error) throw new Error(status.error); return { enabled: true, supported: true, session: 'none', ...status }; }
      if (action === 'start') { if (error) throw new Error(error); return { id: 'session', ...start }; }
      return { ok: true };
    }, openSocket: () => ws, confirm: () => { confirmations++; return confirm; },
    setTimer: (fn, ms) => { timers.set(++timer, { fn, ms }); return timer; }, clearTimer: (id) => timers.delete(id),
    setRepeater: (fn, ms) => { repeaters.set(++timer, { fn, ms }); return timer; }, clearRepeater: (id) => repeaters.delete(id),
  });
  return { s, ws, calls, sent, timers, repeaters, confirmations: () => confirmations,
    fire(ms) { for (const [id, t] of [...timers]) if (t.ms === ms) { timers.delete(id); t.fn(); } },
    async frame() { const data = new ArrayBuffer(21); new DataView(data).setUint8(0, 1); ws.onmessage({ data }); await new Promise((resolve) => setImmediate(resolve)); },
    ready() { ws.onopen(); ws.onmessage({ data: JSON.stringify({ type: 'ready' }) }); } };
}
test('mount reads only status; connect rechecks status, manual start, explicit control and ordered click', async () => {
  const f = fixture({ status: { session: 'own' } }); const { s, calls, sent } = f;
  await s.load(); assert.deepEqual(calls, [{ action: 'status', body: undefined }]);
  await s.connect(); assert.equal(f.confirmations(), 1);
  assert.deepEqual(calls.map((c) => c.action), ['status', 'status', 'start']);
  assert.deepEqual(calls[2].body, { client: 'widget-client', resume: false });
  f.ready(); await f.frame();
  assert.deepEqual(sent[0].settings, { format: 'jpeg', quality: 82, maxSize: 1920, fps: 0 });
  tap(s, { x: .5, y: .5 }); assert.equal(sent.filter((m) => m.type === 'input').length, 0);
  await s.enableControl(); tap(s, { x: .5, y: .5 });
  assert.deepEqual(sent.filter((m) => m.type === 'input').map((m) => m.event.action), ['down', 'up']);
  s.dispose(); assert.equal(calls.at(-1).action, 'stop'); assert.equal(f.timers.size, 0); assert.equal(f.repeaters.size, 0);
});
test('cancelled takeover never starts', async () => {
  const f = fixture({ status: { session: 'own' }, confirm: false }); await f.s.connect();
  assert.equal(f.confirmations(), 1); assert.equal(f.calls.some((c) => c.action === 'start'), false);
});
for (const [status, message] of [[{ enabled: false }, 'widgetDisabled'], [{ supported: false }, 'widgetWindows'], [{ error: 'forbidden' }, 'widgetOwner'], [{ session: 'other' }, 'widgetOther']]) {
  test(`status blocks connection: ${message}`, async () => {
    const f = fixture({ status }); await f.s.load(); assert.equal(f.s.message, message); await f.s.connect();
    assert.equal(f.calls.some((c) => c.action === 'start'), false); assert.equal(f.s.message, message);
  });
}
for (const [error, message] of [['desktop-busy', 'widgetOther'], ['session-replaced', 'err_session_replaced'], ['network', 'widgetLost']]) {
  test(`start error ${error} has no automatic retry`, async () => {
    const f = fixture({ error }); await f.s.connect(); assert.equal(f.s.message, message); f.fire(120000);
    assert.equal(f.calls.filter((c) => c.action === 'start').length, 1);
  });
}

test('consent-required has a dedicated message instead of widgetLost', () => {
  const session = new DesktopWidgetSession({ request: async () => { throw new Error('consent-required'); }, changed() {}, clear() {} });
  session.stop = DesktopWidgetSession.prototype.stop;
  assert.equal(session.errorMessage(new Error('consent-required')), 'consentRequired');
  assert.equal(session.errorMessage(new Error('desktop-unsupported')), 'widgetUnsupported');
  assert.equal(session.statusMessage({ enabled: true, supported: false, platform: 'linux' }), 'widgetUnsupported');
});
for (const reason of ['hidden', 'detached', 'offscreen', 'idle', 'not-live', 'button', 'socket', 'expired']) {
  test(`session stops after ${reason}, without reconnect`, async () => {
    const f = fixture(); await f.s.connect(); f.ready(); await f.frame();
    if (reason === 'hidden') f.s.visibility(false);
    if (reason === 'detached') f.s.dispose();
    if (reason === 'offscreen') { f.s.intersection(false); assert.ok(f.s.id); f.fire(10000); }
    if (reason === 'idle') f.fire(120000);
    if (reason === 'not-live') f.s.setActive(false);
    if (reason === 'button') f.s.stop();
    if (reason === 'socket') f.ws.onclose();
    if (reason === 'expired') f.ws.onmessage({ data: JSON.stringify({ type: 'error', code: 'session-expired' }) });
    assert.equal(f.s.id, ''); assert.equal(f.calls.at(-1).action, 'stop');
    assert.equal(f.calls.filter((c) => c.action === 'start').length, 1);
    assert.equal(f.timers.size, 0); assert.equal(f.repeaters.size, 0);
  });
}
test('returning into viewport cancels offscreen timeout; taps reset idle; Winlogon is visible', async () => {
  const f = fixture(); await f.s.connect(); f.ready(); await f.frame();
  f.s.intersection(false); f.s.intersection(true); f.fire(10000); assert.ok(f.s.id);
  await f.s.enableControl(); const old = [...f.timers.keys()]; tap(f.s, { x: 0, y: 0 });
  assert.ok(old.every((id) => !f.timers.has(id)));
  f.ws.onmessage({ data: JSON.stringify({ type: 'desktop', name: 'Winlogon' }) }); assert.equal(f.s.message, 'widgetLocked');
  f.s.dispose();
});
test('hidden during in-flight start stops the late session instead of opening socket', async () => {
  const f = fixture(); let finish;
  f.s.request = async (action, body) => {
    f.calls.push({ action, body });
    if (action === 'status') return { enabled: true, supported: true };
    if (action === 'start') return new Promise((resolve) => { finish = resolve; });
  };
  const connecting = f.s.connect(); await Promise.resolve();
  f.s.visibility(false); finish({ id: 'late' }); await connecting;
  assert.equal(f.s.id, ''); assert.equal(f.s.ws, null); assert.deepEqual(f.calls.at(-1), { action: 'stop', body: { id: 'late' } });
});


test('F3 ready without a drawn frame never enables control or clicks', async () => {
  const f = fixture(); await f.s.connect(); f.ready();
  assert.equal(f.s.canInteract, false);
  await f.s.enableControl(); tap(f.s, { x: .2, y: .3 });
  assert.equal(f.calls.some((c) => c.action === 'control'), false);
  assert.equal(f.sent.some((m) => m.type === 'input'), false);
  await f.frame(); assert.equal(f.s.canInteract, true); f.s.dispose();
});
test('F3 lock warnings survive control response and live messages; fresh frame required after unlock', async () => {
  for (const kind of ['desktop', 'state']) {
    const f = fixture(); await f.s.connect(); f.ready(); await f.frame();
    let complete; const original = f.s.request;
    f.s.request = (action, body) => action === 'control' ? new Promise((resolve) => { complete = resolve; }) : original(action, body);
    const enabling = f.s.enableControl();
    f.ws.onmessage({ data: JSON.stringify(kind === 'desktop' ? { type: 'desktop', name: 'Winlogon' } : { type: 'state', state: 'locked' }) });
    complete({ ok: true }); await enabling;
    assert.equal(f.s.message, 'widgetLocked'); assert.equal(f.s.canInteract, false);
    await f.frame(); tap(f.s, { x: .2, y: .3 });
    assert.equal(f.sent.some(pressed), false);
    if (kind === 'desktop') {
      f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'live' }) });
      assert.equal(f.s.message, 'widgetLocked');
      f.ws.onmessage({ data: JSON.stringify({ type: 'desktop', name: 'Default' }) });
    } else f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'live' }) });
    tap(f.s, { x: .2, y: .3 }); assert.equal(f.sent.some(pressed), false);
    await f.frame(); tap(f.s, { x: .2, y: .3 });
    assert.equal(f.sent.filter(pressed).length, 1);
    f.s.dispose();
  }
});
test('F3 frame decoding across a lock transition cannot re-enable a stale frame', async () => {
  const f = fixture(); await f.s.connect(); f.ready();
  let finish; f.s.paint = () => new Promise((resolve) => { finish = resolve; });
  const painting = f.frame(); await Promise.resolve(); await Promise.resolve();
  f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'locked' }) });
  f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'live' }) });
  finish(); await painting;
  assert.equal(f.s.frameAvailable, false); assert.equal(f.s.canInteract, false); f.s.dispose();
});
test('F4 stopping an unconnected card preserves disabled and blocking status after returning', async () => {
  for (const status of [{ enabled: false }, { supported: false }, { error: 'forbidden' }, { session: 'other' }]) {
    const f = fixture({ status }); await f.s.load(); const message = f.s.message;
    f.s.visibility(false); f.s.visibility(true);
    f.s.intersection(false); f.fire(10000); f.s.intersection(true);
    assert.equal(f.s.message, message); assert.equal(f.calls.some((c) => c.action === 'start'), false);
    f.s.dispose();
  }
});

test('F7 start on Winlogon keeps controls blocked until Default and a fresh frame', async () => {
  const f = fixture({ start: { desktop: 'Winlogon' } }); await f.s.connect(); f.ready(); await f.frame();
  assert.equal(f.s.message, 'widgetLocked'); assert.equal(f.s.canInteract, false);
  await f.s.enableControl(); assert.equal(f.calls.some((c) => c.action === 'control'), false);
  f.ws.onmessage({ data: JSON.stringify({ type: 'desktop', name: 'Default' }) });
  assert.equal(f.s.canInteract, false);
  await f.frame(); assert.equal(f.s.canInteract, true); assert.equal(f.s.message, 'widgetLive');
  const d = fixture({ start: { desktop: 'Default' } }); await d.s.connect(); d.ready(); await d.frame();
  assert.equal(d.s.canInteract, true); f.s.dispose(); d.s.dispose();
});
test('F8 stale first status cannot overwrite the lock warning set during connect', async () => {
  const f = fixture(); let first; let n = 0; const original = f.s.request;
  f.s.request = (action, body) => (action === 'status' && ++n === 1) ? new Promise((resolve) => { first = resolve; }) : original(action, body);
  const loading = f.s.load(); await f.s.connect(); f.ready(); await f.frame();
  f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'locked' }) });
  assert.equal(f.s.message, 'widgetLocked');
  first({ enabled: true, supported: true, session: 'none' }); await loading;
  assert.equal(f.s.message, 'widgetLocked'); f.s.dispose();
});
test('F9 every loss of a trustworthy picture cancels the running gesture at once', async () => {
  const f = fixture(); let gates = 0; f.s.gate = () => { gates++; };
  await f.s.connect(); f.ready(); await f.frame(); await f.s.enableControl();
  assert.equal(gates, 1, 'a gesture begun before control was on must not act');
  f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'locked' }) }); assert.equal(gates, 2);
  f.ws.onmessage({ data: JSON.stringify({ type: 'state', state: 'live' }) }); assert.equal(gates, 3);
  f.s.input({ type: 'pointer', action: 'down', button: 0, x: .2, y: .3 });
  assert.equal(f.sent.some((m) => m.type === 'input'), false);
  f.s.input({ type: 'release' });
  assert.deepEqual(f.sent.filter((m) => m.type === 'input').map((m) => m.event.type), ['release'], 'letting go is always allowed');
  f.s.dispose();
});
test('switching the monitor reopens the stream and blocks presses until the new picture', async () => {
  const f = fixture({ status: { platform: 'linux' } }); const { s } = f; const original = s.request;
  const sockets = [];
  s.openSocket = () => { const ws = { readyState: 1, sent: [], send(m) { this.sent.push(JSON.parse(m)); }, close() { this.readyState = 3; this.onclose?.(); } }; sockets.push(ws); return ws; };
  s.request = (action, body) => ['displays', 'monitor'].includes(action)
    ? (f.calls.push({ action, body }), Promise.resolve({ monitors: [{ id: 'DP-1' }, { id: 'HDMI-1' }], monitor: body.monitor || '' })) : original(action, body);
  const jpeg = new ArrayBuffer(21); new DataView(jpeg).setUint8(0, 1);
  const open = (ws) => { ws.onopen(); ws.onmessage({ data: JSON.stringify({ type: 'ready' }) }); };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  await s.connect(); open(sockets[0]); sockets[0].onmessage({ data: jpeg }); await settle();
  assert.deepEqual(s.monitors.map((m) => m.id), ['DP-1', 'HDMI-1']);
  await s.enableControl(); assert.equal(await s.setMonitor('HDMI-1'), true);
  assert.equal(s.id, 'session', 'closing the old socket does not end the session'); assert.equal(sockets.length, 2);
  open(sockets[1]); sockets[0].onmessage({ data: jpeg }); await settle();
  tap(s, { x: .5, y: .5 });
  assert.equal(sockets[1].sent.some((m) => m.type === 'input' && m.event.action === 'down'), false);
  sockets[1].onmessage({ data: jpeg }); await settle(); tap(s, { x: .5, y: .5 });
  assert.equal(sockets[1].sent.some((m) => m.type === 'input' && m.event.action === 'down'), true);
  assert.equal(s.monitor, 'HDMI-1'); s.dispose(); assert.equal(f.repeaters.size, 0);
});
test('control can be given back while the picture stays; hiding the cursor reconnects without control', async () => {
  const f = fixture(); const { s } = f; await s.connect(); f.ready(); await f.frame(); await s.enableControl();
  await s.disableControl(); assert.equal(s.control, false); assert.equal(s.id, 'session');
  assert.deepEqual(f.calls.at(-1), { action: 'control', body: { id: 'session', enabled: false } });
  tap(s, { x: .1, y: .1 }); assert.equal(f.sent.some((m) => m.type === 'input'), false);
  s.hideCursor = true; await s.restart();
  assert.deepEqual(f.calls.filter((c) => c.action === 'start').at(-1).body, { client: 'widget-client', resume: false, hideCursor: true });
  assert.equal(s.control, false); s.dispose();
});
