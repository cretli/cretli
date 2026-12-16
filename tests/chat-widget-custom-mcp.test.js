/**
 * MCP tools of custom widgets: `widget_list` and `widget_validate` are read-only and report
 * packages with their errors and hash; `widget_show` accepts `custom:<id>` only for a valid,
 * enabled package and props that match its propsSchema.
 */
import './helpers/isolated-data-dir.js';
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createCustomWidgetService, setCustomWidgetService } from '../lib/chat-widgets/custom/index.js';
import { lookupBuiltinWidgetTool } from '../lib/chat-widgets/custom/tool-runner.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cretli-custom-mcp-'));
const dataDir = path.join(root, 'data');
const ws = path.join(root, 'ws');
fs.mkdirSync(dataDir, { recursive: true });
/** @param {string} id @param {Record<string, string>} files */
function pkg(id, files) {
  const dir = path.join(ws, '.cretli', 'widgets', id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
}
pkg('todo-ready', {
  'widget.json': JSON.stringify({ id: 'todo-ready', title: 'Ready todos', permissions: { tools: ['todo_list'] }, propsSchema: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false } }),
  'index.html': '<p>x</p>',
});
pkg('broken', { 'widget.json': JSON.stringify({ id: 'broken', title: 'Broken', permissions: { tools: ['rm_rf'] } }), 'index.html': '<p>x</p>' });

const service = createCustomWidgetService({ dataDir, lookupTool: lookupBuiltinWidgetTool, getChat: async () => ({ workspaceFolder: ws }), isRegisteredFolder: () => true });
setCustomWidgetService(service);
const store = createChatWidgetStore({ dataDir });
setBuiltinMcpRuntimeDeps({ chatWidgetStore: store, dataDir });
after(() => {
  setCustomWidgetService(null);
  fs.rmSync(root, { recursive: true, force: true });
});

/** @param {string} name */
const tool = (name) => /** @type {any} */ (WIDGET_MCP_TOOLS.find((entry) => entry.name === name));
const session = { chatId: 'chat-mcp-1', workspaceFolder: ws, mode: 'agent' };

describe('custom widget MCP tools', () => {
  it('widget_list and widget_validate are read-only', () => {
    assert.equal(tool('widget_list').readOnly, true);
    assert.equal(tool('widget_validate').readOnly, true);
  });

  it('widget_list reports built-in types and packages with validity', async () => {
    const result = await tool('widget_list').handler({}, { session, client: {} });
    const data = result.structuredContent;
    assert.ok(data.builtin.includes('todo'));
    assert.ok(!data.builtin.includes('consent'), 'server-only types are not offered');
    const ready = data.packages.find((/** @type {any} */ row) => row.id === 'todo-ready');
    assert.equal(ready.type, 'custom:todo-ready');
    assert.equal(ready.valid, true);
    assert.deepEqual(ready.tools, ['todo_list']);
    const broken = data.packages.find((/** @type {any} */ row) => row.id === 'broken');
    assert.equal(broken.valid, false);
    assert.deepEqual(broken.errors, ['tool_not_in_catalog']);
  });

  it('widget_validate explains the errors and refuses bad ids', async () => {
    const bad = await tool('widget_validate').handler({ id: 'broken' }, { session, client: {} });
    assert.match(bad.content[0].text, /tool_not_in_catalog/);
    const good = await tool('widget_validate').handler({ id: 'custom:todo-ready' }, { session, client: {} });
    assert.match(good.content[0].text, /is valid/);
    assert.match(good.structuredContent.hash, /^[a-f0-9]{64}$/);
    await assert.rejects(tool('widget_validate').handler({ id: '../x' }, { session, client: {} }), /lowercase/);
  });

  it('widget_show creates custom:<id> only for a valid package and schema-valid props', async () => {
    const shown = await tool('widget_show').handler({ type: 'custom:todo-ready', props: { limit: 5 } }, { session, client: {} });
    assert.match(shown.content[0].text, /cretli-widget id=/);
    assert.match(shown.content[0].text, /approves this exact version/);
    await assert.rejects(tool('widget_show').handler({ type: 'custom:todo-ready', props: { limit: 'x' } }, { session, client: {} }), /integer/);
    await assert.rejects(tool('widget_show').handler({ type: 'custom:broken', props: {} }, { session, client: {} }), /not valid/);
    await assert.rejects(tool('widget_show').handler({ type: 'custom:missing', props: {} }, { session, client: {} }), /package_not_found/);
    const subject = service.resolvePackage('todo-ready', ws).subject;
    service.setEnabled(subject, false);
    await assert.rejects(tool('widget_show').handler({ type: 'custom:todo-ready', props: {} }, { session, client: {} }), /disabled/);
    service.setEnabled(subject, true);
  });
});
