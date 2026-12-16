/**
 * Pure helpers of the sandbox host (`cr-mcp-app`): where a widget's View comes from, the proxy
 * URL, the View height and the MCP Apps host context built from Cretli's `--cr-*` tokens.
 * No DOM access here except through injected readers, so Node tests can use it.
 */

/** View height bounds (px) applied to `ui/notifications/size-changed`. */
export const MCP_APP_MIN_HEIGHT = 48;
export const MCP_APP_MAX_HEIGHT = 2400;
export const MCP_APP_DEFAULT_HEIGHT = 240;

/**
 * MCP Apps standard style variables and the Cretli tokens they are read from.
 * @type {ReadonlyArray<readonly [string, string]>}
 */
export const MCP_APP_STYLE_TOKENS = Object.freeze([
  ['--color-background-primary', '--cr-bg'],
  ['--color-background-secondary', '--cr-surface'],
  ['--color-text-primary', '--cr-text'],
  ['--color-text-secondary', '--cr-text-muted'],
  ['--color-border-primary', '--cr-border-strong'],
  ['--color-ring-primary', '--cr-accent'],
  ['--color-text-danger', '--cr-error'],
  ['--color-text-success', '--cr-success'],
  ['--font-sans', '--cr-font-ui'],
  ['--font-mono', '--cr-font-mono'],
  ['--border-radius-sm', '--cr-radius-sm'],
  ['--border-radius-md', '--cr-radius-md'],
  ['--border-radius-lg', '--cr-radius-lg'],
]);

/** Front-side call data by widget id, filled when a `tool_call` event with `ui` is rendered. */
const calls = new Map();
const MAX_REMEMBERED_CALLS = 200;

/**
 * @param {string} widgetId
 * @param {{ ui?: Record<string, any>, toolName?: string, toolInput?: unknown, toolResult?: unknown }} data
 */
export function rememberMcpAppCall(widgetId, data) {
  const id = String(widgetId || '');
  if (!id) return;
  calls.delete(id);
  calls.set(id, data);
  while (calls.size > MAX_REMEMBERED_CALLS) calls.delete(calls.keys().next().value);
}

/** @param {string} widgetId */
export function lookupMcpAppCall(widgetId) {
  return calls.get(String(widgetId || '')) || null;
}

/** Same-origin API reference of a sidecar View; anything else is refused. @param {unknown} url */
function safeMediaUrl(url) {
  return typeof url === 'string' && /^\/api\/[A-Za-z0-9/_.%-]+$/.test(url) && !url.includes('..') ? url : '';
}

/**
 * Everything the host needs to start one View. Sources, in order: the call data remembered from
 * the `tool_call` event, then `item.host` (server enrichment of the widget read; `app` embed and
 * `custom:<id>` types supply it in their own stages).
 *
 * @param {Record<string, any> | null | undefined} item widget instance
 */
export function resolveSandboxSource(item) {
  const host = item?.host && typeof item.host === 'object' ? item.host : {};
  const call = lookupMcpAppCall(item?.id) || {};
  const ui = call.ui && typeof call.ui === 'object' ? call.ui : {};
  const mediaUrl = safeMediaUrl(ui.mediaUrl) || safeMediaUrl(host.mediaUrl);
  const html = typeof host.html === 'string' ? host.html : '';
  return {
    mediaUrl,
    html,
    hasView: Boolean(mediaUrl || html),
    toolName: String(call.toolName || host.toolName || ''),
    toolInput: call.toolInput !== undefined ? call.toolInput : host.toolInput,
    toolResult: call.toolResult !== undefined ? call.toolResult : host.toolResult,
    csp: ui.csp || host.csp || null,
    permissions: ui.permissions || host.permissions || null,
    serverId: typeof item?.props?.server_id === 'string' ? item.props.server_id : '',
    prefersBorder: (ui.prefersBorder ?? host.prefersBorder) !== false,
    tools: Array.isArray(host.tools) ? host.tools : null,
    canCallTools: item?.type === 'mcp-app',
  };
}

/**
 * Proxy URL on the Cretli origin; the frame that loads it is sandboxed without
 * `allow-same-origin`, which makes the proxy and the View opaque origins. `csp` and `permissions`
 * are the values the server's trust gate returned (declared, normalized and consented).
 *
 * @param {{ hostOrigin: string, csp?: unknown, permissions?: string[] }} input
 */
export function buildSandboxProxyUrl({ hostOrigin, csp, permissions }) {
  const params = new URLSearchParams({ host: hostOrigin });
  if (csp && typeof csp === 'object') params.set('csp', JSON.stringify(csp));
  if (Array.isArray(permissions) && permissions.length) params.set('perm', permissions.join(','));
  return `/sandbox-proxy?${params.toString()}`;
}

/** @param {unknown} height */
export function clampViewHeight(height) {
  const value = Number(height);
  if (!Number.isFinite(value) || value <= 0) return MCP_APP_DEFAULT_HEIGHT;
  return Math.round(Math.min(MCP_APP_MAX_HEIGHT, Math.max(MCP_APP_MIN_HEIGHT, value)));
}

/**
 * MCP Apps `styles.variables` from the current Cretli tokens.
 * @param {(token: string) => string} readToken
 */
export function buildHostStyles(readToken) {
  /** @type {Record<string, string>} */
  const variables = {};
  for (const [name, token] of MCP_APP_STYLE_TOKENS) {
    const value = String(readToken(token) || '').trim();
    if (value) variables[name] = value;
  }
  return { variables };
}

/**
 * Full host context of `ui/initialize`.
 *
 * @param {{
 *   theme: string,
 *   locale: string,
 *   readToken: (token: string) => string,
 *   displayMode: string,
 *   safeAreaInsets: { top: number, right: number, bottom: number, left: number },
 *   containerWidth?: number,
 *   toolName?: string,
 *   timeZone?: string,
 *   userAgent?: string,
 *   touch?: boolean,
 * }} input
 */
export function buildHostContext(input) {
  return {
    theme: input.theme === 'light' ? 'light' : 'dark',
    styles: buildHostStyles(input.readToken),
    displayMode: input.displayMode,
    availableDisplayModes: ['inline', 'fullscreen'],
    ...(input.containerWidth ? { containerDimensions: { maxWidth: Math.round(input.containerWidth), maxHeight: MCP_APP_MAX_HEIGHT } } : {}),
    locale: input.locale,
    timeZone: input.timeZone || '',
    platform: 'web',
    userAgent: input.userAgent || '',
    deviceCapabilities: { touch: input.touch === true, hover: input.touch !== true },
    safeAreaInsets: input.safeAreaInsets,
    ...(input.toolName ? { toolInfo: { tool: { name: input.toolName } } } : {}),
  };
}

/**
 * Keys of `next` whose JSON differs from `prev` (the `host-context-changed` payload).
 * @param {Record<string, unknown>} prev
 * @param {Record<string, unknown>} next
 */
export function diffHostContext(prev, next) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(next)) {
    if (JSON.stringify(prev?.[key]) !== JSON.stringify(value)) out[key] = value;
  }
  return out;
}
