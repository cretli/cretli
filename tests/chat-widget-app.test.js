import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildAppWidgetModel, describeAppWidgetLine, readAppWidgetProps } from '../lib/chat-widgets/types/app.js';
import { validateChatWidget } from '../lib/chat-widgets/registry.js';
import { renderAppWidgetBody } from '../app_front/features/chat/widgets/app/appWidgetView.js';
import { renderAppWidget } from '../app_front/features/chat/widgets/app/index.js';
import { WIDGET_MCP_TOOLS } from '../lib/mcp/builtin/widget-tools.js';
import { createChatWidgetStore } from '../lib/chat-widgets/store.js';
import { setBuiltinMcpRuntimeDeps } from '../lib/mcp/builtin/runtime-deps.js';
import { en } from '../app_front/i18n/en.js';
import { dataActions, flattenLit } from './helpers/flatten-lit.js';

const report = {
  ok: true, valid: true, workspace: '/ws',
  apps: [
    { id: 'web', name: 'Web dev', status: 'running', external: false, ports: [
      { port: 5173, listening: true, listener: { address: '127.0.0.1', pid: 10 }, ownedBy: 'app', health: { ok: true, code: 200, latencyMs: 3 } },
      { port: 9229, listening: false, ownedBy: '' },
    ] },
    { id: 'api', name: 'API', status: 'stopped', external: false, ports: [{ port: 3000, listening: false }] },
    { id: 'db', name: 'Postgres', status: 'running', external: true, ports: [{ port: 5432, listening: true, listener: { address: '0.0.0.0' } }] },
    { id: 'bad', name: 'Bad health', status: 'running', external: false, ports: [{ port: 8080, listening: true, health: { ok: false, code: 503 } }] },
  ],
  orphans: [],
};

// Props schema: app_id required, view status|embed.
assert.equal(validateChatWidget('app', { app_id: 'web' }).ok, true);
assert.equal(validateChatWidget('app', { app_id: 'web', view: 'status' }).ok, true);
assert.equal(validateChatWidget('app', { app_id: 'web', view: 'iframe' }).ok, false);
assert.equal(validateChatWidget('app', { app_id: '' }).ok, false);
assert.equal(validateChatWidget('app', { app_id: 'web', extra: 1 }).ok, false);
assert.deepEqual(readAppWidgetProps({ app_id: ' web ' }), { appId: 'web', view: 'status', supported: true });
assert.deepEqual(readAppWidgetProps({ app_id: 'web', view: 'embed' }), { appId: 'web', view: 'embed', supported: true });
assert.equal(readAppWidgetProps({ app_id: 'web', view: 'iframe' }).supported, false);

// View model: actions follow ownership and state; an external app is observed only.
{
  const running = buildAppWidgetModel(report, 'web');
  assert.equal(running.found, true);
  assert.equal(running.localUrl, 'http://127.0.0.1:5173');
  assert.deepEqual([running.canStart, running.canStop, running.canRestart], [false, true, true]);
  assert.equal(running.ports[0].health, 'ok');
  assert.equal(running.ports[1].health, 'none');
  const stopped = buildAppWidgetModel(report, 'api');
  assert.deepEqual([stopped.canStart, stopped.canStop, stopped.canRestart], [true, false, false]);
  const external = buildAppWidgetModel(report, 'db');
  assert.deepEqual([external.canStart, external.canStop, external.canRestart], [false, false, false]);
  assert.equal(buildAppWidgetModel(report, 'nope').found, false);
}

// Fallback text.
assert.equal(describeAppWidgetLine(report, 'web'), 'Web dev (web) — running, ports: 5173 listening, health ok; 9229 closed, http://127.0.0.1:5173');
assert.equal(describeAppWidgetLine(report, 'api'), 'API (api) — stopped, ports: 3000 closed');
assert.equal(describeAppWidgetLine(report, 'db'), 'Postgres (db) — running (external), ports: 5432 listening, http://127.0.0.1:5432');
assert.match(describeAppWidgetLine(report, 'gone'), /^App gone — not found in \.cretli\/apps\.json$/);
assert.match(describeAppWidgetLine(null, 'x'), /not found/);

