import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMcpServer } from '../lib/mcp/mcp-service.js';
import { callTool, describeToolCallError, isMcpConnectAuthFailure, testMcpServer, resetMcpRuntimeForTests } from '../lib/mcp/mcp-runtime.js';
import { loadMcpDocument } from '../lib/persist/mcp-persist.js';
import { normalizeMcpServers } from '../lib/mcp/mcp-config.js';
import { getMcpServerRuntimeState, readMcpServerLog } from '../lib/mcp/mcp-server-log.js';

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), 'helpers/mcp-fixture-server.js');

test('runtime feeds stderr and lifecycle events into the server log, masked', async () => {
  // The child writes to stderr before it starts the fixture MCP server.
  const boot = `process.stderr.write('booting with token=stderr-secret-1\\n'); await import(${JSON.stringify(pathToFileURL(fixture).href)});`;
  await createMcpServer({
    name: 'Logged runtime',
    enabled: true,
    harnesses: ['openrouter'],
    transport: 'stdio',
    connection: { command: process.execPath, args: ['--input-type=module', '-e', boot] },
  }, loadMcpDocument().revision);
  const server = normalizeMcpServers(loadMcpDocument().servers).find((row) => row.name === 'Logged runtime');
  assert.ok(server);
  const tested = await testMcpServer({ harness: 'openrouter', workspaceFolder: '/tmp/x', mode: 'agent' }, server);
  assert.equal(tested.ok, true, tested.error);
  // stderr arrives asynchronously; give the pipe a moment.
  for (let i = 0; i < 50 && !readMcpServerLog(server.id, { q: 'booting' }).entries.length; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { entries } = readMcpServerLog(server.id);
  const stderr = entries.find((row) => row.source === 'stderr');
  assert.equal(stderr?.message, 'booting with token=***');
  const events = entries.filter((row) => row.source === 'lifecycle').map((row) => row.event);
  assert.ok(events.includes('connecting'));
  assert.ok(events.includes('connected'));
  assert.ok(getMcpServerRuntimeState(server.id).lastConnectAt);
  assert.ok(entries.every((row) => !row.message.includes('stderr-secret-1')));

  // F6: a failed tool call logs the tool name and error class/code, never the server's message.
  const ctx = { harness: 'openrouter', workspaceFolder: '/tmp/x', mode: 'agent', sessionId: 'rt-log-session' };
  const failedCall = await callTool(ctx, server, 'no_such_tool', { note: 'argument-value-xyz' });
  assert.equal(failedCall.ok, false);
  const callLine = readMcpServerLog(server.id).entries.find((row) => row.event === 'call_failed');
  assert.ok(callLine, 'call failure recorded');
  assert.match(callLine.message, /^Tool no_such_tool failed \(\w+( -?\d+)?\)$/);
  assert.doesNotMatch(callLine.message, /Unknown tool|argument-value-xyz/);
  assert.equal(callLine.level, 'warn');

  const broken = { ...server, id: 'broken-srv', connection: { command: process.execPath, args: ['-e', 'process.stderr.write("fatal: boom\\n"); process.exit(3)'] } };
  const failed = await testMcpServer({ harness: 'openrouter', workspaceFolder: '/tmp/x', mode: 'agent' }, broken);
  assert.equal(failed.ok, false);
  const state = getMcpServerRuntimeState('broken-srv');
  assert.ok(state.lastError, 'connect failure recorded as the last error');
  await resetMcpRuntimeForTests();
});

test('F5: only real credential failures on connect count as authorization failures', () => {
  assert.equal(isMcpConnectAuthFailure(new Error('x'), 'Error POSTing to endpoint (HTTP 401): unauthorized'), true);
  assert.equal(isMcpConnectAuthFailure(new Error('x'), 'invalid_grant: token has been revoked'), true);
  const unauthorized = new Error('nope');
  unauthorized.name = 'UnauthorizedError';
  assert.equal(isMcpConnectAuthFailure(unauthorized, 'nope'), true);
  assert.equal(isMcpConnectAuthFailure(new Error('x'), 'spawn oauth-server ENOENT'), false);
  assert.equal(isMcpConnectAuthFailure(new Error('x'), 'Forbidden path 403 in config'), false);
  const coded = Object.assign(new Error('Unknown tool secret-arg'), { code: -32602 });
  assert.equal(describeToolCallError(coded), 'Error -32602');
  assert.equal(describeToolCallError({ name: 'Weird name!', code: 'has spaces and text' }), 'Weirdname');
});
