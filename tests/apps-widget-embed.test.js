import './helpers/isolated-data-dir.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { buildAppWidgetModel, describeAppWidgetLine } from '../lib/chat-widgets/types/app.js';
import { renderAppWidget } from '../app_front/features/chat/widgets/app/index.js';
import { renderAppWidgetBody } from '../app_front/features/chat/widgets/app/appWidgetView.js';
import { en } from '../app_front/i18n/en.js';
import { flattenLit } from './helpers/flatten-lit.js';

const widget = { port: 5173, path: '/widget', title: 'Cost calculator', height: 420 };
const report = {
  ok: true, valid: true, workspace: '/ws',
  apps: [
    { id: 'calc', name: 'Calc', status: 'stopped', external: false, ports: [{ port: 5173, listening: false }], widget },
    { id: 'live', name: 'Live', status: 'running', external: false, ports: [{ port: 5174, listening: true }], widget: { ...widget, port: 5174 } },
  ],
  orphans: [],
};

test('widget_show embed for a stopped app does not start it and reports state + canStart', async () => {
  const handler = WIDGET_MCP_TOOLS[0].handler;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'apps-widget-embed-'));
  /** @type {string[]} */
  const calls = [];
  const refuse = (/** @type {string} */ name) => async () => { calls.push(name); throw new Error(`widget_show must not ${name}`); };
  try {
    setBuiltinMcpRuntimeDeps({
      dataDir,
      chatWidgetStore: createChatWidgetStore({ dataDir }),
      appsService: {
        async status() { calls.push('status'); return structuredClone(report); },
        start: refuse('start'), stop: refuse('stop'), restart: refuse('restart'), takeover: refuse('takeover'),
        put: refuse('put'), add: refuse('add'), remove: refuse('remove'),
      },
    });
    const session = { chatId: 'chat-embed-1', workspaceFolder: dataDir };
    const result = await handler({ type: 'app', props: { app_id: 'calc', view: 'embed' } }, { session });
    const text = result.content.map((/** @type {any} */ part) => part.text || '').join('\n');
    assert.match(text, /^Chat widget app \(live\)/);
    assert.match(text, /was not started \(state: stopped, canStart: true\)/);
    assert.match(text, /cretli-widget id=/);
    assert.deepEqual([...new Set(calls)], ['status'], 'only status reads');
    const stored = createChatWidgetStore({ dataDir }).list('chat-embed-1');
    assert.equal(stored.length, 1);
    assert.deepEqual(stored[0].props, { app_id: 'calc', view: 'embed' });

    const running = await handler({ type: 'app', props: { app_id: 'live', view: 'embed' } }, { session });
    assert.match(running.content[0].text, /widget "Cost calculator" \(port 5174, path \/widget\) is shown in the chat/);
    assert.deepEqual([...new Set(calls)], ['status']);
  } finally {
    setBuiltinMcpRuntimeDeps({ appsService: undefined });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('view model and front render of the embed view', () => {
  const model = /** @type {any} */ (buildAppWidgetModel(report, 'calc'));
  assert.deepEqual(model.widget, { port: 5173, path: '/widget', title: 'Cost calculator', height: 420 });
  assert.equal(model.canStart, true);
  assert.match(describeAppWidgetLine(report, 'calc', 'status'), /^Calc \(calc\) — stopped/);

  // A stopped embed shows its state and the Start button, never a frame.
  const stopped = flattenLit(renderAppWidgetBody({ report, appId: 'calc', view: 'embed' }));
  assert.match(stopped, /data-app-embed="stopped"/);
  assert.match(stopped, /data-action="start"/);
  assert.ok(stopped.includes(en.chatWidgets.app.embedStopped));
  assert.doesNotMatch(stopped, /<iframe|cr-app-embed/);
  assert.doesNotMatch(stopped, /data-app-note="view"/);

  // A running embed renders the sandbox frame host with the declared title and height.
  const running = flattenLit(renderAppWidgetBody({ report, appId: 'live', view: 'embed', ctx: { widgetId: 'w-1', chatId: 'chat-1', live: true } }));
  assert.match(running, /<cr-app-embed/);
  assert.match(running, /widget-id="w-1"/);
  assert.match(running, /frame-title="Cost calculator"/);
  assert.match(running, /frame-height="420"/);

  assert.match(flattenLit(renderAppWidget({ id: 'w-1', chatId: 'chat-1', state: 'live', props: { app_id: 'calc', view: 'embed' } })),
    /<cr-app-widget app-id="calc" chat-id="chat-1" view="embed" widget-id="w-1" widget-state="live">/);
});
