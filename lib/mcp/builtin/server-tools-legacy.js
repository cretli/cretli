/**
 * Builtin Cretli MCP server restart tool for agents.
 *
 * The server is shared by every workspace. A raw `systemctl restart` (or any
 * kill of the server process) also kills the running implement/review children
 * and Watcher cycles of other workspaces. This tool is the agent path to a
 * restart: it goes through the same gate as the in-app restart (`drain` by
 * default, or `fast` to pause Watchers, steer running agents to wrap up and
 * wait the grace window) and never passes `force`.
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
 *   requestRestart?: (input: { mode: string, source?: Record<string, unknown> }) => Record<string, any>,
 * }} [deps]
 * @param {{ chatId?: string, harness?: string }} [caller] the calling chat, logged with the request
 */
export async function runServerRestartTool(args, deps = {}, caller = {}) {
  if (args?.confirm !== true) {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR,
      'confirm must be true: a restart disconnects every chat and stops running agent turns');
  }
  const reason = String(args?.reason ?? '').trim();
  if (!reason) throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'reason is required');
  const mode = args?.mode === undefined ? 'drain' : args.mode;
  if (mode !== 'drain' && mode !== 'fast') {
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.VALIDATION_ERROR, 'mode must be drain or fast');
  }
  if (mode === 'drain') {
    const active = (deps.listCycles || listActiveWatcherCycles)();
    if (active.unknown) {
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
        'Could not read the Watcher cycles; not restarting. Try again later or ask the user to restart from Settings.');
    }
    if (active.cycles.length) {
      const where = [...new Set(active.cycles.map((cycle) => cycle.workspaceFolder))].join(', ');
      throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
        `Watcher cycles are running (${active.cycles.length} in ${where}); a drain restart would interrupt them. `
        + 'Wait for them to finish, pass mode="fast" to pause Watchers and steer agents to wrap up, or ask the user to restart from Settings. Do not use systemctl or kill the server.',
        { activeCycles: active.cycles.length });
    }
  }
  let requestRestart = deps.requestRestart;
  if (!requestRestart) {
    // Lazy import: the routes module pulls in the server context.
    ({ requestOperatorServerRestart: requestRestart } = await import('../../routes/dev-actions-routes.js'));
  }
  const outcome = requestRestart({ mode, source: {
    via: 'mcp:server_restart', chat: caller.chatId || '', harness: caller.harness || '', reason,
  } });
  if (!outcome?.ok) {
    const delegations = Number(outcome?.activeDelegations) || 0;
    const awaiting = Number(outcome?.awaitingHumanChats) || 0;
    const waitingIds = Array.isArray(outcome?.awaitingChatIds) ? outcome.awaitingChatIds.join(', ') : '';
    throw new CretliMcpToolError(MCP_BUILTIN_ERROR_CODES.CONFLICT,
      delegations > 0
        ? `${delegations} delegation(s) are running; a drain restart would interrupt them. Wait for them to finish, pass mode="fast", or ask the user. Do not use systemctl or kill the server.`
        : awaiting > 0
          ? `${awaiting} chat(s) are waiting for the user's answer to a question${waitingIds ? ` (${waitingIds})` : ''}; a restart would end them and lose the answer. Ask the user to answer first or to restart from Settings. Do not use systemctl or kill the server.`
          : `Restart refused: ${outcome?.error || 'restart_refused'}`,
      { status: outcome?.status, activeDelegations: delegations, awaitingHumanChats: awaiting });
  }
  console.log(`[server_restart] agent requested a ${mode} restart: ${reason}`);
  const result = {
    mode,
    restart_request_id: outcome.restartRequestId,
    previous_server_instance_token: outcome.previousServerInstanceToken,
    note: mode === 'fast'
      ? 'Fast restart scheduled: Claude and Codex chats are given a grace window, then interruption is attempted through their harness. Eligible interrupted chats are checked for a single continuation after boot; an unconfirmed interrupt may need a force-stop. Other harnesses have no automatic continuation. After boot, compare serverInstanceToken from GET /api/health.'
      : 'Drain restart scheduled: after the delegation gate, Claude and Codex chats are given a grace window, then interruption is attempted through their harness. Eligible interrupted chats are checked for a single continuation after boot; an unconfirmed interrupt may need a force-stop. Other harnesses have no automatic continuation. After boot, compare serverInstanceToken from GET /api/health.',
  };
  return mcpToolResult(JSON.stringify(result, null, 2), result);
}

export const SERVER_RESTART_MCP_TOOLS = Object.freeze([
  {
    name: 'server_restart',
    readOnly: false,
    description: 'Restart the Cretli server safely. The server is shared by every workspace: never restart it with systemctl, kill or npm start. mode "drain" (default) refuses while any delegation or Watcher cycle is running in any workspace, or while a chat waits for the user to answer a question. mode "fast" pauses every Watcher, steers running agents to finish the current step and leave a note, waits the grace window (default 75 s), then restarts so unfinished agents resume after boot. Needs confirm=true and a reason.',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: { type: 'boolean', description: 'Must be true.' },
        reason: { type: 'string', description: 'Why the restart is needed, e.g. "load backend change in lib/foo.js".' },
        mode: { type: 'string', enum: ['drain', 'fast'], description: 'drain (default) or fast.' },
      },
      required: ['confirm', 'reason'],
    },
    handler: async (args, { session } = /** @type {any} */ ({})) => {
      let caller = {};
      try {
        const { resolveCretliToolContext } = await import('./tool-context.js');
        const ctx = resolveCretliToolContext(session);
        caller = { chatId: ctx.chatId, harness: ctx.harness };
      } catch { /* The caller is only logged; a missing session never blocks the tool. */ }
      return runServerRestartTool(args, {}, caller);
    },
  },
]);