// Renderer: every state.
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'web' }));
  assert.match(markup, /data-app-status="running"/);
  assert.ok(markup.includes(en.apps.statusRunning));
  assert.deepEqual(dataActions(markup), ['stop', 'restart']);
  assert.match(markup, /href="http:\/\/127\.0\.0\.1:5173"/);
  assert.match(markup, /data-health="ok"/);
  assert.match(markup, /data-port="9229" data-listening="false"/);
}
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'api', ctx: { busyAction: 'start', error: 'port-in-use' } }));
  assert.deepEqual(dataActions(markup), ['start']);
  assert.ok(markup.includes(en.apps.statusStopped));
  assert.match(markup, /role="alert">port-in-use/);
}
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'db' }));
  assert.deepEqual(dataActions(markup), [], 'an external app has no Start/Stop/Restart');
  assert.ok(markup.includes(en.chatWidgets.app.externalHint));
}
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'bad' }));
  assert.match(markup, /data-health="failing"/);
  assert.ok(markup.includes('health failing (503)'));
}
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'gone' }));
  assert.match(markup, /data-app-state="missing" data-app-ref="gone"/);
  assert.ok(markup.includes(en.chatWidgets.app.notFound));
}
{
  const markup = flattenLit(renderAppWidgetBody({ report, appId: 'web', view: 'iframe' }));
  assert.match(markup, /data-app-note="view"/);
  assert.match(markup, /data-app-status="running"/, 'an unsupported view falls back to the status view');
}
assert.ok(flattenLit(renderAppWidgetBody({ report: null, appId: 'web', loadError: true })).includes(en.chatWidgets.app.loadError));
assert.ok(flattenLit(renderAppWidgetBody({ report: null, appId: 'web' })).includes(en.chatWidgets.loading));
assert.ok(flattenLit(renderAppWidgetBody({ report, appId: 'web', loadError: true })).includes(en.chatWidgets.app.refreshError));
assert.match(flattenLit(renderAppWidget({ chatId: 'chat-1', props: { app_id: 'web' } })), /<cr-app-widget app-id="web" chat-id="chat-1" view="status">/);

// widget_show for `app` only reads the status: it never starts, stops or restarts the app.
const handler = WIDGET_MCP_TOOLS[0].handler;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-widget-app-'));
try {
  /** @type {string[]} */
  const calls = [];
  const snapshot = JSON.stringify(report);
  const appsService = {
    async status(/** @type {any} */ opts) { calls.push(`status:${opts?.dir}`); return structuredClone(report); },
    async start() { calls.push('start'); throw new Error('widget_show must not start an app'); },
    async stop() { calls.push('stop'); throw new Error('widget_show must not stop an app'); },
    async restart() { calls.push('restart'); throw new Error('widget_show must not restart an app'); },
    async takeover() { calls.push('takeover'); throw new Error('widget_show must not take over a port'); },
    put() { calls.push('put'); throw new Error('widget_show must not write the registry'); },
    add() { calls.push('add'); throw new Error('widget_show must not write the registry'); },
    remove() { calls.push('remove'); throw new Error('widget_show must not write the registry'); },
  };
  setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: createChatWidgetStore({ dataDir }), appsService });
  const session = { chatId: 'chat-1', workspaceFolder: dataDir };
  for (const appId of ['api', 'web']) {
    const result = await handler({ type: 'app', props: { app_id: appId } }, { session });
    const lines = result.content.map((/** @type {any} */ part) => part.text || '').join('\n').split('\n');
    assert.equal(lines[0], 'Chat widget app (live)');
    assert.equal(lines[1], describeAppWidgetLine(report, appId));
    assert.match(lines[2], /^cretli-widget id=/);
  }
  assert.deepEqual(calls, [`status:${dataDir}`, `status:${dataDir}`], 'only status reads, scoped to the chat workspace');
  assert.equal(JSON.stringify(report), snapshot, 'the app state is unchanged');

  // `embed` of an app without a declared `widget` is refused before an instance is stored.
  await assert.rejects(handler({ type: 'app', props: { app_id: 'web', view: 'embed' } }, { session }), /declares no "widget"/);
  assert.equal(createChatWidgetStore({ dataDir }).list('chat-1').length, 2);
  assert.deepEqual(calls.filter((call) => !call.startsWith('status:')), [], 'embed checks only read the status');

  // A failing status read never fails the tool.
  setBuiltinMcpRuntimeDeps({ appsService: { async status() { throw new Error('ss failed'); } } });
  const degraded = await handler({ type: 'app', props: { app_id: 'web' } }, { session });
  assert.match(degraded.content[0].text, /App details unavailable/);
} finally {
  setBuiltinMcpRuntimeDeps({ appsService: undefined });
  fs.rmSync(dataDir, { recursive: true, force: true });
}

{
  const shared = {
    lanHost: 'your-pc',
    apps: [{ id: 'preview', status: 'running', ports: [{ port: 4179, listening: true, role: 'http' }] }],
    exposures: [{ port: 4179, state: 'active', expiresAt: new Date(Date.now() + 60000).toISOString() }],
  };
  const render = () => flattenLit(renderAppWidgetBody({ report: shared, appId: 'preview' }));
  assert.ok(render().includes('href="http://your-pc:4179"'));
  assert.ok(render().includes(en.chatWidgets.app.openLan));
  assert.deepEqual(dataActions(render()), ['stop', 'restart']);
  const warning = () => flattenLit(renderAppWidgetBody({ report: { ...shared, outsideLanSources: true }, appId: 'preview' }));
  assert.ok(warning().includes(en.chatWidgets.app.vpnWarning));
  assert.ok(!render().includes(en.chatWidgets.app.vpnWarning));
  shared.exposures[0].state = 'closed';
  assert.ok(!warning().includes(en.chatWidgets.app.vpnWarning));
  assert.ok(!render().includes('your-pc'));
  shared.exposures[0].state = 'active';
  shared.exposures[0].expiresAt = new Date(0).toISOString();
  assert.ok(!render().includes('your-pc'));
}
