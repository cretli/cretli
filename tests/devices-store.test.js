import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDevicesStore } from '../lib/devices/store.js';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-devices-')), 'devices.json');
const valid = { name: 'Pixel', platform: 'android', kind: 'adb-wifi', host: '192.168.1.20', port: 40123 };

test('CRUD round trip persists across store instances', () => {
  const file = tmp();
  const store = createDevicesStore({ file });
  const created = store.create(valid);
  assert.ok(created.ok);
  assert.equal(store.list().length, 1);
  assert.ok(store.update(created.device.id, { notes: 'lab phone' }).ok);
  assert.equal(createDevicesStore({ file }).get(created.device.id).notes, 'lab phone');
  assert.equal(store.remove(created.device.id), true);
  assert.equal(createDevicesStore({ file }).list().length, 0);
  assert.equal(store.remove('nope'), false);
});

test('schema-invalid entries are rejected', () => {
  const store = createDevicesStore({ file: tmp() });
  assert.equal(store.create({ ...valid, platform: 'amiga' }).ok, false);
  assert.equal(store.create({ ...valid, name: '' }).ok, false);
  assert.equal(store.create({ ...valid, port: 70000 }).ok, false);
  assert.equal(store.create({ ...valid, host: '1.2.3.4; rm -rf /' }).ok, false);
  assert.equal(store.list().length, 0);
});

test('file is written atomically (no temp files left) and never holds a pairing code', () => {
  const file = tmp();
  const store = createDevicesStore({ file });
  store.create({ ...valid, pairingCode: '123456', pairCode: '654321' });
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('123456') && !text.includes('654321') && !/pairing/i.test(text));
  assert.equal(JSON.parse(text).schemaVersion, 2);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['devices.json']);
});

test('a schemaVersion 1 file loads without data loss and gains Android fleet defaults', () => {
  const file = tmp();
  const v1 = { schemaVersion: 1, devices: [
    { id: 'a1', name: 'Lab phone', platform: 'android', kind: 'adb-wifi', host: '192.168.1.20', port: 5555, cdpPort: 9333, serial: '192.168.1.20:5555', workspace: '/w', notes: 'n', separateProfile: false, hardware: { gpu: 'Adreno', cores: 8 }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' },
    { id: 'm1', name: 'Mac', platform: 'macos', kind: 'chrome-cdp', host: '192.168.1.30', port: 9222, cdpPort: null, serial: '', workspace: '', notes: '', separateProfile: true, hardware: null, createdAt: 'c', updatedAt: 'u' },
  ] };
  fs.writeFileSync(file, JSON.stringify(v1));
  const store = createDevicesStore({ file });
  const phone = store.get('a1');
  for (const [key, value] of Object.entries(v1.devices[0])) assert.deepEqual(phone[key], value, key);
  assert.equal(phone.formFactor, 'auto'); assert.equal(phone.testPool, false); assert.equal(phone.personal, true); assert.equal(phone.usedByMe, false); assert.equal(phone.keepAwake, false); assert.equal(phone.androidFacts, null); assert.equal(phone.agentRelease, null);
  const mac = store.get('m1');
  for (const [key, value] of Object.entries(v1.devices[1])) assert.deepEqual(mac[key], value, key);
  assert.equal('testPool' in mac, false);
  assert.equal('usedByMe' in mac, false);
  assert.equal('agentRelease' in mac, false);
  // The first write upgrades the file to v2 and keeps every field.
  assert.ok(store.update('a1', { testPool: true }).ok);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.schemaVersion, 2);
  assert.equal(saved.devices[0].hardware.gpu, 'Adreno');
  assert.equal(saved.devices[0].createdAt, '2026-01-01T00:00:00.000Z');
  assert.equal(createDevicesStore({ file }).get('a1').testPool, true);
});

test('Android fleet fields are validated and facts are sanitized', () => {
  const store = createDevicesStore({ file: tmp() });
  assert.equal(store.create({ ...valid, formFactor: 'watch' }).ok, false);
  assert.equal(store.create({ ...valid, testPool: 'true' }).ok, false);
  assert.equal(store.create({ ...valid, personal: 1 }).ok, false);
  assert.equal(store.create({ ...valid, usedByMe: 'yes' }).ok, false);
  assert.equal(store.create({ ...valid, keepAwake: 'yes' }).ok, false);
  assert.equal(store.create({ name: 'Mac', platform: 'macos', kind: 'chrome-cdp', host: '192.168.1.30', port: 9222, keepAwake: true }).ok, false);
  assert.equal(store.create({ name: 'Mac', platform: 'macos', kind: 'chrome-cdp', host: '192.168.1.30', port: 9222, testPool: true }).ok, false);
  assert.equal(store.create({ name: 'Mac', platform: 'macos', kind: 'chrome-cdp', host: '192.168.1.30', port: 9222, usedByMe: true }).ok, false);
  const file = tmp();
  const persisted = createDevicesStore({ file });
  const created = persisted.create({ ...valid, formFactor: 'tablet', testPool: true, personal: false, usedByMe: true, agentRelease: 'permanent' });
  assert.deepEqual([created.device.formFactor, created.device.testPool, created.device.personal, created.device.usedByMe], ['tablet', true, false, true]);
  // Permanent release cannot be forged via generic create/update; only setAgentRelease sets it.
  assert.equal(created.device.agentRelease, null);
  assert.ok(persisted.update(created.device.id, { agentRelease: 'permanent' }).ok);
  assert.equal(persisted.get(created.device.id).agentRelease, null);
  assert.equal(persisted.setAgentRelease(created.device.id, 'permanent'), true);
  assert.equal(createDevicesStore({ file }).get(created.device.id).agentRelease, 'permanent');
  assert.equal(createDevicesStore({ file }).get(created.device.id).usedByMe, true);
  // Unrelated updates keep persisted permanent release intact.
  assert.ok(persisted.update(created.device.id, { notes: 'kept' }).ok);
  assert.equal(createDevicesStore({ file }).get(created.device.id).agentRelease, 'permanent');
  assert.equal(persisted.setAgentRelease(created.device.id, null), true);
  assert.equal(createDevicesStore({ file }).get(created.device.id).agentRelease, null);
  assert.ok(persisted.setAndroidFacts(created.device.id, { model: 'SM-X810', serialno: 'R58M123', sdk: 34, smallestWidthDp: 800, abis: ['arm64-v8a', 'bad;abi'], evil: '$(id)', battery: { level: 500, charging: true } }));
  const facts = persisted.get(created.device.id).androidFacts;
  assert.equal(facts.model, 'SM-X810'); assert.deepEqual(facts.abis, ['arm64-v8a']);
  assert.equal('evil' in facts, false); assert.equal(facts.battery.level, null);
  assert.equal(createDevicesStore({ file }).get(created.device.id).androidFacts.serialno, 'R58M123');
  // Facts cannot be written through the generic update path.
  persisted.update(created.device.id, { androidFacts: { model: 'forged' } });
  assert.equal(persisted.get(created.device.id).androidFacts.model, 'SM-X810');
  for (const serialno of ['invalid serial', 'x'.repeat(129), 123]) {
    persisted.setAndroidFacts(created.device.id, { serialno });
    assert.equal(persisted.get(created.device.id).androidFacts.serialno, null);
  }
});
