/**
 * Renderer of the built-in `archive` chat widget type, plugged into cr-chat-widget's type dispatch.
 */
import { html } from 'lit';
import './cr-archive-widget.js';
import { readArchiveWidgetProps } from '../../../../../lib/chat-widgets/types/archive.js';

/**
 * @param {{ chatId?: string, props?: Record<string, any> }} item widget instance
 */
export function renderArchiveWidget(item) {
  const { chatId, reason, autoArchive } = readArchiveWidgetProps(item?.props, item?.chatId);
  return html`<cr-archive-widget
    chat-id=${String(item?.chatId || '')}
    target-chat-id=${chatId}
    reason=${reason}
    ?auto-archive=${autoArchive}
  ></cr-archive-widget>`;
}
