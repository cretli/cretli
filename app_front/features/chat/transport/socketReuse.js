import { dispatchChatSocketStateChanged } from '../chatHistoryPollScheduler.js';

// A socket stuck in CONNECTING/CLOSING longer than this is replaced on the next ensure.
const STALE_SOCKET_MS = 15000;
// Shorter threshold when the user pressed Send and is waiting for the agent.
const STALE_SOCKET_USER_MS = 3000;

/**
 * Open sockets stay reusable. A mobile tab resumed from the background can keep a
 * socket stuck in CONNECTING or CLOSING without a close event; user-initiated
 * sends use a shorter grace period so Send can recover the connection.
 * @param {{ startGlobalChatPingLoop: () => void, appLogger: any }} deps
 */
export function createChatSocketReuse({ startGlobalChatPingLoop, appLogger }) {
  /**
   * @param {any} chat
   * @param {{ userInitiated?: boolean }} opts
   * @returns {'open' | 'connecting' | 'closing' | null}
   */
  return function reuseChatSocket(chat, opts) {
    if (chat.ws && chat.ws.readyState === WebSocket.OPEN) {
      startGlobalChatPingLoop();
      return 'open';
    }
    if (chat.ws && (chat.ws.readyState === WebSocket.CONNECTING || chat.ws.readyState === WebSocket.CLOSING)) {
      const state = chat.ws.readyState === WebSocket.CONNECTING ? 'connecting' : 'closing';
      if (state === 'closing' && !chat.ws._crClosingSeenAt) chat.ws._crClosingSeenAt = Date.now();
      const since = state === 'connecting' ? chat.ws._crCreatedAt : chat.ws._crClosingSeenAt;
      const staleMs = opts.userInitiated ? STALE_SOCKET_USER_MS : STALE_SOCKET_MS;
      if (!since || Date.now() - since < staleMs) return state;
      appLogger.log('chat-ws', 'dropping stale socket', {
        chatId: chat.id,
        state,
        ageMs: Date.now() - since,
        userInitiated: !!opts.userInitiated,
      });
      // The caller detaches the stuck socket and opens a fresh one.
    }
    return null;
  };
}

export function detachChatSocket(socket) {
  if (!socket) return;
  socket.onmessage = null;
  socket.onopen = null;
  socket.onclose = null;
  socket.onerror = null;
  // A detached socket never fires onclose: let the history poll re-check its fallback.
  dispatchChatSocketStateChanged();
}

export function bumpChatSocketGeneration(chat) {
  chat._wsGeneration = (Number(chat._wsGeneration) || 0) + 1;
  return chat._wsGeneration;
}
