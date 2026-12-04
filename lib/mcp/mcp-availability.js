/**
 * Effective availability of one MCP server: where it applies (workspace x
 * harness) and why not where it does not.
 *
 * The verdict always comes from `resolveMcpServersForContext`, the same
 * resolver used for listing and dispatch, so this view cannot drift from what a
 * chat actually gets. The reason is only an explanation of a negative verdict,
 * checked in a fixed order: disabled, scope, harness, automatic-agent
 * allowlist, operator isolation.
 */

import { normalizeAgentTransport } from '../agent-transport.js';
import { loadSettings } from '../persist/settings.js';
import { sanitizeWorkspaces } from '../persist/workspace-registry.js';
import { isOperatorIsolatedChatId } from '../operator/operator-run-chat-registry.js';
import {
  MCP_HARNESS_IDS,
  normalizeMcpServer,
  resolveExternalMcpPolicy,
  resolveMcpServersForContext,
  toMcpRuntimeName,
} from './mcp-config.js';
import { collectWorkspaceIdentityKeys, mcpScopeMatchesWorkspace } from './mcp-workspace.js';

export const MCP_AVAILABILITY_REASONS = Object.freeze([
  'available',
  'disabled',
  'scope_excluded',
  'harness_excluded',
  'automatic_allowlist',
  'operator_isolated',
  'unknown',
]);

/** @typedef {'available' | 'disabled' | 'scope_excluded' | 'harness_excluded' | 'automatic_allowlist' | 'operator_isolated' | 'unknown'} McpAvailabilityReason */

/**
 * @param {Record<string, any>} rawServer stored server definition
 * @param {Record<string, any>} context workspace / harness / chat context, as for dispatch
 * @returns {{ available: boolean, reason: McpAvailabilityReason }}
 */
export function explainMcpServerAvailability(rawServer, context) {
  const server = normalizeMcpServer(rawServer);
  if (!server) return { available: false, reason: 'unknown' };
  const available = resolveMcpServersForContext(context, [server]).some((row) => row.id === server.id);
  if (available) return { available: true, reason: 'available' };
  if (!server.enabled) return { available: false, reason: 'disabled' };
  if (!mcpScopeMatchesWorkspace(server.scope, collectWorkspaceIdentityKeys(context))) {
    return { available: false, reason: 'scope_excluded' };
  }
  const external = server.kind !== 'builtin-cretli';
  if (external && !server.harnesses.includes(normalizeAgentTransport(context?.harness))) {
    return { available: false, reason: 'harness_excluded' };
  }
  const policy = context?.automaticMcpPolicy === 'allowlist' ? 'allowlist' : resolveExternalMcpPolicy(context);
  if (external && policy === 'allowlist' && server.availableToAutomaticAgents !== true) {
    return { available: false, reason: 'automatic_allowlist' };
  }
  if (external && context?.chatId && isOperatorIsolatedChatId(context.chatId)) {
    return { available: false, reason: 'operator_isolated' };
  }
  return { available: false, reason: 'unknown' };
}

/**
 * Registered workspaces as `{ id, label, context }`, keyed like the UI picker
 * (`row.id`, which for file workspaces is the `.code-workspace` path).
 *
 * @returns {{ id: string, label: string, context: Record<string, any> }[]}
 */
export function listMcpAvailabilityWorkspaces() {
  const settings = loadSettings();
  return sanitizeWorkspaces(settings.workspaces).map((entry) => ({
    id: entry.id,
    label: entry.label || String(entry.workspaceFile || entry.id).split('/').pop() || entry.id,
    context: {
      workspaceId: entry.id,
      workspaceFile: entry.workspaceFile || '',
    },
  }));
}

/**
 * Workspace x harness matrix for one server. Harness columns default to every
 * known harness; the UI decides which ones to show.
 *
 * @param {Record<string, any>} rawServer
 * @param {{ workspaces?: { id: string, label: string, context: Record<string, any> }[], harnesses?: string[], workspace?: string }} [options]
 */
export function buildMcpAvailabilityMatrix(rawServer, options = {}) {
  const server = normalizeMcpServer(rawServer);
  const harnesses = Array.isArray(options.harnesses) && options.harnesses.length
    ? options.harnesses.map((id) => normalizeAgentTransport(id))
    : [...MCP_HARNESS_IDS];
  let workspaces = options.workspaces || listMcpAvailabilityWorkspaces();
  const wanted = String(options.workspace || '').trim();
  if (wanted) {
    const known = workspaces.filter((row) => row.id === wanted);
    // An unregistered folder/file can still be checked: it is matched by identity like a chat.
    workspaces = known.length
      ? known
      : [{ id: wanted, label: wanted.split('/').pop() || wanted, context: { workspaceId: wanted, workspaceFolder: wanted, workspaceFile: wanted } }];
  }
  const rows = workspaces.map((workspace) => {
    const cells = harnesses.map((harness) => ({
      harness,
      ...explainMcpServerAvailability(rawServer, { ...workspace.context, harness }),
    }));
    return {
      workspaceId: workspace.id,
      label: workspace.label,
      available: cells.some((cell) => cell.available),
      harnesses: cells,
    };
  });
  return {
    serverId: server?.id || '',
    enabled: server?.enabled === true,
    scope: server?.scope ?? 'all',
    scopeMode: server?.scope === 'all' ? 'all' : 'selected',
    availableWorkspaces: rows.filter((row) => row.available).length,
    workspaceCount: rows.length,
    rows,
  };
}

