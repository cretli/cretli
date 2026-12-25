/**
 * Runs one builtin Cretli tool for a widget after the tool gate allowed it (tool-gate.js).
 *
 * The context is built from the chat record on the server, never from the request: the widget's
 * chat id names the chat, whose workspace folder scopes the tool (and must be a registered
 * workspace). Before the handler runs, in this order:
 * 1. the tool must be on the widget allowlist (tool-scope.js; deny by default);
 * 2. the arguments are validated strictly against the tool's `inputSchema` (schema-validate.js);
 * 3. the workspace scope policy pins or refuses every scope-widening argument (tool-scope.js);
 * 4. a mutating tool needs the chat's REAL current mode (`sdkMode` of the chat record) to be
 *    `agent`: consent to a tool and the chat mode are independent conditions, so Plan and Ask
 *    refuse a consented mutating tool.
 * 5. the result is sanitized (result-sanitize.js): host paths are dropped or replaced.
 * The catalog's own guard applies on top: only a consented call in an Agent chat runs with mode
 * `agent`, everything else runs `plan`.
 */

import { isDesktopLocked, desktopLockError } from '../../desktop/agent-lock.js';
import path from 'node:path';
import { BUILTIN_TOOLS, createCretliMcpToolHandlers } from '../../mcp/builtin/catalog.js';
import { createInProcessMcpClient } from '../../mcp/mcp-inprocess-client.js';
import { isOperatorOnlyTool } from '../../operator/operator-tool-policy.js';
import { normalizeSdkMode } from '../../sdk/sdk-mode.ts';
import { sanitizeWidgetToolResult } from './result-sanitize.js';
import { validateToolArguments } from './schema-validate.js';
import { isWidgetToolAllowed, scopeWidgetToolArguments } from './tool-scope.js';

/**
 * @param {string} code
 * @param {string} message
 */
const refusal = (code, message) => Object.assign(new Error(message), { code });

/**
 * Builtin tool definition by exact canonical name. Operator-only tools and every tool outside the
 * widget allowlist (tool-scope.js) are never returned.
 * @param {string} name
 * @returns {{ name: string, readOnly: boolean, inputSchema?: Record<string, any> } | null}
 */
export function lookupBuiltinWidgetTool(name) {
  if (typeof name !== 'string' || !name || isOperatorOnlyTool(name) || !isWidgetToolAllowed(name)) return null;
  const tool = BUILTIN_TOOLS.find((row) => row?.name === name);
  return tool ? { name: tool.name, readOnly: tool.readOnly === true, inputSchema: tool.inputSchema } : null;
}

/**
 * @param {{
 *   getChat: (chatId: string) => Promise<Record<string, any> | null>,
 *   isRegisteredFolder: (folder: string) => boolean,
 * }} deps
 */
export function createBuiltinWidgetToolRunner(deps) {
  return Object.freeze({
    /**
     * @param {{ chatId: string, name: string, args: Record<string, unknown>, mode: 'plan' | 'agent', signal?: AbortSignal }} input
     * @returns {Promise<{ content: unknown[], structuredContent?: unknown, isError?: boolean }>}
     */
    async run({ chatId, name, args, mode, signal }) {
      // In-process widget tools skip callContextTool: apply the desktop self-approval lock here (no widget tool is a desktop_* tool).
      if (isDesktopLocked()) throw desktopLockError();
      const chat = await deps.getChat(chatId);
      const folder = typeof chat?.workspaceFolder === 'string' ? chat.workspaceFolder.trim() : '';
      if (!chat || !folder || !deps.isRegisteredFolder(folder)) {
        throw refusal('workspace_unavailable', 'The widget chat has no registered workspace');
      }
      const tool = lookupBuiltinWidgetTool(name);
      if (!tool) throw refusal('tool_not_found', 'Unknown tool');
      const validation = validateToolArguments(tool.inputSchema, args);
      if (validation.ok === false) throw refusal('tool_arguments_invalid', validation.message);
      const scoped = scopeWidgetToolArguments({ name, args, context: { workspaceFolder: path.resolve(folder) } });
      if (scoped.ok === false) throw refusal(scoped.code, `Argument "${scoped.param || ''}" would leave the widget's workspace`);
      // The chat's current mode, read now from its record: consent never lifts Plan or Ask.
      const chatMode = normalizeSdkMode(chat.sdkMode);
      if (!tool.readOnly && chatMode !== 'agent') throw refusal('plan_mode_denied', 'The chat is not in Agent mode');
      const effectiveMode = tool.readOnly || mode !== 'agent' ? 'plan' : 'agent';
      const context = {
        chatId,
        sessionId: '',
        workspaceId: String(chat.workspaceId || ''),
        workspaceFolder: folder,
        workspaceFile: String(chat.workspaceFile || ''),
        harness: 'chat-widget',
        mode: effectiveMode,
      };
      const handlers = createCretliMcpToolHandlers(createInProcessMcpClient(context), context);
      const handler = handlers[name];
      if (typeof handler !== 'function') throw refusal('tool_not_found', 'Unknown tool');
      const result = await handler(scoped.args, { signal });
      // Host paths (install, data dir, home, workspace) never reach the widget: see result-sanitize.js.
      const sanitized = sanitizeWidgetToolResult({
        content: Array.isArray(result?.content) ? result.content : [],
        ...(result?.structuredContent !== undefined ? { structuredContent: result.structuredContent } : {}),
      }, { workspaceFolder: path.resolve(folder) });
      return { ...sanitized, ...(result?.isError === true ? { isError: true } : {}) };
    },
  });
}
