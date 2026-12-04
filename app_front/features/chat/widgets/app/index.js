/**
 * Renderer of the built-in `app` chat widget type, plugged into cr-chat-widget's type dispatch.
 */
import { html } from 'lit';
import './cr-app-widget.js';
import { readAppWidgetProps } from '../../../../../lib/chat-widgets/types/app.js';

/**
 * @param {{ chatId?: string, props?: Record<string, any> }} item widget instance
 */
export function renderAppWidget(item) {
  const { appId, view } = readAppWidgetProps(item?.props);
  return html`<cr-app-widget app-id=${appId} chat-id=${String(item?.chatId || '')} view=${view}></cr-app-widget>`;
}
