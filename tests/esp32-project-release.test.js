import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listFirmwareProjects, readStarter, starterApplication } from '../lib/esp32-ota/starter.js';
import { fetchStarter } from '../app_front/features/devices/esp32UsbProtocol.js';
import { applicationForm, applicationValues } from '../app_front/features/devices/esp32Application.js';
import { esp32Image } from './helpers/esp32-image.js';

function fixture(t) {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'esp32-project-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const project = 'sensor';
  const dir = path.join(workspace, 'firmware/esp32', project, 'release'); fs.mkdirSync(dir, { recursive: true });
  const parts = [['bootloader.bin', 0x1000], ['partitions.bin', 0x8000], ['boot_app0.bin', 0xe000], ['firmware.bin', 0x10000]].map(([file, address]) => {
    const bytes = file === 'firmware.bin' ? esp32Image() : Buffer.alloc(8, 1); fs.writeFileSync(path.join(dir, file), bytes);
    return { file, address, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
  const manifest = { schemaVersion: 1, board: 'esp32', name: 'Temperature sensor', version: '1.0.0', parts };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
  return { workspace, project, dir, manifest };
}

test('workspace owns firmware; download is scoped, checksummed and independent of any application', async (t) => {
  const f = fixture(t);
  assert.deepEqual(listFirmwareProjects(f.workspace).map((p) => p.id), ['sensor']);
  assert.equal(starterApplication(f).image.board, 'esp32');
  const urls = [];
  const fetcher = async (value) => {
    const url = new URL(value, 'https://fixture.invalid'); urls.push(url);
    assert.equal(url.searchParams.get('workspaceFolder'), f.workspace);
    assert.ok(url.pathname.startsWith('/api/esp32-ota/firmwares/sensor/'));
    const file = url.pathname.split('/').at(-1);
    return file === 'manifest.json' ? Response.json(readStarter(file, f)) : new Response(readStarter(file, f));
  };
  assert.equal((await fetchStarter(fetcher, f)).parts.length, 4);
  assert.equal(urls.length, 5);
  await assert.rejects(fetchStarter(fetcher), /firmware-project-required/);
  fs.appendFileSync(path.join(f.dir, 'firmware.bin'), 'changed');
  assert.throws(() => readStarter(null, f), /checksum/);
  assert.deepEqual(listFirmwareProjects(f.workspace), []);
});

test('fixed filenames, project traversal, duplicate parts and workspace/part symlink escapes are rejected', (t) => {
  const f = fixture(t), other = fixture(t);
  assert.throws(() => readStarter('../project.json', f));
  assert.throws(() => readStarter(null, { ...f, project: '../sensor' }));
  assert.throws(() => readStarter(null, { project: f.project }));
  fs.unlinkSync(path.join(f.dir, 'bootloader.bin')); fs.symlinkSync(path.join(other.dir, 'bootloader.bin'), path.join(f.dir, 'bootloader.bin'));
  assert.throws(() => readStarter(null, f), /outside-workspace/);
  fs.unlinkSync(path.join(f.dir, 'bootloader.bin')); fs.writeFileSync(path.join(f.dir, 'bootloader.bin'), Buffer.alloc(8, 1));
  const wrong = { ...f.manifest, parts: [f.manifest.parts[0], f.manifest.parts[0], ...f.manifest.parts.slice(2)] };
  fs.writeFileSync(path.join(f.dir, 'manifest.json'), JSON.stringify(wrong));
  assert.throws(() => readStarter(null, f), /invalid-starter/);
  fs.rmSync(path.join(f.workspace, 'firmware/esp32'), { recursive: true });
  fs.symlinkSync(path.join(other.workspace, 'firmware/esp32'), path.join(f.workspace, 'firmware/esp32'));
  assert.throws(() => listFirmwareProjects(f.workspace), /outside-workspace/);
});

test('declarative application fields do not override Wi-Fi/token or execute project scripts', () => {
  const form = applicationForm({ provisioning: { fields: [
    { key: 'ssid', type: 'text' }, { key: '__proto__', type: 'text' },
    { key: 'channel', label: '<script>bad()</script>', type: 'number', default: 2 },
    { key: 'peer', type: 'text', default: '' },
  ], actions: [{ command: 'scan-peers', target: 'peer', result: 'peers', value: 'address', labelKey: 'name', extraFields: { channel: 'channel', token: 'private' } }], connection: { port: 1234 } } });
  assert.deepEqual(form.fields.map((f) => f.key), ['channel', 'peer']);
  assert.deepEqual(applicationValues(form, { channel: '3', peer: 'abc', token: 'secret' }), { channel: 3, peer: 'abc' });
  assert.deepEqual(form.actions[0].extraFields, { channel: 'channel' });
  assert.equal(form.connection.port, 1234);
  assert.throws(() => applicationValues(form, { channel: 'NaN' }));
});
