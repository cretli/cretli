/**
 * MCP Apps View of a Cursor SDK tool call that went through the Cretli MCP bridge.
 * The SDK stream is forwarded as-is (no normalizer), so a completed `tool_call` event gets the
 * `ui` descriptor attached here (the pure core of the broadcast in `cursor-agent-sdk-ws.ts`); see
 * `lib/agent-harness/bridge-ui-resolver.ts`.
 *
 * Two event shapes name an MCP call, both handled strictly:
 * - namespaced: `name` = `mcp__cretli_bridge__mcp__<runtime>__<tool>` with the tool input in `args`;
 * - Cursor `McpToolCall` (`@cursor/sdk` tool-call-types): `name` = `mcp` and
 *   `args = { providerIdentifier, toolName, args }`. Only `providerIdentifier === 'cretli_bridge'`
 *   (the bridge server key, `MCP_CRETILI_BRIDGE_RUNTIME`) is accepted; any other provider, even one
 *   that reuses a Cretli tool name, never gets a View.
 */

import { MCP_CRETILI_BRIDGE_PREFIX, MCP_CRETILI_BRIDGE_RUNTIME } from '../mcp/mcp-tool-names.js';
import { attachBridgeUi } from '../agent-harness/bridge-ui-attach.ts';
import { getRoomBridgeUiResolver } from '../agent-harness/bridge-ui-resolver.ts';
import { readSdkToolCallId } from './sdk-thinking-state.ts';

const COMPLETED = new Set(['completed', 'success', 'ok', 'done', 'finished']);

/** Tool name and input of a bridge call, in the form the registry matches; null for anything else. */
export function readSdkBridgeCall(row: Record<string, unknown>): { name: string; args: unknown } | null {
  const name = typeof row.name === 'string' ? row.name.trim() : '';
  // A namespaced name must carry the bridge server key; a bare `mcp__<runtime>__<tool>` could come from
  // a server that is wired directly and not through the bridge.
  if (name.toLowerCase() !== 'mcp') return name.startsWith(MCP_CRETILI_BRIDGE_PREFIX) ? { name, args: row.args } : null;
  const wrapper = row.args && typeof row.args === 'object' && !Array.isArray(row.args) ? row.args as Record<string, unknown> : null;
  if (!wrapper || wrapper.providerIdentifier !== MCP_CRETILI_BRIDGE_RUNTIME) return null;
  if (typeof wrapper.toolName !== 'string' || !wrapper.toolName.trim()) return null;
  return { name: wrapper.toolName.trim(), args: wrapper.args };
}

export function attachSdkBridgeUi(room: { chatId?: unknown }, event: unknown): unknown {
  if (!event || typeof event !== 'object' || Array.isArray(event)) return event;
  const row = event as Record<string, unknown>;
  if (row.type !== 'tool_call' || typeof row.name !== 'string') return event;
  const status = typeof row.status === 'string' ? row.status.trim().toLowerCase() : '';
  if (!COMPLETED.has(status) || row.ui !== undefined) return event;
  const callId = readSdkToolCallId(row);
  const call = callId ? readSdkBridgeCall(row) : null;
  if (!call) return event;
  const attached = attachBridgeUi(
    { type: 'tool_call', status: 'completed', call_id: callId, name: call.name, args: call.args },
    getRoomBridgeUiResolver(room),
  );
  return attached.ui ? { ...row, ui: attached.ui } : event;
}
