import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createKeepAwake } from '../lib/android/keep-awake.js';

const entry = (n, extra = {}) => ({ id: `d${n}`, platform: 'android', kind: 'adb-wifi', host: `192.168.1.${n}`, port: 5555, serial: `192.168.1.${n}:5555`, keepAwake: true, ...extra });

function setup(entries, { live = entries.map((d) => d.serial), power = {}, showing = {}, fail = [] } = {}) {
  const keys = [];
  let lists = 0;
  const worker = createKeepAwake({
    devices: { store: { list: () => entries } },
    adbService: { list: async () => { lists += 1; return live.map((serial) => ({ serial })); } },
    leases: { withDeviceSlot: async (_serial, fn) => fn() },
    getAdbPath: () => 'adb',
    runner: async (_adb, args) => {
      const serial = args[1];
      const command = args.slice(3).join(' ');
      if (fail.includes(serial)) throw new Error('offline');
      if (command === 'dumpsys power') return Buffer.from(`mWakefulness=${power[serial] || 'Awake'}`);
      if (command === 'dumpsys window policy') return Buffer.from(`showing=${showing[serial] ?? false}\nsecure=true`);
      keys.push([serial, command]);
      return Buffer.from('');
    },
  });
  return { worker, keys, lists: () => lists };
}

test('only connected devices with the switch on get a key that counts as activity', async () => {
  const { worker, keys } = setup([entry(1), entry(2, { keepAwake: false }), entry(3)], { live: ['192.168.1.1:5555', '192.168.1.2:5555'] });
  assert.deepEqual(await worker.tick(), ['192.168.1.1:5555']);
  assert.deepEqual(keys, [['192.168.1.1:5555', 'input keyevent 0']]);
});

test('a screen that is off, locked or unreadable is left alone', async () => {
  const { worker, keys } = setup([entry(1), entry(2), entry(3), entry(4)], {
    power: { '192.168.1.1:5555': 'Asleep' },
    showing: { '192.168.1.2:5555': true, '192.168.1.3:5555': 'maybe' },
  });
  assert.deepEqual(await worker.tick(), ['192.168.1.4:5555']);
  assert.equal(keys.length, 1);
});

test('one failing device does not stop the others', async () => {
  const { worker } = setup([entry(1), entry(2)], { fail: ['192.168.1.1:5555'] });
  assert.deepEqual(await worker.tick(), ['192.168.1.2:5555']);
});

test('adb is not touched while no device uses the switch, and overlapping passes are shared', async () => {
  const idle = setup([entry(1, { keepAwake: false })]);
  assert.deepEqual(await idle.worker.tick(), []);
  assert.equal(idle.lists(), 0);
  const busy = setup([entry(1)]);
  await Promise.all([busy.worker.tick(), busy.worker.tick()]);
  assert.equal(busy.lists(), 1);
});
