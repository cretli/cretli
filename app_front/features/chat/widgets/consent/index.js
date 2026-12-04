/**
 * Renderer of the server-only `consent` chat widget type, plugged into cr-chat-widget's type dispatch.
 * It does not import cr-chat-widget.js, so the host can register it without an import cycle.
 */
import { html } from 'lit';
import './cr-consent-widget.js';

/**
 * @param {Record<string, any>} item widget instance (with the server `consent` presentation while live)
 */
export function renderConsentWidget(item) {
  return html`<cr-consent-widget .item=${item}></cr-consent-widget>`;
}
