/**
 * Renderer of the built-in read-only `usage` chat widget type, plugged into cr-chat-widget's type dispatch.
 */
import { html } from 'lit';
import './cr-usage-widget.js';
import { readUsageWidgetProps } from '../../../../../lib/chat-widgets/types/usage.js';

/**
 * @param {{ props?: Record<string, any> }} item widget instance
 */
export function renderUsageWidget(item) {
  const { chatId } = readUsageWidgetProps(item?.props);
  return html`<cr-usage-widget chat-id=${chatId}></cr-usage-widget>`;
}
