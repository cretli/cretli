import { html } from 'lit';
import './cr-desktop-widget.js';
export function renderDesktopWidget(item) {
  return html`<cr-desktop-widget .props=${item.props} .live=${item.state === 'live'}></cr-desktop-widget>`;
}
