import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadSettings, saveSettings } from '../lib/persist/settings.js';
import {
  buildMcpAvailabilityMatrix,
  diagnoseMcpServer,
  explainMcpChatAvailability,
  explainMcpServerAvailability,
} from '../lib/mcp/mcp-availability.js';
import { resolveMcpServersForContext, toMcpRuntimeName } from '../lib/mcp/mcp-config.js';

const ALPHA = '/projects/alpha.code-workspace';
const BETA = '/projects/beta.code-workspace';

const settings = loadSettings();
settings.workspaces = [
  { id: ALPHA, kind: 'file', workspaceFile: ALPHA, label: 'Alpha' },
  { id: BETA, kind: 'file', workspaceFile: BETA, label: 'Beta' },
];
saveSettings(settings);

/** @param {Record<string, any>} [patch] */
function server(patch = {}) {
  return {
    id: 'srv-1',
    name: 'Docs',
    kind: 'external',
    enabled: true,
    scope: [ALPHA],
    harnesses: ['claude'],
    transport: 'stdio',
    connection: { command: 'node' },
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...patch,
  };
}

test('every negative verdict carries its reason; positive matches the dispatch resolver', () => {
  const ctx = { workspaceId: ALPHA, harness: 'claude' };
  assert.deepEqual(explainMcpServerAvailability(server(), ctx), { available: true, reason: 'available' });
  assert.equal(explainMcpServerAvailability(server({ enabled: false }), ctx).reason, 'disabled');
  assert.equal(explainMcpServerAvailability(server(), { workspaceId: BETA, harness: 'claude' }).reason, 'scope_excluded');
  assert.equal(explainMcpServerAvailability(server({ scope: [] }), ctx).reason, 'scope_excluded');
  assert.equal(explainMcpServerAvailability(server(), { workspaceId: ALPHA, harness: 'codex' }).reason, 'harness_excluded');
  assert.equal(
    explainMcpServerAvailability(server(), { ...ctx, automaticMcpPolicy: 'allowlist' }).reason,
    'automatic_allowlist',
  );
  assert.equal(
    explainMcpServerAvailability(server({ availableToAutomaticAgents: true }), { ...ctx, automaticMcpPolicy: 'allowlist' }).reason,
    'available',
  );
  // An unconfirmed chat id is isolated like an operator run (fail-closed).
  assert.equal(explainMcpServerAvailability(server(), { ...ctx, chatId: 'never-seen-chat' }).reason, 'operator_isolated');

  // No drift: the verdict equals what the dispatch resolver returns.
  for (const context of [ctx, { workspaceId: BETA, harness: 'claude' }, { workspaceId: ALPHA, harness: 'codex' }]) {
    const resolved = resolveMcpServersForContext(context, [server()]).some((row) => row.id === 'srv-1');
    assert.equal(explainMcpServerAvailability(server(), context).available, resolved);
  }
});

test('matrix covers registered workspaces x harnesses and counts available workspaces', () => {
  const matrix = buildMcpAvailabilityMatrix(server({ scope: [ALPHA, BETA], harnesses: ['claude', 'codex'] }), { harnesses: ['claude', 'codex', 'qwen'] });
  assert.equal(matrix.scopeMode, 'selected');
  assert.equal(matrix.workspaceCount, 2);
  assert.equal(matrix.availableWorkspaces, 2);
  const alpha = matrix.rows.find((row) => row.workspaceId === ALPHA);
  assert.equal(alpha?.label, 'Alpha');
  assert.deepEqual(alpha?.harnesses.map((cell) => cell.reason), ['available', 'available', 'harness_excluded']);

  const allScope = buildMcpAvailabilityMatrix(server({ scope: 'all' }), { harnesses: ['claude'] });
  assert.equal(allScope.scopeMode, 'all');
  assert.equal(allScope.availableWorkspaces, 2);

  const single = buildMcpAvailabilityMatrix(server(), { workspace: BETA, harnesses: ['claude'] });
  assert.equal(single.rows.length, 1);
  assert.equal(single.rows[0].harnesses[0].reason, 'scope_excluded');
});

