import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAndroidActionEvents } from '../lib/android/action-events.js';
import { createAndroidLiveService } from '../lib/android/live.js';
import { createDeviceLeaseManager } from '../lib/android/device-lease.js';
import { runFlow } from '../lib/android/test-flow.js';

const tap = { actor: 'agent', tool: 'android_tap', kind: 'tap' };

test('buffer keeps at most 100 events per serial for 60 s and drops points outside the screen', async () => {
  let time = 0;
  const log = createAndroidActionEvents({ now: () => time });
  for (let i = 0; i < 80; i++) await log.track('a', tap, () => {});
  assert.equal(log.read('a').length, 100); assert.equal(log.read('b').length, 0);
  time = 60_000; assert.equal(log.read('a').length, 0);
  log.noteScreen('a', { width: 201, height: 101 });
  log.begin('a', { ...tap, point: { x: 100, y: 25 }, box: { x1: 0, y1: 0, x2: 201, y2: 101 } });
  log.begin('a', { ...tap, point: { x: 100, y: 500 } });
  const [first, second] = log.read('a');
  assert.deepEqual(first.point, { x: 0.5, y: 0.25 }); assert.deepEqual(first.box, { x: 0, y: 0, w: 1, h: 1 }); assert.equal(first.orientation, 'landscape');
  assert.equal(second.point, undefined);
});

test('a short queue is not announced, a long one is a wait', async () => {
  const log = createAndroidActionEvents(), who = { actor: 'agent', tool: 'android_tap' };
  log.waiting('a', who, 20)(); await new Promise((r) => setTimeout(r, 30)); assert.equal(log.read('a').length, 0);
  const done = log.waiting('a', who, 5); await new Promise((r) => setTimeout(r, 20)); done();
  assert.deepEqual(log.read('a').map((e) => `${e.kind}:${e.phase}`), ['wait:start', 'wait:result']);
});

function live(t, options = {}) {
  const actions = createAndroidActionEvents();
  const service = createAndroidLiveService({
    getAdbPath: () => 'adb', leases: createDeviceLeaseManager(), actions, eventsWaitMs: 5000,
    runner: async (_f, args) => Buffer.from(args[0] === 'devices' ? 'usb123 device\n' : ''), ...options,
  });
  t.after(() => service.dispose());
  return { actions, service };
}

test('an observer sees only events of its own lifetime and is woken by the next one', async (t) => {
  const { actions, service } = live(t);
  await actions.track('usb123', tap, () => {});
  const closeEarlier = actions.begin('usb123', tap);
  const { id } = await service.start('owner', 'usb123', 'low', 'observe');
  let settled = false;
  const pending = service.events('owner', id, 0).finally(() => { settled = true; });
  // Neither the end of an action from before the session nor another project's action is reported.
  closeEarlier(); actions.begin('usb123', { ...tap, workspace: '/projects/b', chatId: 'chat-b' });
  await new Promise((r) => setTimeout(r, 5)); assert.equal(settled, false);
  await actions.track('other', tap, () => {});
  actions.begin('usb123', tap);
  assert.deepEqual((await pending).map((e) => [e.serial, e.phase]), [['usb123', 'start']]);
  await assert.rejects(service.events('stranger', id, 0), { code: 'session-expired' });
  const older = service.events('owner', id, 99), newer = service.events('owner', id, 98);
  assert.deepEqual(await older, []);
  service.stop('owner', id); await assert.rejects(newer, { code: 'session-expired' });
});

test('two projects on one shared phone only see their own actions', async (t) => {
  const { actions, service } = live(t);
  const { id } = await service.start('owner', 'usb123', 'low', 'observe', { workspace: '/projects/a' });
  for (const name of ['b', 'a']) actions.begin('usb123', { ...tap, workspace: `/projects/${name}`, chatId: `chat-${name}` });
  const events = await service.events('owner', id, 0, { workspace: '/projects/a' });
  assert.deepEqual(events.map((e) => e.chatId), ['chat-a']); assert.equal(JSON.stringify(events).includes('/projects'), false);
});

