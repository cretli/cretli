/**
 * Renderer of the server-only `external_action` chat widget type.
 */
import { html } from 'lit';
import './cr-external-action-widget.js';

/**
 * @param {Record<string, any>} item
 */
export function renderExternalActionWidget(item) {
  return html`<cr-external-action-widget .item=${item}></cr-external-action-widget>`;
}
