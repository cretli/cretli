/**
 * `tools/call` of custom package widgets and app embeds (DOM-free, Node-testable). The server's
 * shared tool gate decides (lib/chat-widgets/custom/tool-gate.js); this only sends the request
 * with the widget session token and maps a refusal to a JSON-RPC error for the frame.
 */

import { MCP_APP_ERRORS, bridgeError } from '../sandbox/mcpAppBridge.js';
import { MCP_APP_SECURITY_ERRORS, WIDGET_TOKEN_HEADER } from '../sandbox/mcpAppSecurity.js';

/** JSON-RPC error code of a tool call that waits for the human's consent (a card in the chat). */
export const WIDGET_TOOL_CONSENT_REQUIRED = -32004;

/**
 * What the frame gets for a refused call, and the host status line (i18n key) if any.
 * @param {number} status HTTP status
 * @param {Record<string, any> | null} body
 * @returns {{ code: number, message: string, notice: { key: string, params?: Record<string, unknown> } | null }}
 */
export function widgetToolRefusal(status, body) {
  const data = body && typeof body === 'object' ? body : {};
  const reason = String(data.code || `http_${status}`);
  if (reason === 'consent_required') {
    return { code: WIDGET_TOOL_CONSENT_REQUIRED, message: 'tools/call needs the human\'s consent: answer the trust card in the chat, then retry', notice: { key: 'chatWidgets.custom.toolConsentRequired' } };
  }
  if (reason === 'tool_call_rate_limited') {
    const seconds = Math.max(1, Math.ceil((Number(data.retryAfterMs) || 1000) / 1000));
    return { code: MCP_APP_SECURITY_ERRORS.RATE_LIMITED, message: `tools/call rate limit reached (${Number(data.limit) || '?'} per minute); retry in ${seconds}s`, notice: { key: 'chatWidgets.mcpApp.rateLimited', params: { seconds } } };
  }
  const notAllowed = status === 403 || status === 404 || reason === 'tool_not_found';
  return { code: notAllowed ? MCP_APP_ERRORS.NOT_ALLOWED : MCP_APP_ERRORS.INTERNAL, message: `tools/call refused: ${reason}`, notice: null };
}

/**
 * Sends one `tools/call` for a widget; resolves to the tool result or throws a bridge error.
 * @param {{
 *   fetchFn: (url: string, init: Record<string, any>) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>,
 *   widgetId: string,
 *   chatId: string,
 *   token: string,
 *   name: string,
 *   args: Record<string, unknown>,
 *   onNotice?: (notice: { key: string, params?: Record<string, unknown> } | null) => void,
 * }} input
 */
export async function callWidgetTool({ fetchFn, widgetId, chatId, token, name, args, onNotice }) {
  const response = await fetchFn(`/api/chat-widgets/${encodeURIComponent(widgetId)}/tools-call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [WIDGET_TOKEN_HEADER]: token },
    body: JSON.stringify({ chatId, name, arguments: args }),
  });
  const body = await response.json().catch(() => ({}));
  if (response.ok && body?.ok && body.result) {
    onNotice?.(null);
    return body.result;
  }
  const refusal = widgetToolRefusal(response.status, body);
  if (refusal.notice) onNotice?.(refusal.notice);
  throw bridgeError(refusal.code, refusal.message);
}