/**
 * Verdict for one open chat, plus whether its current tool list already holds
 * the server. A bridge harness lists tools once per connection; a server added
 * or changed after that listing is not in the chat until it reconnects or the
 * tool list is refreshed.
 *
 * @param {Record<string, any>} rawServer
 * @param {Record<string, any>} context runtime context of the chat (buildMcpRuntimeContext)
 * @param {{ listing?: { at: number, toolNames: string[] } | null, statuses?: Record<string, any>[] }} [observed]
 */
export function explainMcpChatAvailability(rawServer, context, observed = {}) {
  const server = normalizeMcpServer(rawServer);
  const verdict = explainMcpServerAvailability(rawServer, context);
  const runtimeName = toMcpRuntimeName(server?.id || '');
  /** @type {'listed' | 'not_listed' | 'unknown'} */
  let tools = 'unknown';
  let listedAt = '';
  let stale = false;
  const listing = observed.listing;
  if (listing && Array.isArray(listing.toolNames)) {
    tools = listing.toolNames.some((name) => String(name).includes(`mcp__${runtimeName}__`)) ? 'listed' : 'not_listed';
    listedAt = new Date(listing.at).toISOString();
    const updatedAt = Date.parse(String(server?.updatedAt || ''));
    stale = Number.isFinite(updatedAt) && updatedAt > listing.at;
  } else if (Array.isArray(observed.statuses) && observed.statuses.length) {
    // Native (non-bridge) harnesses report through the status store instead.
    const row = observed.statuses.find((entry) => entry.source !== 'diagnostic') || null;
    if (row) {
      tools = row.configState === 'applied' ? 'listed' : 'not_listed';
      stale = row.configState === 'stale';
      listedAt = String(row.toolsFetchedAt || row.checkedAt || '');
    }
  }
  // A server that applies now but is missing from the chat's list (or the reverse) needs a reconnect.
  if (tools !== 'unknown' && (tools === 'listed') !== verdict.available) stale = true;
  return {
    chatId: String(context?.chatId || ''),
    harness: String(context?.harness || ''),
    workspace: String(context?.workspaceId || context?.workspaceFolder || context?.workspaceFile || ''),
    ...verdict,
    tools,
    listedAt,
    stale,
  };
}

/**
 * One "why doesn't it work" verdict from config, live status, the server log
 * and (optionally) the availability in the workspace the user is looking at.
 * Codes are stable; the UI translates them. The first matching rule wins.
 *
 * @param {Record<string, any>} rawServer
 * @param {{
 *   statuses?: Record<string, any>[],
 *   runtime?: import('./mcp-server-log.js').McpServerRuntimeState,
 *   workspaceRow?: { available: boolean, harnesses: { reason: string }[] } | null,
 * }} input
 * @returns {{ code: string, detail: string, at: string }}
 */
export function diagnoseMcpServer(rawServer, input = {}) {
  const server = normalizeMcpServer(rawServer);
  if (!server) return { code: 'unknown', detail: '', at: '' };
  if (!server.enabled) return { code: 'disabled', detail: '', at: '' };
  if (Array.isArray(server.scope) && server.scope.length === 0) return { code: 'scope_none', detail: '', at: '' };
  if (server.kind !== 'builtin-cretli' && server.harnesses.length === 0) return { code: 'no_harness', detail: '', at: '' };
  if (input.workspaceRow && !input.workspaceRow.available) {
    const reasons = input.workspaceRow.harnesses.map((cell) => cell.reason);
    if (reasons.includes('scope_excluded')) return { code: 'scope_excluded', detail: '', at: '' };
  }
  const runtime = input.runtime;
  const lastConnect = Date.parse(runtime?.lastConnectAt || '') || 0;
  // Only connect failures (connect_failed, auth_failed, a failing exit) drive the
  // diagnosis; stderr lines and failed catalog refreshes do not, and a later
  // successful connect supersedes an older failure. The runtime clears
  // lastConnectError on `connected` (event order), so a failure and a success in
  // the same millisecond resolve correctly; the time check guards hand-built states.
  const failure = runtime?.lastConnectError;
  const failureAt = Date.parse(failure?.at || '') || 0;
  if (failure && failureAt >= lastConnect) {
    if (failure.event === 'auth_failed') return { code: 'auth_failed', detail: failure.message, at: failure.at };
    if (failure.event === 'exit') return { code: 'process_exited', detail: failure.message, at: failure.at };
    return { code: 'connect_failed', detail: failure.message, at: failure.at };
  }
  // A failing exit is recorded as a connect failure (event `exit`) above; the
  // runtime clears it on the next successful connect, by order rather than time.
  const statuses = Array.isArray(input.statuses) ? input.statuses : [];
  const failing = statuses.find((row) => row.connectionState === 'error' && row.error
    // Strictly newer: a status stamped in the same millisecond as a successful connect is not a failure.
    && (Date.parse(String(row.checkedAt || '')) || 0) > lastConnect);
  if (failing) return { code: 'connect_failed', detail: String(failing.error), at: String(failing.checkedAt || '') };
  if (statuses.some((row) => row.connectionState === 'connected') || runtime?.lastConnectAt) {
    return { code: 'ok', detail: '', at: runtime?.lastConnectAt || '' };
  }
  return { code: 'idle', detail: '', at: '' };
}
