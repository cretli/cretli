import test from 'node:test';
import assert from 'node:assert/strict';
import { AndroidState } from '../app_front/features/devices/androidState.js';
const devices = [{ serial: 'one', model: 'Pixel' }, { serial: 'two', model: 'Samsung' }];
const json = (data) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });
function setup(request) {
  const revoked = [], created = [];
  return { revoked, created, state: new AndroidState({ request, urls: { revokeObjectURL: (url) => revoked.push(url), createObjectURL: (blob) => { created.push(blob); return `blob:${created.length}`; } } }) };
}

test('device selection, explicit capture, refresh and URL cleanup', async () => {
  const calls = [];
  const { state, revoked } = setup(async (url, options) => { calls.push({ url, options }); return url.includes('/active?') ? json({ devices }) : new Response('PNG'); });
  await state.setWorkspace('/project one'); assert.equal(calls.length, 1); assert.equal(state.serial, 'one');
  state.select('two'); await state.screenshot(); assert.equal(state.image, 'blob:1');
  assert.equal(calls[1].options.method, 'POST'); assert.deepEqual(JSON.parse(calls[1].options.body), { serial: 'two' });
  assert.match(calls[1].url, /workspaceFolder=%2Fproject%20one/);
  await state.refresh(); assert.equal(state.serial, 'two'); assert.equal(state.image, ''); assert.deepEqual(revoked, ['blob:1']);
  await state.screenshot(); state.select('one'); assert.equal(state.image, ''); assert.deepEqual(revoked, ['blob:1', 'blob:2']);
  await state.screenshot(); await state.setWorkspace(''); assert.equal(state.serial, ''); assert.equal(state.devices.length, 0); assert.equal(state.image, '');
  assert.deepEqual(revoked, ['blob:1', 'blob:2', 'blob:3']);
});

test('workspace switches/disconnects discard late captures and discovery responses', async () => {
  let resolve;
  const { state, created } = setup(async () => json({ devices }));
  await state.setWorkspace('/old');
  state.request = () => new Promise((r) => { resolve = r; });
  const old = state.screenshot(); state.request = async () => json({ devices: [{ serial: 'new' }] });
  await state.setWorkspace('/new'); resolve(new Response('OLD')); await old;
  assert.equal(state.serial, 'new'); assert.equal(state.image, ''); assert.equal(created.length, 0);
  state.request = () => new Promise((r) => { resolve = r; });
  const pending = state.refresh(); state.dispose(); resolve(json({ devices })); await pending;
  assert.equal(state.devices.length, 0); assert.equal(state.busy, false);
});

test('failed discovery clears selection, capture failure clears old image and allows retry', async () => {
  const { state } = setup(async () => json({ devices }));
  await state.setWorkspace('/project');
  state.request = async () => new Response('PNG'); await state.screenshot();
  state.request = async () => new Response(JSON.stringify({ error: 'device-not-active' }), { status: 409 });
  await state.screenshot(); assert.equal(state.image, ''); assert.equal(state.error, 'device-not-active'); assert.equal(state.busy, false);
  await state.refresh(); assert.equal(state.serial, ''); assert.deepEqual(state.devices, []);
  state.request = async () => json({ devices: [] }); await state.refresh(); assert.equal(state.error, ''); assert.equal(state.loaded, true);
});

test('emulator selected from the merged live list becomes the still-capture target', async () => {
  const bodies = [];
  const { state } = setup(async (_url, options) => {
    if (options.method === 'GET') return json({ devices });
    bodies.push(JSON.parse(options.body)); return new Response('PNG');
  });
  await state.setWorkspace('/project');
  state.select('emulator-5554', { serial: 'emulator-5554', model: 'Pixel_Test' });
  await state.screenshot();
  assert.equal(state.serial, 'emulator-5554');
  assert.deepEqual(bodies, [{ serial: 'emulator-5554' }]);
});
