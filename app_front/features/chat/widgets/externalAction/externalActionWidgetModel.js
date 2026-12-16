/**
 * Pure view model for the server-only `external_action` chat widget (DOM-free for node unit tests).
 * Defense-in-depth: re-verifies the action URL scheme and exact origin before exposing it to the UI.
 */

/**
 * @param {unknown} rawUrl
 * @param {unknown} expectedOrigin
 * @returns {{ url: string, origin: string, host: string } | null}
 */
export function parseExternalActionSafeUrl(rawUrl, expectedOrigin) {
  if (typeof rawUrl !== 'string' || typeof expectedOrigin !== 'string') return null;
  const trimmedUrl = rawUrl.trim();
  const trimmedOrigin = expectedOrigin.trim();
  if (!trimmedUrl || !trimmedOrigin) return null;
  let parsed;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.origin || parsed.origin === 'null' || parsed.origin !== trimmedOrigin) return null;
  return { url: parsed.href, origin: parsed.origin, host: parsed.host };
}

/**
 * @param {{ props?: Record<string, any> } | null | undefined} item
 */
export function externalActionWidgetView(item) {
  const props = item?.props && typeof item.props === 'object' ? item.props : {};
  const title = typeof props.title === 'string' ? props.title.trim() : '';
  const summary = typeof props.summary === 'string' ? props.summary.trim() : '';
  const serverName = typeof props.server_name === 'string' ? props.server_name.trim() : '';
  const ctaLabel = typeof props.cta_label === 'string' ? props.cta_label.trim() : '';
  const statusTool = typeof props.status_tool === 'string' ? props.status_tool.trim() : '';
  const safeUrl = parseExternalActionSafeUrl(props.url, props.origin);
  return {
    title,
    summary,
    serverName,
    ctaLabel,
    hasStatusTool: Boolean(statusTool),
    url: safeUrl?.url || '',
    origin: safeUrl?.origin || '',
    host: safeUrl?.host || '',
    valid: Boolean(title && safeUrl),
  };
}

/**
 * @param {string} widgetId
 * @param {string} chatId
 */
export function externalActionCheckRequest(widgetId, chatId) {
  const id = String(widgetId || '').trim();
  const cid = String(chatId || '').trim();
  if (!id || !cid) return null;
  return {
    url: `/api/chat-widgets/${encodeURIComponent(id)}/external-action/check`,
    body: { chatId: cid },
  };
}

/**
 * @param {string} widgetId
 * @param {string} chatId
 */
export function externalActionDismissRequest(widgetId, chatId) {
  const id = String(widgetId || '').trim();
  const cid = String(chatId || '').trim();
  if (!id || !cid) return null;
  return {
    url: `/api/chat-widgets/${encodeURIComponent(id)}/external-action/dismiss`,
    body: { chatId: cid },
  };
}
