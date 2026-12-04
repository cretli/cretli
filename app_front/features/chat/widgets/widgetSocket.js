/**
 * Handles the chat-widget WebSocket frame so socketMessages.js stays small.
 * @param {Record<string, any>} msg
 * @param {{ id?: string } | null | undefined} chat
 * @returns {boolean} true when the frame was consumed
 */
export function handleChatWidgetFrame(msg, chat) {
  if (msg.type !== 'chatWidgetChanged' || msg.chatId !== chat?.id) return false;
  window.dispatchEvent(new CustomEvent('cr-chat-widget-changed', { detail: msg }));
  return true;
}
