/**
 * Builtin MCP workspace registry tools: wsreg_list / wsreg_add / wsreg_update / wsreg_remove.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-wsreg-data-'));
process.env.CRETLI_DATA_DIR = dataDir;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-wsreg-fs-'));

const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
const { createCretliMcpToolHandlers, listBuiltinMcpReadToolNames, listBuiltinMcpMutatingToolNames } = await import('../lib/mcp/mcp-builtin-tools.js');
const { applyWorkspaceAddPath } = await import('../lib/workspace-list.js');
const { buildWorkspacesListWithRouteKeys } = await import('../lib/workspace-registry-service.js');
const { invalidateWorkspacesCache } = await import('../lib/routes/settings-routes.js');

const agent = createCretliMcpToolHandlers({}, { chatId: 'c1', workspaceFolder: scratch, mode: 'agent' });

/**
 * @param {string} name
 * @returns {string}
 */
function makeDir(name) {
  const dir = path.join(scratch, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Seed an active workspace so every test can check it is left alone.
 */
function resetSettings() {
  const settings = {};
  applyWorkspaceAddPath(settings, makeDir('active-app'), { preferFolders: true });
  saveSettings(settings);
  return settings;
}

test('wsreg_add registers a folder workspace idempotently without switching the active one', async () => {
  const before = resetSettings();
  const dir = makeDir('my-app');
  const first = await agent.wsreg_add({ path: dir, label: 'My app' });
  assert.equal(first.isError, false, first.content[0].text);
  assert.equal(first.structuredContent.created, true);
  const row = first.structuredContent.workspace;
  assert.match(row.id, /^cretli:ws:/);
  assert.equal(row.kind, 'folders');
  assert.equal(row.label, 'My app');
  assert.deepEqual(row.folders, [dir]);
  assert.ok(row.route_key);
  let settings = loadSettings();
  assert.equal(settings.workspaces.length, 2);
  assert.equal(settings.workspaces.find((entry) => entry.id === row.id).label, 'My app');
  assert.equal(settings.workspaceFile, before.workspaceFile);
  assert.equal(settings.workspaceFolder, before.workspaceFolder);
  // The REST list builder (GET /api/workspaces) shows the same row.
  const restList = buildWorkspacesListWithRouteKeys(settings).list;
  assert.ok(restList.some((item) => item.id === row.id && item.workspaceKey === row.route_key));
  const again = await agent.wsreg_add({ path: `${dir}/` });
  assert.equal(again.isError, false);
  assert.equal(again.structuredContent.created, false);
  assert.equal(again.structuredContent.workspace.id, row.id);
  settings = loadSettings();
  assert.equal(settings.workspaces.length, 2);
  const listed = await agent.wsreg_list({});
  assert.equal(listed.isError, false);
  assert.equal(listed.structuredContent.total, 2);
  const listedRow = listed.structuredContent.items.find((item) => item.id === row.id);
  assert.equal(listedRow.route_key, row.route_key);
  assert.equal(listedRow.active, false);
  assert.equal(listed.structuredContent.items.filter((item) => item.active).length, 1);
});

test('wsreg_add keeps a directory with a .code-workspace a folder workspace by default', async () => {
  resetSettings();
  const dir = makeDir('with-file');
  fs.writeFileSync(path.join(dir, 'with-file.code-workspace'), JSON.stringify({ folders: [{ path: '.' }] }));
  const asFolder = await agent.wsreg_add({ path: dir });
  assert.equal(asFolder.structuredContent.workspace.kind, 'folders');
  const asFile = await agent.wsreg_add({ path: dir, prefer_folder: false });
  assert.equal(asFile.structuredContent.created, true);
  // A file is imported once into a Cretli-owned folder workspace.
  assert.equal(asFile.structuredContent.workspace.kind, 'folders');
  assert.equal(asFile.structuredContent.workspace.imported_from, path.join(dir, 'with-file.code-workspace').replace(/\\/g, '/'));
  const asFileAgain = await agent.wsreg_add({ path: path.join(dir, 'with-file.code-workspace') });
  assert.equal(asFileAgain.structuredContent.created, false);
  assert.equal(loadSettings().workspaces.length, 3);
});

test('wsreg_add rejects relative, ~, missing and non-workspace paths', async () => {
  resetSettings();
  const cases = [
    [{ path: 'relative/dir' }, 'VALIDATION_ERROR'],
    [{ path: '~/my-app' }, 'VALIDATION_ERROR'],
    [{ path: '' }, 'VALIDATION_ERROR'],
    [{ path: path.join(scratch, 'does-not-exist') }, 'NOT_FOUND'],
  ];
  const plainFile = path.join(scratch, 'notes.txt');
  fs.writeFileSync(plainFile, 'x');
  cases.push([{ path: plainFile }, 'VALIDATION_ERROR']);
  for (const [args, code] of cases) {
    const result = await agent.wsreg_add(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(result.structuredContent.code, code, JSON.stringify(args));
  }
  assert.equal(loadSettings().workspaces.length, 1);
});

test('wsreg_remove needs confirm, guards the active workspace and deletes no files', async () => {
  const before = resetSettings();
  const dir = makeDir('to-remove');
  const added = await agent.wsreg_add({ path: dir });
  const id = added.structuredContent.workspace.id;
  const noConfirm = await agent.wsreg_remove({ id });
  assert.equal(noConfirm.structuredContent.code, 'VALIDATION_ERROR');
  const missing = await agent.wsreg_remove({ id: 'cretli:ws:nope', confirm: true });
  assert.equal(missing.structuredContent.code, 'NOT_FOUND');
  const removed = await agent.wsreg_remove({ id, confirm: true });
  assert.equal(removed.isError, false, removed.content[0].text);
  let settings = loadSettings();
  assert.equal(settings.workspaces.length, 1);
  assert.equal(settings.workspaceSidebarConfig?.[id], undefined);
  assert.ok(!JSON.stringify(settings.workspaceRouteKeys || {}).includes(id));
  assert.equal(settings.workspaceFile, before.workspaceFile);
  assert.ok(fs.existsSync(dir));
  const activeGuard = await agent.wsreg_remove({ id: before.workspaceFile, confirm: true });
  assert.equal(activeGuard.structuredContent.code, 'VALIDATION_ERROR');
  const forced = await agent.wsreg_remove({ id: before.workspaceFile, confirm: true, force_active: true });
  assert.equal(forced.isError, false);
  assert.equal(forced.structuredContent.was_active, true);
  settings = loadSettings();
  assert.equal((settings.workspaces || []).length, 0);
  assert.equal(settings.workspaceFile, undefined);
  assert.ok(fs.existsSync(path.join(scratch, 'active-app')));
});

test('wsreg_update sets an image or emoji icon and colour, and clears them', async () => {
  resetSettings();
  const dir = makeDir('iconed');
  const id = (await agent.wsreg_add({ path: dir })).structuredContent.workspace.id;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const file = path.join(dir, 'icon.png');
  fs.writeFileSync(file, png);

  const image = await agent.wsreg_update({ id, icon_path: file, color: 'Teal' });
  assert.equal(image.isError, false, image.content[0].text);
  const token = image.structuredContent.icon;
  assert.match(token, /^img:[a-f0-9]{24}\.png$/);
  assert.ok(fs.existsSync(path.join(dataDir, 'workspace-icons', token.slice(4))));
  assert.equal(loadSettings().workspaceSidebarConfig[id].color, 'teal');

  const emoji = await agent.wsreg_update({ id, icon: '🍼' });
  assert.equal(emoji.structuredContent.icon, '🍼');
  assert.equal(emoji.structuredContent.color, 'teal');
  assert.ok(Object.keys(loadSettings().workspaceSidebarConfig[id].folders).length > 0);

  const cleared = await agent.wsreg_update({ id, icon: '', color: '' });
  assert.equal(cleared.isError, false, cleared.content[0].text);
  const entry = loadSettings().workspaceSidebarConfig[id];
  assert.equal(entry.icon, undefined);
  assert.equal(entry.color, undefined);
});

test('wsreg_update adds and removes folders as context folders and keeps one folder', async () => {
  resetSettings();
  const dir = makeDir('hub');
  const extra = makeDir('shared-lib');
  const id = (await agent.wsreg_add({ path: dir })).structuredContent.workspace.id;

  const added = await agent.wsreg_update({ id, folders_add: [extra, `${extra}/`] });
  assert.equal(added.isError, false, added.content[0].text);
  assert.deepEqual(added.structuredContent.folders_added, [extra]);
  assert.deepEqual(added.structuredContent.workspace.folders, [dir, extra]);
  const stored = loadSettings().workspaceSidebarConfig[id].folders[extra];
  assert.equal(stored.enabled, true);
  // An agent never grants the repo role.
  assert.notEqual(stored.role, 'repo');

  const again = await agent.wsreg_update({ id, folders_add: [extra] });
  assert.deepEqual(again.structuredContent.folders_added, []);

  for (const [args, code] of [
    [{ id, folders_add: ['relative/dir'] }, 'VALIDATION_ERROR'],
    [{ id, folders_add: [path.join(scratch, 'missing-dir')] }, 'NOT_FOUND'],
    [{ id, folders_add: 'not-an-array' }, 'VALIDATION_ERROR'],
    [{ id, folders_remove: [path.join(scratch, 'not-in-row')] }, 'NOT_FOUND'],
    [{ id, folders_remove: [dir, extra] }, 'VALIDATION_ERROR'],
  ]) {
    const result = await agent.wsreg_update(args);
    assert.equal(result.structuredContent.code, code, JSON.stringify(args));
  }

  const removed = await agent.wsreg_update({ id, folders_remove: [extra] });
  assert.equal(removed.isError, false, removed.content[0].text);
  assert.deepEqual(removed.structuredContent.workspace.folders, [dir]);
  assert.ok(fs.existsSync(extra));
});

test('wsreg_update refuses foreign paths, unknown tokens and ambiguous input', async () => {
  resetSettings();
  const id = loadSettings().workspaceFile;
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-wsreg-outside-'));
  const file = path.join(outside, 'icon.png');
  fs.writeFileSync(file, 'x');
  const inside = path.join(makeDir('active-app'), 'link.png');
  fs.symlinkSync(file, inside);
  for (const args of [
    { id, icon_path: file },
    { id, icon_path: inside },
    { id, icon: `img:${'a'.repeat(24)}.png` },
    { id, icon: '<b>' },
    { id, icon: 'a', icon_path: file },
    { id, color: 'mauve' },
    { id },
  ]) {
    const result = await agent.wsreg_update(args);
    assert.equal(result.structuredContent.code, 'VALIDATION_ERROR', JSON.stringify(args));
  }
  fs.rmSync(outside, { recursive: true, force: true });
});

test('read/write classification and Ask / Scout gating', async () => {
  resetSettings();
  assert.ok(listBuiltinMcpReadToolNames().includes('wsreg_list'));
  assert.ok(listBuiltinMcpMutatingToolNames().includes('wsreg_add'));
  assert.ok(listBuiltinMcpMutatingToolNames().includes('wsreg_remove'));
  assert.ok(listBuiltinMcpMutatingToolNames().includes('wsreg_update'));
  const ask = createCretliMcpToolHandlers({}, { chatId: 'c1', workspaceFolder: scratch, mode: 'ask' });
  const scout = createCretliMcpToolHandlers(
    { isWorkspaceScoutChat: () => true },
    { chatId: 'c1', workspaceFolder: scratch, mode: 'agent' },
  );
  for (const handlers of [ask, scout]) {
    const add = await handlers.wsreg_add({ path: makeDir('gated') });
    assert.equal(add.structuredContent.code, 'PLAN_MODE_DENIED');
    const remove = await handlers.wsreg_remove({ id: loadSettings().workspaceFile, confirm: true, force_active: true });
    assert.equal(remove.structuredContent.code, 'PLAN_MODE_DENIED');
    const list = await handlers.wsreg_list({});
    assert.equal(list.isError, false);
  }
  assert.equal(loadSettings().workspaces.length, 1);
  invalidateWorkspacesCache();
});

test.after(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
});

test('project_ws_* aliases mirror wsreg_* (same schema, read-only flag and results)', async () => {
  resetSettings();
  const { WORKSPACE_REGISTRY_MCP_TOOLS } = await import('../lib/mcp/builtin/workspace-registry-tools.js');
  for (const base of ['list', 'add', 'update', 'remove']) {
    const old = WORKSPACE_REGISTRY_MCP_TOOLS.find((t) => t.name === `wsreg_${base}`);
    const alias = WORKSPACE_REGISTRY_MCP_TOOLS.find((t) => t.name === `project_ws_${base}`);
    assert.ok(old && alias, base);
    assert.deepEqual(alias.inputSchema, old.inputSchema);
    assert.equal(alias.readOnly, old.readOnly);
    assert.equal(alias.handler, old.handler);
    assert.match(alias.description, new RegExp(`^Alias of wsreg_${base}`));
  }
  assert.ok(listBuiltinMcpReadToolNames().includes('project_ws_list'));
  assert.ok(listBuiltinMcpMutatingToolNames().includes('project_ws_add'));
  const viaOld = await agent.wsreg_list({});
  const viaAlias = await agent.project_ws_list({});
  assert.deepEqual(viaAlias.structuredContent, viaOld.structuredContent);
  const dir = makeDir('alias-app');
  const created = await agent.project_ws_add({ path: dir });
  assert.equal(created.structuredContent.created, true);
  const again = await agent.wsreg_add({ path: dir });
  assert.equal(again.structuredContent.created, false);
  assert.equal(again.structuredContent.workspace.id, created.structuredContent.workspace.id);
});

test('restore a hidden project through the alias without duplicating its folders', async () => {
  resetSettings();
  const dir = makeDir('hidden');
  const { id } = (await agent.wsreg_add({ path: dir })).structuredContent.workspace;
  await agent.project_ws_update({ id, enabled: false, label: 'Example' });
  const list = await agent.project_ws_list({});
  assert.match(list.content[0].text, /Example .*\[disabled\]/);
  assert.equal(list.structuredContent.items.find(row => row.id === id).enabled, false);
  assert.equal((await agent.wsreg_update({ id, enabled: 'false' })).isError, true);
  const row = (await agent.project_ws_update({ id, enabled: true })).structuredContent.workspace;
  assert.equal(row.enabled, true);
  assert.equal(row.label, 'Example');
  assert.deepEqual(row.folders, [dir]);
  assert.equal(loadSettings().workspaces.length, 2);
});
