/**
 * Renderer of the sandbox host types plugged into cr-chat-widget's type dispatch: `mcp-app` and
 * `custom:<id>`. `mcp-app` renders `cr-mcp-app` (sidecar HTML in the proxy shell); a custom
 * package renders `cr-custom-widget`, which frames its approved snapshot from the widget proxy.
 * An `app` widget with `props.view: "embed"` is rendered by the `app` renderer
 * (`app/cr-app-embed.js`). All share the trust gate, session, sandbox flags and bridge.
 */
import { html } from 'lit';
import './cr-mcp-app.js';
import '../custom/cr-custom-widget.js';

export { rememberMcpAppCall } from './mcpAppModel.js';

/** Prefix of user widget package types (`custom:<id>`). */
export const CUSTOM_WIDGET_TYPE_PREFIX = 'custom:';

/**
 * Whether the sandbox host renders this widget instance.
 * @param {{ type?: unknown, props?: Record<string, any> } | null | undefined} item
 */
export function isSandboxWidget(item) {
  const type = typeof item?.type === 'string' ? item.type : '';
  if (type === 'mcp-app') return true;
  return type.startsWith(CUSTOM_WIDGET_TYPE_PREFIX) && type.length > CUSTOM_WIDGET_TYPE_PREFIX.length;
}

/** @param {Record<string, any>} item widget instance */
export function renderSandboxWidget(item) {
  if (String(item?.type || '').startsWith(CUSTOM_WIDGET_TYPE_PREFIX)) return html`<cr-custom-widget .item=${item}></cr-custom-widget>`;
  return html`<cr-mcp-app .item=${item}></cr-mcp-app>`;
}
