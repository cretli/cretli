/**
 * Renderer of the built-in `todo` chat widget type, plugged into cr-chat-widget's type dispatch.
 * It does not import cr-chat-widget.js, so the host can register it without an import cycle.
 */
import { html } from 'lit';
import './cr-todo-widget.js';
import { readTodoWidgetProps } from './todoWidgetModel.js';

/**
 * @param {{ chatId?: string, props?: Record<string, any> }} item widget instance (or a `cretli-ref todo=` reference)
 */
export function renderTodoWidget(item) {
  const { todoIds, mode } = readTodoWidgetProps(item?.props);
  return html`<cr-todo-widget .todoIds=${todoIds} mode=${mode} chat-id=${String(item?.chatId || '')}></cr-todo-widget>`;
}
