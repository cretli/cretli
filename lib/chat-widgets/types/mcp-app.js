/**
 * `mcp-app` chat widget: the in-chat instance of an MCP Apps View (`ui://` resource) that one
 * MCP tool call yielded. Server-only (`createdBy: 'server'`): a model can never make Cretli
 * render arbitrary server HTML through `widget_show`.
 *
 * Props are references only: `{ server_id, resource_uri, call_id }`. The HTML lives in the chat
 * sidecar (`lib/mcp/mcp-app-resources.js`); the `tool_call` event carries the `ui` descriptor
 * with the sidecar `mediaUrl` and this instance's id (`ui.widgetId`). Rendering and the View
 * bridge belong to the sandbox host (docs/mcp-apps.md).
 */

import { getBuiltinMcpRuntimeDeps } from '../../mcp/builtin/runtime-deps.js';

const CHAT_ID = /^[A-Za-z0-9-]{1,128}$/;

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * Widget props of a `ui` descriptor, or null when the call cannot be referenced.
 *
 * @param {{ serverId?: unknown, uri?: unknown } | null | undefined} ui
 * @param {unknown} callId
 */
export function mcpAppWidgetProps(ui, callId) {
  const serverId = text(ui?.serverId);
  const resourceUri = text(ui?.uri);
  const call = text(callId);
  if (!serverId || !resourceUri.startsWith('ui://') || !call) return null;
  return { server_id: serverId, resource_uri: resourceUri, call_id: call };
}

/**
 * @param {{
 *   getStore?: () => any,
 *   warn?: (message: string, details?: Record<string, unknown>) => void,
 * }} [options]
 */
export function createMcpAppWidgetBridge(options = {}) {
  const getStore = options.getStore || (() => getBuiltinMcpRuntimeDeps().chatWidgetStore || null);
  const warn = options.warn || ((message, details) => console.warn(`[cretli] ${message}`, details || ''));

  /**
   * Creates the instance for one tool call with a View. Returns null (and logs) when the chat
   * has no widget store or the props do not validate; the tool call itself is never affected.
   *
   * @param {{ chatId: unknown, callId: unknown, ui: Record<string, any> | null | undefined }} input
   * @returns {Record<string, any> | null}
   */
  function createForToolCall({ chatId, callId, ui }) {
    const chat = text(chatId);
    if (!CHAT_ID.test(chat)) return null;
    const props = mcpAppWidgetProps(ui, callId);
    if (!props) return null;
    const store = getStore();
    if (!store) {
      warn('mcp-app widget skipped: no chat widget store', { chatId: chat });
      return null;
    }
    try {
      return store.create({ chatId: chat, type: 'mcp-app', props, createdBy: 'server' });
    } catch (error) {
      warn('mcp-app widget not created', { chatId: chat, code: /** @type {any} */ (error)?.code || String(error) });
      return null;
    }
  }

  return Object.freeze({ createForToolCall });
}

/** @type {ReturnType<typeof createMcpAppWidgetBridge> | null} */
let shared = null;

/** Process-wide bridge used by the managed tool loop. */
export function getMcpAppWidgetBridge() {
  if (!shared) shared = createMcpAppWidgetBridge();
  return shared;
}

/**
 * Replaces the process-wide bridge (tests).
 * @param {ReturnType<typeof createMcpAppWidgetBridge> | null} bridge
 */
export function setMcpAppWidgetBridge(bridge) {
  shared = bridge || null;
}
