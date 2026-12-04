import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { createMcpServer, callContextTool } from '../lib/mcp/mcp-service.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { MCP_ACCESS_LOG_FILE, appendMcpAccess, readMcpAccessLog } from '../lib/mcp/mcp-access-log.js';
import { resolveDataPath } from '../lib/runtime-paths.js';

test('access log keeps newest first, filters by server and never stores arguments', () => {
  appendMcpAccess({ serverId: 'a', serverName: 'A', tool: 'one', outcome: 'ok', chatId: 'c1', harness: 'claude', durationMs: 12.4 });
  appendMcpAccess({ serverId: 'b', serverName: 'B', tool: 'two', outcome: 'denied', reason: 'plan mode' });
  appendMcpAccess({ serverId: 'a', serverName: 'A', tool: 'three', outcome: 'error', reason: 'boom' });
  const all = readMcpAccessLog();
  assert.deepEqual(all.map((row) => row.tool), ['three', 'two', 'one']);
  assert.deepEqual(readMcpAccessLog({ serverId: 'a' }).map((row) => row.tool), ['three', 'one']);
  assert.equal(all[2].ms, 12);
  assert.deepEqual(Object.keys(all[2]).sort(), ['at', 'chatId', 'harness', 'mode', 'ms', 'outcome', 'server', 'serverId', 'tool']);
});

test('calls to external servers are logged: unavailable server and Plan-mode denial', async () => {
  const created = await createMcpServer({
    name: 'Logged',
    transport: 'stdio',
    harnesses: ['claude'],
    connection: { command: 'node' },
    secrets: { API_KEY: 'super-secret-value' },
  }, loadMcpDocument().revision);
  const id = created.server.id;
  const context = { harness: 'claude', mode: 'plan', workspaceFolder: '/tmp/none' };

  const missing = await callContextTool({ ...context, harness: 'codex' }, id, 'send_message', { to: 'x' });
  assert.equal(missing.ok, false);
  const denied = await callContextTool(context, id, 'send_message', { to: 'x' });
  assert.equal(denied.denied, true);

  const rows = readMcpAccessLog({ serverId: id });
  assert.deepEqual(rows.map((row) => row.outcome), ['denied', 'unavailable']);
  assert.equal(rows[0].harness, 'claude');
  assert.equal(rows[0].mode, 'plan');
  assert.doesNotMatch(fs.readFileSync(resolveDataPath(MCP_ACCESS_LOG_FILE), 'utf8'), /"to":"x"|super-secret-value/);
});

test('secret values echoed in an error reason are masked', () => {
  appendMcpAccess({ serverId: 'z', tool: 't', outcome: 'error', reason: 'auth failed for key super-secret-value' });
  assert.match(readMcpAccessLog({ serverId: 'z' })[0].reason, /\*\*\*/);
});

test('filters by tool, chat, workspace, outcome and time; summary counts per server and tool', async () => {
  const { summarizeMcpAccess } = await import('../lib/mcp/mcp-access-log.js');
  appendMcpAccess({ serverId: 'f1', serverName: 'F', tool: 'search', outcome: 'ok', chatId: 'chat-a', workspace: '/w/a', durationMs: 10 });
  appendMcpAccess({ serverId: 'f1', serverName: 'F', tool: 'search', outcome: 'ok', chatId: 'chat-b', workspace: '/w/b', durationMs: 30 });
  appendMcpAccess({ serverId: 'f1', serverName: 'F', tool: 'write', outcome: 'error', chatId: 'chat-a', workspace: '/w/a', durationMs: 50, reason: 'boom' });
  appendMcpAccess({ serverId: 'f1', serverName: 'F', tool: 'write', outcome: 'denied', chatId: 'chat-a', workspace: '/w/a' });
  assert.equal(readMcpAccessLog({ serverId: 'f1', tool: 'search' }).length, 2);
  assert.equal(readMcpAccessLog({ serverId: 'f1', chatId: 'chat-a' }).length, 3);
  assert.equal(readMcpAccessLog({ serverId: 'f1', workspace: '/w/b' }).length, 1);
  assert.equal(readMcpAccessLog({ serverId: 'f1', outcome: 'error' })[0].tool, 'write');
  assert.equal(readMcpAccessLog({ serverId: 'f1', since: Date.now() + 60_000 }).length, 0);
  assert.equal(readMcpAccessLog({ serverId: 'f1', until: '2000-01-01T00:00:00Z' }).length, 0);
  assert.equal(readMcpAccessLog({ serverId: 'f1', since: '2000-01-01T00:00:00Z' }).length, 4);
  assert.equal(readMcpAccessLog({ limit: 10_000 }).length <= 500, true, 'limit is capped');

  const { servers } = summarizeMcpAccess({ serverId: 'f1' });
  assert.equal(servers.length, 1);
  const [row] = servers;
  assert.deepEqual([row.count, row.ok, row.errors, row.denied], [4, 2, 1, 1]);
  assert.equal(row.maxMs, 50);
  assert.equal(row.p50Ms, 30);
  assert.ok(row.lastAt);
  const search = row.tools.find((tool) => tool.tool === 'search');
  assert.deepEqual([search?.count, search?.p50Ms, search?.maxMs], [2, 10, 30]);
});

test('records keep only allow-listed fields: unknown input keys (arguments, results) are dropped', () => {
  appendMcpAccess(/** @type {any} */ ({
    serverId: 'g1', tool: 't', outcome: 'ok', workspace: '/w/g',
    arguments: { query: 'private-argument' }, result: 'private-result', output: 'private-output',
  }));
  const [row] = readMcpAccessLog({ serverId: 'g1' });
  assert.equal(row.workspace, '/w/g');
  assert.deepEqual(Object.keys(row).sort(), ['at', 'chatId', 'harness', 'mode', 'outcome', 'server', 'serverId', 'tool', 'workspace']);
  assert.doesNotMatch(fs.readFileSync(resolveDataPath(MCP_ACCESS_LOG_FILE), 'utf8'), /private-/);
});

test('F9: the workspace filter matches a registered workspace by any of its identities', async () => {
  const { loadSettings, saveSettings } = await import('../lib/persist/settings.js');
  const settings = loadSettings();
  settings.workspaces = [{ id: 'cretli:ws:f9', kind: 'folders', label: 'F9' }];
  settings.workspaceSidebarConfig = { 'cretli:ws:f9': { folder: '/home/me/f9-project' } };
  saveSettings(settings);
  appendMcpAccess({ serverId: 'h1', tool: 'by-id', outcome: 'ok', workspace: 'cretli:ws:f9' });
  appendMcpAccess({ serverId: 'h1', tool: 'by-folder', outcome: 'ok', workspace: '/home/me/f9-project' });
  appendMcpAccess({ serverId: 'h1', tool: 'elsewhere', outcome: 'ok', workspace: '/home/me/other' });
  assert.deepEqual(readMcpAccessLog({ serverId: 'h1', workspace: 'cretli:ws:f9' }).map((row) => row.tool), ['by-folder', 'by-id']);
  assert.deepEqual(readMcpAccessLog({ serverId: 'h1', workspace: '/home/me/f9-project' }).map((row) => row.tool), ['by-folder', 'by-id']);
  const { summarizeMcpAccess } = await import('../lib/mcp/mcp-access-log.js');
  assert.equal(summarizeMcpAccess({ serverId: 'h1', workspace: 'cretli:ws:f9' }).servers[0].count, 2);
});
