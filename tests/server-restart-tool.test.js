import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SERVER_MCP_TOOLS, listActiveWatcherCycles, runServerRestartTool } from '../lib/mcp/builtin/server-tools.js';
import { listBuiltinMcpMutatingToolNames } from '../lib/mcp/builtin/catalog.js';

const idle = () => ({ unknown: false, cycles: [] });

test('server_restart is a mutating builtin tool that requires confirm and reason', async () => {
  const tool = SERVER_MCP_TOOLS.find((entry) => entry.name === 'server_restart');
  assert.ok(tool);
  assert.equal(tool.readOnly, false);
  assert.deepEqual(tool.inputSchema.required, ['confirm', 'reason']);
  await assert.rejects(runServerRestartTool({ reason: 'x' }, { listCycles: idle, requestRestart: () => ({ ok: true }) }), /confirm must be true/);
  await assert.rejects(runServerRestartTool({ confirm: true }, { listCycles: idle, requestRestart: () => ({ ok: true }) }), /reason is required/);
});

test('server_restart refuses while a Watcher cycle runs in any workspace', async () => {
  let called = false;
  await assert.rejects(
    runServerRestartTool({ confirm: true, reason: 'load change' }, {
      listCycles: () => ({ unknown: false, cycles: [{ workspaceFolder: '/w/other', chatId: 'c1' }] }),
      requestRestart: () => { called = true; return { ok: true }; },
    }),
    (error) => error.code === 'CONFLICT' && /Watcher cycles are running \(1 in \/w\/other\)/.test(error.message),
  );
  assert.equal(called, false, 'the restart is never requested');
  await assert.rejects(
    runServerRestartTool({ confirm: true, reason: 'x' }, { listCycles: () => ({ unknown: true, cycles: [] }), requestRestart: () => ({ ok: true }) }),
    /Could not read the Watcher cycles/,
  );
});

test('server_restart defaults to drain mode, rejects invalid mode, ignores force, and surfaces active delegations', async () => {
  /** @type {any[]} */
  const requests = [];
  await assert.rejects(
    runServerRestartTool({ confirm: true, reason: 'x', mode: 'bogus' }, { listCycles: idle, requestRestart: () => ({ ok: true }) }),
    /mode must be drain or fast/,
  );
  await assert.rejects(
    runServerRestartTool({ confirm: true, reason: 'x', force: true }, {
      listCycles: idle,
      requestRestart: (input) => { requests.push(input); return { ok: false, status: 409, error: 'busy', activeDelegations: 2 }; },
    }),
    (error) => error.code === 'CONFLICT' && /2 delegation\(s\) are running/.test(error.message),
  );
  assert.deepEqual(requests.map((input) => input.mode), ['drain'], 'default mode is drain and force from the caller is ignored');
  assert.equal('force' in requests[0], false);
  assert.equal(requests[0].source.via, 'mcp:server_restart', 'the request names its source for the restart log');
  const ok = await runServerRestartTool({ confirm: true, reason: 'x' }, {
    listCycles: idle,
    requestRestart: () => ({ ok: true, restartRequestId: 'r1', previousServerInstanceToken: 't0' }),
  });
  const parsed = ok.structuredContent ?? JSON.parse(ok.content[0].text);
  assert.equal(parsed.restart_request_id, 'r1');
  assert.equal(parsed.mode, 'drain');
});

test('server_restart mode=fast proceeds despite active Watcher cycles and forwards mode=fast without force', async () => {
  /** @type {any[]} */
  const requests = [];
  const ok = await runServerRestartTool({ confirm: true, reason: 'load change', mode: 'fast', force: true }, {
    listCycles: () => ({ unknown: false, cycles: [{ workspaceFolder: '/w/other', chatId: 'c1' }] }),
    requestRestart: (input) => { requests.push(input); return { ok: true, restartRequestId: 'r-fast', previousServerInstanceToken: 't1' }; },
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].mode, 'fast');
  assert.equal('force' in requests[0], false);
  const parsed = ok.structuredContent ?? JSON.parse(ok.content[0].text);
  assert.equal(parsed.mode, 'fast');
  assert.equal(parsed.restart_request_id, 'r-fast');
  assert.match(parsed.note, /Fast restart scheduled/);
});

test('server_restart refuses while a chat waits for the user\'s answer', async () => {
  await assert.rejects(
    runServerRestartTool({ confirm: true, reason: 'x' }, {
      listCycles: idle,
      requestRestart: () => ({ ok: false, status: 409, error: 'dev.restartAwaitingHuman', activeDelegations: 0, awaitingHumanChats: 1, awaitingChatIds: ['chat-a'] }),
    }, { chatId: 'caller' }),
    (error) => error.code === 'CONFLICT' && /waiting for the user's answer/.test(error.message) && /chat-a/.test(error.message),
  );
});

test('listActiveWatcherCycles counts cycles across workspaces and fails closed', () => {
  const rows = [
    { workspaceFolder: '/a', activeCycles: [{ cycleId: 'x', chatId: 'c1', todoIds: ['t'] }] },
    { workspaceFolder: '/b', activeCycles: [] },
  ];
  const listed = listActiveWatcherCycles(() => rows);
  assert.equal(listed.unknown, false);
  assert.deepEqual(listed.cycles.map((cycle) => cycle.workspaceFolder), ['/a']);
  assert.equal(listActiveWatcherCycles(() => { throw new Error('io'); }).unknown, true);
});

test('server_restart is registered as a mutating builtin tool', () => {
  // Mutating tools are hidden in plan/ask mode and blocked for Scout scans.
  assert.ok(listBuiltinMcpMutatingToolNames().includes('server_restart'));
});
