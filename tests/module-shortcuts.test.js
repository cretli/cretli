import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleShortcutPanels } from '../app_front/features/projects/moduleShortcutPanels.js';
import { readModuleViewPrefs, writeModuleViewPrefs, visibleModuleShortcuts } from '../app_front/features/projects/moduleViewPrefs.js';
import { snapshotModuleOperationTarget, selectOperationDevice } from '../lib/projects/module-operation-target.js';
import { recommendModuleTools } from '../lib/mcp/module-tool-recommendations.js';
import { markDeferredMcpTools } from '../lib/mcp/mcp-deferred-tools.js';

const modules = [
  { id: 'android', name: 'Android', capabilities: ['android'] },
  { id: 'web', name: 'Web', capabilities: ['web'] },
];

function memoryStorage() {
  const values = new Map();
  return { getItem: (key) => values.get(key) || null, setItem: (key, value) => values.set(key, value) };
}

test('two chats retain operation targets while user view choices change', () => {
  const storage = memoryStorage();
  const a = snapshotModuleOperationTarget({ ok: true, module: modules[0], identity: { workspaceId: 'ws', moduleId: 'android' }, resolvedPath: '/ws/android' }, 'device-a');
  const b = snapshotModuleOperationTarget({ ok: true, module: modules[1], identity: { workspaceId: 'ws', moduleId: 'web' }, resolvedPath: '/ws/web' });
  writeModuleViewPrefs(storage, 'ws', { mode: 'selected', selected: ['web'], pinned: ['android'] }, modules);
  assert.deepEqual(visibleModuleShortcuts(modules, readModuleViewPrefs(storage, 'ws', modules)).map((row) => row.id), ['web']);
  assert.equal(a.moduleId, 'android');
  assert.equal(a.deviceId, 'device-a');
  assert.equal(b.moduleId, 'web');
  assert.equal(b.path, '/ws/web');
  assert.equal(Object.isFrozen(a), true);
});

test('view preferences are separate by project and ignore missing modules', () => {
  const storage = memoryStorage();
  writeModuleViewPrefs(storage, 'one', { mode: 'pinned', pinned: ['android', 'missing'] }, modules);
  writeModuleViewPrefs(storage, 'two', { mode: 'selected', selected: ['web'] }, modules);
  assert.deepEqual(readModuleViewPrefs(storage, 'one', modules).pinned, ['android']);
  assert.deepEqual(readModuleViewPrefs(storage, 'two', modules).selected, ['web']);
});

test('ambiguous targets and devices demand explicit selection', () => {
  assert.equal(snapshotModuleOperationTarget({ ok: true, source: 'ambiguous', module: null }).error, 'module-selection-required');
  assert.equal(selectOperationDevice([{ id: 'one' }, { id: 'two' }]).error, 'device-selection-required');
  assert.equal(selectOperationDevice([{ id: 'one' }, { id: 'two' }], 'two').device.id, 'two');
});

test('recommendations read the catalog without changing permissions or deferred state', () => {
  const original = [
    { name: 'mcp__cretli_builtincretl__browser_open', description: 'Open a web page' },
    { name: 'android_device', description: 'Select Android emulator', _meta: { permission: 'deny' } },
  ];
  const marked = markDeferredMcpTools(original);
  const web = recommendModuleTools(modules[1], marked);
  const android = recommendModuleTools(modules[0], marked);
  assert.deepEqual(web.map((row) => row.name), ['mcp__cretli_builtincretl__browser_open']);
  assert.deepEqual(android.map((row) => row.name), ['android_device']);
  assert.equal(android[0].deferred, true);
  assert.equal(original[1]._meta.permission, 'deny');
  assert.equal(original[1]._meta['anthropic/alwaysLoad'], undefined);
});

test('capability shortcuts keep shared navigation destinations available', () => {
  assert.deepEqual(moduleShortcutPanels(modules[0]), ['devices', 'terminal']);
  assert.deepEqual(moduleShortcutPanels(modules[1]), ['browser', 'files']);
  assert.deepEqual(moduleShortcutPanels({ capabilities: ['web', 'linux'] }), ['browser', 'files', 'terminal']);
});
