import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import express from 'express';
import { registerMcpRoutes } from '../lib/routes/mcp-routes.js';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { appendMcpAccess } from '../lib/mcp/mcp-access-log.js';
import { recordMcpServerEvent } from '../lib/mcp/mcp-server-log.js';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';
import { addChatAsync } from '../lib/persist/chats-persist.js';

const ALPHA = '/projects/alpha.code-workspace';

test('availability, access-log filters/summary and logs routes', async () => {
  const settings = loadSettings();
  settings.workspaces = [{ id: ALPHA, kind: 'file', workspaceFile: ALPHA, label: 'Alpha' }];
  saveSettings(settings);
  const created = await createMcpServer({
    name: 'Routes',
    transport: 'stdio',
    harnesses: ['claude'],
    scope: [ALPHA],
    connection: { command: 'node' },
  }, loadMcpDocument().revision);
  const id = created.server.id;
  appendMcpAccess({ serverId: id, serverName: 'Routes', tool: 'search', outcome: 'ok', chatId: 'c1', workspace: ALPHA, durationMs: 20 });
  appendMcpAccess({ serverId: id, serverName: 'Routes', tool: 'write', outcome: 'error', chatId: 'c2', workspace: ALPHA, durationMs: 40 });
  recordMcpServerEvent(id, 'auth_failed', { level: 'error', message: 'Authorization failed: Bearer abc123 rejected' });

  const app = express();
  app.use(express.json());
  registerMcpRoutes(app);
  const http = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${/** @type {any} */ (http).address().port}`;
  const get = async (path) => (await fetch(`${base}${path}`)).json();
  try {
    const availability = await get(`/api/mcp/servers/${id}/availability`);
    assert.equal(availability.ok, true);
    assert.equal(availability.availableWorkspaces, 1);
    const cell = availability.rows[0].harnesses.find((row) => row.harness === 'claude');
    assert.equal(cell.reason, 'available');
    assert.equal(availability.rows[0].harnesses.find((row) => row.harness === 'codex').reason, 'harness_excluded');
    const elsewhere = await get(`/api/mcp/servers/${id}/availability?workspace=${encodeURIComponent('/projects/other')}`);
    assert.equal(elsewhere.rows[0].harnesses.find((row) => row.harness === 'claude').reason, 'scope_excluded');
    assert.equal((await fetch(`${base}/api/mcp/servers/${id}/availability?chatId=missing-chat`)).status, 404);

    const chat = { id: 'chat-availability' };
    await addChatAsync(chat.id, 'Availability', ALPHA, '', undefined, { id: chat.id, agentTransport: 'claude' });
    const usable = await get(`/api/mcp/chat-availability?chatId=${chat.id}`);
    for (const row of loadMcpDocument().servers) {
      const single = await get(`/api/mcp/servers/${row.id}/availability?chatId=${chat.id}`);
      assert.equal(usable.serverIds.includes(row.id), single.chat.available, row.id);
    }
    assert.ok(usable.serverIds.includes(id));
    assert.equal((await fetch(`${base}/api/mcp/chat-availability?chatId=missing-chat`)).status, 404);

    const filtered = await get(`/api/mcp/access-log?serverId=${id}&outcome=error`);
    assert.deepEqual(filtered.entries.map((row) => row.tool), ['write']);
    const byChat = await get(`/api/mcp/access-log?serverId=${id}&chatId=c1`);
    assert.deepEqual(byChat.entries.map((row) => row.tool), ['search']);
    const summary = await get(`/api/mcp/access-log/summary?serverId=${id}`);
    assert.equal(summary.servers[0].count, 2);
    assert.equal(summary.servers[0].errors, 1);

    const logs = await get(`/api/mcp/servers/${id}/logs?workspace=${encodeURIComponent(ALPHA)}`);
    assert.equal(logs.ok, true);
    assert.match(logs.entries.at(-1).message, /Bearer \*\*\*/);
    assert.equal(logs.diagnosis.code, 'auth_failed');
    assert.equal(logs.state.lastError.event, 'auth_failed');
    const outside = await get(`/api/mcp/servers/${id}/logs?workspace=${encodeURIComponent('/projects/other')}`);
    assert.equal(outside.diagnosis.code, 'scope_excluded');
    const none = await get(`/api/mcp/servers/${id}/logs?level=error&afterSeq=${logs.lastSeq}`);
    assert.equal(none.entries.length, 0, 'afterSeq returns nothing when nothing new arrived');
    assert.equal((await fetch(`${base}/api/mcp/servers/nope/logs`)).status, 404);
  } finally {
    await new Promise((resolve) => /** @type {any} */ (http).close(resolve));
  }
});
