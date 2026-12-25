/**
 * Renderer of the built-in `harness_unlock` chat widget type, plugged into cr-chat-widget's type dispatch.
 */
import { html } from 'lit';
import './cr-harness-unlock-widget.js';
import { readHarnessUnlockWidgetProps } from '../../../../../lib/chat-widgets/types/harness-unlock.js';

/**
 * @param {{ props?: Record<string, any> }} item widget instance
 */
export function renderHarnessUnlockWidget(item) {
  const { harness } = readHarnessUnlockWidgetProps(item?.props);
  return html`<cr-harness-unlock-widget harness=${harness}></cr-harness-unlock-widget>`;
}