test('asking for events again does not renew the session or its lease', async (t) => {
  let time = 0;
  const { service } = live(t, { now: () => time, leaseMs: 1000, eventsWaitMs: 5 });
  const { id } = await service.start('owner', 'usb123', 'low', 'control');
  for (time = 400; time < 1000; time += 400) await Promise.all([service.events('owner', id, 0), new Promise((r) => setTimeout(r, 20))]);
  time = 1000; await assert.rejects(service.events('owner', id, 0), { code: 'session-expired' });
});

test('waiting for events does not prolong the session', async (t) => {
  let time = 0;
  const { service } = live(t, { now: () => time, leaseMs: 1000, eventsWaitMs: 20 });
  const { id } = await service.start('owner', 'usb123', 'low', 'observe');
  const pending = assert.rejects(service.events('owner', id, 0), { code: 'session-expired' }); time = 1000;
  await new Promise((r) => setTimeout(r, 60)); await pending;
});

test('flow steps announce taps with their target box, and a failed wait as an error', async () => {
  const log = createAndroidActionEvents();
  const xml = '<hierarchy><node text="" bounds="[0,0][100,200]"/><node text="OK" bounds="[20,40][40,60]"/></hierarchy>';
  const shell = async () => '';
  let time = 0;
  const ctx = { shell, execOut: async () => Buffer.from(xml), launch: async () => {}, screenshot: async () => '', setOrientation: async () => {}, sleep: async (ms) => { time += ms; }, now: () => time,
    action: (input, run) => log.track('usb123', { ...input, actor: 'test' }, run) };
  const result = await runFlow([{ action: 'tap', text: 'OK' }, { action: 'type', text: 'secret' }, { action: 'waitFor', text: 'Never', timeoutMs: 500 }], ctx);
  assert.equal(result.status, 'failed'); assert.deepEqual(result.steps.at(-1).detail, { error: 'wait-timeout' });
  const events = log.read('usb123');
  assert.deepEqual(events.map((e) => `${e.actor}:${e.kind}:${e.phase}`), ['test:tap:start', 'test:tap:result', 'test:text:start', 'test:text:result', 'test:wait:start', 'test:wait:error']);
  assert.deepEqual(events[0].box, { x: 0.2, y: 0.2, w: 0.2, h: 0.1 }); assert.equal(events[5].error, 'wait-timeout');
  assert.equal(JSON.stringify(events).includes('secret'), false);
});

test('a dialog smaller than the screen does not move the marker, and a missing required dialog is an error', async () => {
  const log = createAndroidActionEvents(), calls = [];
  log.noteScreen('usb123', { width: 1080, height: 2400 });
  const xml = '<hierarchy><node text="" bounds="[64,800][1016,1500]"/><node text="Allow" bounds="[400,1300][680,1500]"/></hierarchy>';
  let time = 0;
  const ctx = { shell: async (args) => { calls.push(args); return ''; }, execOut: async () => Buffer.from(xml), launch: async () => {}, screenshot: async () => '', setOrientation: async () => {}, sleep: async (ms) => { time += ms; }, now: () => time,
    action: (input, run) => log.track('usb123', { ...input, actor: 'test' }, run) };
  await runFlow([{ action: 'systemDialog', anyText: ['Allow'] }], ctx);
  assert.deepEqual(calls[0], ['input', 'tap', '540', '1400']);
  const tapEvent = log.read('usb123').find((e) => e.kind === 'tap');
  assert.ok(Math.abs(tapEvent.point.y - 1400 / 2399) < 1e-9); assert.equal(tapEvent.orientation, 'portrait');
  const last = async (optional) => { const r = await runFlow([{ action: 'systemDialog', anyText: ['Nope'], timeoutMs: 500, optional }], ctx); return [r.steps[0].status, r.steps[0].detail, log.read('usb123').at(-1).phase]; };
  assert.deepEqual(await last(false), ['failed', { error: 'dialog-not-found' }, 'error']);
  assert.deepEqual(await last(true), ['passed', { dialog: 'absent' }, 'result']);
});
