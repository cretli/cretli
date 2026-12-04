/**
 * project_list / project_show: workspace filtering and field omission.
 */
import './helpers/isolated-data-dir.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCretliMcpToolHandlers, CRETILI_MCP_TOOL_DEFS, listBuiltinMcpReadToolNames } from '../lib/mcp/mcp-builtin-tools.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createProjectStore } from '../lib/projects/store.js';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-mcp-'));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-projects-ws-'));
const wsA = path.join(root, 'a');
const wsB = path.join(root, 'b');
fs.mkdirSync(wsA);
fs.mkdirSync(wsB);
setBuiltinMcpRuntimeDeps({ dataDir });

const store = createProjectStore({ dataDir });
const shared = store.create({
  name: 'Shared shop',
  notes: 'NOTES_MARKER contract with vendor',
  workspaceFolders: [wsA, wsB],
  environments: [{
    kind: 'production',
    label: 'Prod',
    app: { workspaceFolder: wsA, appId: 'shop-web' },
    hosts: [
      { id: 'bastion', alias: 'bastion', hostname: 'b.example.com', keyRefs: ['KEYREF_MARKER ~/.ssh/id_ed25519'], notes: 'HOSTNOTE_MARKER' },
      { id: 'web', alias: 'web', hostname: 'web.example.com', port: 2222, user: 'deploy', jumpHostId: 'bastion', hostKeyFingerprints: [`SHA256:${'B'.repeat(43)}`] },
    ],
    access: [{ person: 'ACCESS_MARKER Ann', via: 'key', keyRef: 'ann' }],
  }],
});
const onlyB = store.create({ name: 'Only B', workspaceFolders: [wsB], environments: [] });
const instanceId = store.instanceId();

function textOf(result) {
  return JSON.stringify(result);
}

test('project tools are registered read-only in the catalog', () => {
  const names = CRETILI_MCP_TOOL_DEFS.map((def) => def.name);
  assert.ok(names.includes('project_list'));
  assert.ok(names.includes('project_show'));
  const read = listBuiltinMcpReadToolNames();
  assert.ok(read.includes('project_list') && read.includes('project_show'));
});

test('a chat in workspace A only sees projects linked to A', async () => {
  const agentA = createCretliMcpToolHandlers({}, { chatId: 'c-a', workspaceFolder: wsA, mode: 'plan' });
  const listA = await agentA.project_list({});
  assert.equal(listA.isError, false);
  assert.deepEqual(listA.structuredContent.projects.map((p) => p.id), [shared.id]);
  assert.equal(textOf(listA).includes('Only B'), false);

  const hidden = await agentA.project_show({ project: onlyB.id });
  assert.equal(hidden.isError, true);
  assert.equal(textOf(hidden).includes('Only B'), false);
  const hiddenBySlug = await agentA.project_show({ project: onlyB.slug });
  assert.equal(hiddenBySlug.isError, true);

  const agentB = createCretliMcpToolHandlers({}, { chatId: 'c-b', workspaceFolder: `${wsB}/`, mode: 'agent' });
  const listB = await agentB.project_list({});
  assert.deepEqual(listB.structuredContent.projects.map((p) => p.id).sort(), [shared.id, onlyB.id].sort());

  const other = createCretliMcpToolHandlers({}, { chatId: 'c-x', workspaceFolder: root, mode: 'agent' });
  assert.deepEqual((await other.project_list({})).structuredContent.projects, []);
});

test('responses omit access, notes, key locations and the instance id', async () => {
  const agentA = createCretliMcpToolHandlers({}, { chatId: 'c-a', workspaceFolder: wsA, mode: 'plan' });
  const shown = await agentA.project_show({ project: shared.slug });
  assert.equal(shown.isError, false);
  const detail = shown.structuredContent.project;
  assert.equal(detail.id, shared.id);
  const web = detail.environments[0].hosts.find((h) => h.id === 'web');
  assert.deepEqual(web, {
    id: 'web', alias: 'web', hostname: 'web.example.com', port: 2222, user: 'deploy', jumpHostId: 'bastion',
    hostKeyFingerprints: [`SHA256:${'B'.repeat(43)}`],
  });
  assert.deepEqual(detail.environments[0].app, { workspaceFolder: wsA, appId: 'shop-web' });

  for (const result of [shown, await agentA.project_list({})]) {
    const text = textOf(result);
    for (const marker of ['NOTES_MARKER', 'HOSTNOTE_MARKER', 'KEYREF_MARKER', 'ACCESS_MARKER', '"access"', '"notes"', '"keyRefs"', '"keyRef"', 'instanceId', instanceId]) {
      assert.equal(text.includes(marker), false, `leaked ${marker}`);
    }
  }
});
