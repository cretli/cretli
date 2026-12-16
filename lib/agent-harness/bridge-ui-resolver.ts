/**
 * Resolver of MCP Apps Views for bridge harnesses (Claude, Codex, Cursor SDK).
 *
 * These harnesses call external MCP tools through `POST /api/mcp/bridge/call`, which records the
 * View resolved by `callTool` in the execution registry (`recordMcpUiCapture`). When the harness
 * reports the call as completed, its normalizer asks a resolver from here to claim that View: the
 * resolver creates the server-only `mcp-app` widget instance (the same bridge the managed loop
 * uses, so consent, allowlist, size caps and the sandbox apply at render time exactly as there)
 * and returns the public `tool_call.ui` descriptor. Nothing is read from the harness result, so a
 * tool result that forges `_meta.ui` cannot make Cretli render anything.
 */

import { claimMcpUiCapture, bridgeUiToolKey } from '../mcp/mcp-execution-registry.js';
import { getMcpAppWidgetBridge } from '../chat-widgets/types/mcp-app.js';
import { buildToolCallUi } from './event-normalizer.ts';
import type { BridgeUiResolver } from './bridge-ui-attach.ts';

export interface BridgeUiResolverOptions {
  /** Creates the widget instance; defaults to the process-wide `mcp-app` bridge (tests inject one). */
  widgets?: {
    createForToolCall: (input: { chatId: unknown; callId: unknown; ui: Record<string, unknown> | null | undefined }) => { id?: unknown } | null;
  };
}

/** Repeat events of one call (Codex emits `item.updated` and `item.completed`) must agree. */
const MEMO_LIMIT = 256;

/**
 * @param getChatId chat of the harness room; read per call because rooms can be rebound
 */
export function createBridgeUiResolver(getChatId: () => unknown, options: BridgeUiResolverOptions = {}): BridgeUiResolver {
  const memo = new Map<string, Record<string, unknown> | null>();
  return ({ callId, name, args }) => {
    const chatId = String(getChatId() || '').trim();
    if (!chatId || !callId || !bridgeUiToolKey(name)) return null;
    const memoKey = `${chatId}\u0000${callId}`;
    if (memo.has(memoKey)) return memo.get(memoKey) ?? null;
    const captured = claimMcpUiCapture({ chatId, name, args });
    if (!captured) return null;
    let created: { id?: unknown } | null = null;
    try {
      created = (options.widgets || getMcpAppWidgetBridge()).createForToolCall({ chatId, callId, ui: captured });
    } catch {
      created = null;
    }
    const ui = buildToolCallUi(typeof created?.id === 'string' ? { ...captured, widgetId: created.id } : captured);
    memo.set(memoKey, ui);
    if (memo.size > MEMO_LIMIT) memo.delete(memo.keys().next().value as string);
    return ui;
  };
}

/** Per-room resolver (rooms keep it on a private field so every normalizer call shares one memo). */
export function getRoomBridgeUiResolver(room: { chatId?: unknown; _bridgeUiResolver?: BridgeUiResolver }): BridgeUiResolver {
  if (typeof room._bridgeUiResolver !== 'function') room._bridgeUiResolver = createBridgeUiResolver(() => room.chatId);
  return room._bridgeUiResolver;
}
