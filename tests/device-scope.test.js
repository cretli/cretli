import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deviceHiddenFrom, deviceProjects, deviceVisible, mergedProjects, projectsPatch, sanitizeSharedWith, shareWithProject } from '../lib/devices/scope.js';
import { createDevicesStore } from '../lib/devices/store.js';

const one = { workspace: '/a', sharedWith: [] }, two = { workspace: '/a', sharedWith: ['/b'] }, all = { workspace: '', sharedWith: [] };

test('a device is visible in its projects only, or everywhere', () => {
  assert.deepEqual(['/a', '/b', '/c', undefined].map((ws) => deviceVisible(two, ws)), [true, true, false, false]);
  assert.equal(deviceVisible({ workspace: '/a' }, '/a'), true, 'entries written before sharedWith');
  assert.equal(deviceVisible(all, undefined), true);
  assert.deepEqual([deviceProjects(two), deviceProjects(all)], [['/a', '/b'], []]);
});

test('another entry conflicts when any project of this one cannot see it', () => {
  assert.equal(deviceHiddenFrom(two, { workspace: '/b' }), true, '/a cannot see it');
  assert.equal(deviceHiddenFrom({ workspace: '/b' }, two), false);
  assert.equal(deviceHiddenFrom(one, { workspace: '/b' }), true);
  assert.equal(deviceHiddenFrom(all, one), true);
  assert.equal(deviceHiddenFrom(one, all), false);
});

test('sharing, merging and the owner choice never drop to zero projects', () => {
  assert.deepEqual(shareWithProject(one, '/b'), { workspace: '/a', sharedWith: ['/b'] });
  assert.equal(shareWithProject(one, ''), null, 'a missing folder never means every project');
  const full = { workspace: '/a', sharedWith: Array.from({ length: 49 }, (_, n) => `/p${n}`) };
  assert.equal(shareWithProject(full, '/z'), null);
  assert.equal(mergedProjects(full, { workspace: '/a', sharedWith: ['/z'] }), null);
  assert.equal(shareWithProject(full, '/p1').sharedWith.length, 49);
  assert.deepEqual(shareWithProject(all, '/b'), all);
  assert.deepEqual(mergedProjects(one, all), all);
  assert.deepEqual(sanitizeSharedWith(mergedProjects(two, { workspace: '/c' }).sharedWith, '/a'), ['/b', '/c']);
  assert.deepEqual(projectsPatch(two, ['/b', '/a']), { workspace: '/a', sharedWith: ['/b'] });
  assert.deepEqual(projectsPatch(two, ['/b']), { workspace: '/b', sharedWith: [] });
  assert.deepEqual(projectsPatch(two, 'all'), all);
  for (const bad of [[], [''], ['/a', 3], ['/a\nb'], 'x', null, Array(51).fill('/a')]) assert.equal(projectsPatch(two, bad), null);
});

test('the store keeps, bounds and clears the project list', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'devices.json');
  const store = createDevicesStore({ file });
  const { device } = store.create({ name: 'Pad', platform: 'android', kind: 'adb-wifi', host: '192.168.1.2', port: 5555, workspace: '/a', sharedWith: ['/b', '/b', '/a', 7] });
  assert.deepEqual(createDevicesStore({ file }).get(device.id).sharedWith, ['/b']);
  assert.deepEqual(store.update(device.id, { workspace: '' }).device.sharedWith, []);
});

test('sharing with a folder that cannot be stored is refused instead of being dropped', () => {
  assert.equal(shareWithProject({ workspace: '/a', sharedWith: [] }, `/${'x'.repeat(1024)}`), null);
});
