import './cr-native-subagents-panel.js';

/** Mount a passive parent pane: no composer, history replay, socket or harness runtime. */
export function mountNativeSubagentPreview(chat, container) {
  const pane = document.createElement('div');
  pane.className = 'chat-tab-pane';
  pane.dataset.chatId = chat.id;
  pane.dataset.nativePreview = 'true';
  const viewer = document.createElement('cr-native-subagents-panel');
  viewer.setAttribute('chat-id', chat.id);
  pane.appendChild(viewer);
  container.appendChild(pane);
  chat.pane = pane;
  return pane;
}