test('open chat: tools listed before a config change are reported stale', () => {
  const runtime = toMcpRuntimeName('srv-1');
  const context = { workspaceId: ALPHA, harness: 'claude', automaticMcpPolicy: 'all' };
  const listedBefore = Date.parse('2026-10-01T00:00:00.000Z');
  const old = explainMcpChatAvailability(server(), context, {
    listing: { at: listedBefore, toolNames: [`mcp__${runtime}__search`] },
  });
  assert.equal(old.tools, 'listed');
  assert.equal(old.stale, true, 'server updated after the listing');

  const fresh = explainMcpChatAvailability(server(), context, {
    listing: { at: Date.parse('2026-11-02T00:00:00.000Z'), toolNames: [`mcp__${runtime}__search`] },
  });
  assert.equal(fresh.stale, false);
  assert.equal(fresh.available, true);

  const missing = explainMcpChatAvailability(server(), context, {
    listing: { at: Date.parse('2026-11-02T00:00:00.000Z'), toolNames: ['mcp__other__x'] },
  });
  assert.equal(missing.tools, 'not_listed');
  assert.equal(missing.stale, true, 'applies now but the chat does not have it: reconnect needed');

  const unknown = explainMcpChatAvailability(server(), context, {});
  assert.equal(unknown.tools, 'unknown');
});

test('diagnosis names the first blocking cause', () => {
  assert.equal(diagnoseMcpServer(server({ enabled: false })).code, 'disabled');
  assert.equal(diagnoseMcpServer(server({ scope: [] })).code, 'scope_none');
  assert.equal(diagnoseMcpServer(server({ harnesses: [] })).code, 'no_harness');
  const excluded = buildMcpAvailabilityMatrix(server(), { workspace: BETA }).rows[0];
  assert.equal(diagnoseMcpServer(server(), { workspaceRow: excluded }).code, 'scope_excluded');
  const base = { pid: 0, lastConnectAt: '2026-11-01T00:00:00.000Z', lastConnectMs: 10, lastError: null, lastConnectError: null, lastExit: null, lastCloseAt: '' };
  const authFail = { at: '2026-11-02T00:00:00.000Z', message: 'Authorization failed: 401', event: 'auth_failed' };
  assert.equal(diagnoseMcpServer(server(), { runtime: { ...base, lastError: authFail, lastConnectError: authFail } }).code, 'auth_failed');
  const connectFail = { at: '2026-11-02T00:00:00.000Z', message: 'Connect failed: ENOENT', event: 'connect_failed' };
  assert.equal(diagnoseMcpServer(server(), { runtime: { ...base, lastConnectError: connectFail } }).code, 'connect_failed');
  assert.equal(diagnoseMcpServer(server(), {
    runtime: { ...base, lastConnectError: { at: '2026-11-02T00:00:00.000Z', message: 'Process 7 exited with status 1', event: 'exit' } },
  }).code, 'process_exited');
  // A failure older than the last successful connect no longer counts.
  assert.equal(diagnoseMcpServer(server(), {
    runtime: { ...base, lastConnectError: { ...authFail, at: '2026-10-01T00:00:00.000Z' } },
  }).code, 'ok');
  // An error-level stderr line or failed catalog refresh after a good connect is not a connect failure.
  assert.equal(diagnoseMcpServer(server(), {
    runtime: { ...base, lastError: { at: '2026-11-02T00:00:00.000Z', message: 'Error: file not found', event: 'stderr' } },
  }).code, 'ok');
  // A session status that failed before the last connect is superseded too.
  assert.equal(diagnoseMcpServer(server(), {
    runtime: base,
    statuses: [{ connectionState: 'error', error: 'old', checkedAt: '2026-10-01T00:00:00.000Z' }],
  }).code, 'ok');
  assert.equal(diagnoseMcpServer(server(), {}).code, 'idle');
});
