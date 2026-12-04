/**
 * Builtin Cretli MCP server restart tool for agents.
 *
 * The server is shared by every workspace. A raw `systemctl restart` (or any
 * kill of the server process) also kills the running implement/review children
 * and Watcher cycles of other workspaces. This tool is the agent path to a
 * restart: it goes through the same gate as the in-app restart, in drain mode
 * only and never with `force`, and it additionally refuses while any Watcher
 * cycle is active in any workspace.
 */

import { getWorkspaceWatcherActiveCycles, loadWorkspaceWatchers } from '../../persist/workspace-watchers-persist.js';
import { resolveDataPath } from '../../runtime-paths.js';
import { getBuiltinMcpRuntimeDeps } from './runtime-deps.js';
import { mcpToolResult } from './result.js';
import { CretliMcpToolError, MCP_BUILTIN_ERROR_CODES } from './errors.js';

function dataDir() {
  return String(getBuiltinMcpRuntimeDeps().dataDir || '').trim() || resolveDataPath();
}

/**
 * Active Watcher cycles across every workspace. A read failure is reported as
 * `unknown` so the caller fails closed.
 *
 * @param {() => Record<string, any>[]} [load]
 * @returns {{ unknown: boolean, cycles: Array<{ workspaceFolder: string, chatId: string }> }}
 */
export function listActiveWatcherCycles(load) {
  try {
    const rows = (load ? load() : loadWorkspaceWatchers({ dataDir: dataDir() })) || [];
    /** @type {Array<{ workspaceFolder: string, chatId: string }>} */
    const cycles = [];
    for (const row of rows) {
      for (const cycle of getWorkspaceWatcherActiveCycles(row)) {
        cycles.push({ workspaceFolder: String(row?.workspaceFolder || ''), chatId: String(cycle?.chatId || '') });
      }
    }
    return { unknown: false, cycles };
  } catch {
    return { unknown: true, cycles: [] };
  }
}

/**
 * @param {Record<string, any>} args
 * @param {{
 *   listCycles?: () => ReturnType<typeof listActiveWatcherCycles>,
 *   requestRestart?: (input: { mode: string }) => Record<string, any>,
 * }} [deps]
 */
export async function runServerRestartTool(args, deps = {}) {
  if (args?.confirm !== true) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      'confirm must be true: a restart disconnects every chat and stops running agent turns');
  }
  const reason = String(args?.reason ?? '').trim();
  if (!reason) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'reason is required');
  const active = (deps.listCycles || listActiveWatcherCycles)();
  if (active.unknown) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
      'Could not read the Watcher cycles; not restarting. Try again later or ask the user to restart from Settings.');
  }
  if (active.cycles.length) {
    const where = [...new Set(active.cycles.map((cycle) => cycle.workspaceFolder))].join(', ');
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
      `Watcher cycles are running (${active.cycles.length} in ${where}); a restart would interrupt them. `
      + 'Wait for them to finish or ask the user to restart from Settings. Do not use systemctl or kill the server.',
      { activeCycles: active.cycles.length });
  }
  let requestRestart = deps.requestRestart;
  if (!requestRestart) {
    // Lazy import: the routes module pulls in the server context.
    ({ requestOperatorServerRestart: requestRestart } = await import('../../routes/dev-actions-routes.js'));
  }
  const outcome = requestRestart({ mode: 'drain' });
  if (!outcome?.ok) {
    const delegations = Number(outcome?.activeDelegations) || 0;
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
      delegations > 0
        ? `${delegations} delegation(s) are running; a restart would interrupt them. Wait for them to finish or ask the user. Do not use systemctl or kill the server.`
        : `Restart refused: ${outcome?.error || 'restart_refused'}`,
      { status: outcome?.status, activeDelegations: delegations });
  }
  console.log(`[server_restart] agent requested a drain restart: ${reason}`);
  const result = {
    restart_request_id: outcome.restartRequestId,
    previous_server_instance_token: outcome.previousServerInstanceToken,
    note: 'The server restarts in a moment and this chat turn stops with it. After it is back, compare serverInstanceToken from GET /api/health.',
  };
  return mcpToolResult(JSON.stringify(result, null, 2), result);
}

export const SERVER_RESTART_MCP_TOOLS = Object.freeze([
  {
    name: 'server_restart',
    readOnly: false,
    description: 'Restart the Cretli server safely (drain mode). The server is shared by every workspace: never restart it with systemctl, kill or npm start. This tool refuses while any delegation or Watcher cycle is running in any workspace, so it cannot interrupt other agents. It disconnects every chat and stops the calling turn. Needs confirm=true and a reason.',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why the restart is needed, e.g. "load backend change in lib/foo.js".' },
      },
      required: ['confirm', 'reason'],
    },
    handler: (args) => runServerRestartTool(args),
  },
]);
