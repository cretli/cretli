/**
 * Renderer of the server-only `secret_request` chat widget type, plugged into cr-chat-widget's type
 * dispatch. It does not import cr-chat-widget.js, so the host can register it without an import cycle.
 */
import { html } from 'lit';
import './cr-secret-request-widget.js';

/**
 * @param {Record<string, any>} item widget instance (with the server `secret` side-channel data while live)
 */
export function renderSecretRequestWidget(item) {
  return html`<cr-secret-request-widget .item=${item}></cr-secret-request-widget>`;
}
