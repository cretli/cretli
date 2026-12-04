/**
 * Renderer of the built-in `decision` chat widget type, plugged into cr-chat-widget's type dispatch.
 */
import { html } from 'lit';
import './cr-decision-widget.js';

/**
 * @param {{ id?: string, chatId?: string, state?: string, props?: Record<string, any> }} item widget instance
 */
export function renderDecisionWidget(item) {
  const decisionId = typeof item?.props?.decision_id === 'string' ? item.props.decision_id.trim() : '';
  return html`<cr-decision-widget decision-id=${decisionId} widget-id=${String(item?.id || '')} chat-id=${String(item?.chatId || '')} instance-state=${String(item?.state || 'live')}></cr-decision-widget>`;
}
