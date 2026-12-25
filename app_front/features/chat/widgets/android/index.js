import { html } from 'lit';
import './cr-android-widget.js';
export function renderAndroidWidget(item) {
  return html`<cr-android-widget .serial=${item.props.serial} .chatId=${item.chatId} .state=${item.state}></cr-android-widget>`;
}
