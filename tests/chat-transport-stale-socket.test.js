import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import {
  CHAT_PING_INTERVAL_MS,
  CHAT_RECONNECT_DELAYS,
  CHAT_RECONNECT_MAX,
  WS_PATH_AGENT_SDK,
} from '../app_front/config.js';
import { createChatTransport } from '../app_front/features/chat/chatTransport.js';

// A mobile tab resumed from the background can keep its agent socket stuck in
// CONNECTING or CLOSING without ever firing close. ensureChatConnection used to
// return silently in that state, so every Send only appended a "connection lost"
// notice. A stale socket must be replaced, sooner when the user pressed Send.

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  /** @type {FakeWebSocket[]} */
  static instances = [];
  constructor(url) {
    this.url = url;
    this.readyState = FakeWebSocket.CONNECTING;
    FakeWebSocket.instances.push(this);
  }
  send() {}
  close() {
    // Simulates a frozen socket: close() never completes the handshake.
  }
}

globalThis.WebSocket = FakeWebSocket;
if (!globalThis.location) {
  globalThis.location = { protocol: 'http:', host: '127.0.0.1:3011' };
}

function createTransport(chat) {
  const chats = [chat];
  const noop = () => {};
  return createChatTransport({
    WS_PATH_AGENT_SDK,
    CHAT_RECONNECT_MAX,
    CHAT_RECONNECT_DELAYS,
    CHAT_PING_INTERVAL_MS,
    getChats: () => chats,
    getActiveChatId: () => chat.id,
    getMaintainSessionsEnabled: () => false,
    getChatActivityAt: () => Date.now(),
    getSkipCatchUpOnResume: () => false,
    appLogger: { log() {} },
    setChatStatus: noop,
    setAgentState: noop,
    renderChatTerminalState: noop,
    buildCatchUpSignature: () => '',
    processAgentOutput: noop,
    processAgentOutputCatchUp: noop,
    updateAwaitingInput: noop,
    setLaunchCommand: noop,
    scrollChatTerminalToBottom: noop,
  });
}

{
  const chat = { id: 'stale-connecting', cursorSessionId: 'session-a' };
  const transport = createTransport(chat);
  FakeWebSocket.instances.length = 0;
  assert.equal(transport.ensureChatConnection(chat), 'opening');
  const first = chat.ws;
  assert.equal(FakeWebSocket.instances.length, 1);

  // A fresh CONNECTING socket is left alone.
  assert.equal(transport.ensureChatConnection(chat, { userInitiated: true }), 'connecting');
  assert.equal(chat.ws, first);

  // Stuck for 5 s: a background ensure still waits, a user Send replaces it.
  first._crCreatedAt = Date.now() - 5000;
  assert.equal(transport.ensureChatConnection(chat), 'connecting');
  assert.equal(transport.ensureChatConnection(chat, { userInitiated: true }), 'opening');
  assert.notEqual(chat.ws, first);
  assert.equal(FakeWebSocket.instances.length, 2);
}

{
  const chat = { id: 'stale-closing', cursorSessionId: 'session-b' };
  const transport = createTransport(chat);
  transport.ensureChatConnection(chat);
  const socket = chat.ws;
  socket.readyState = FakeWebSocket.CLOSING;

  // First sighting of CLOSING only records the timestamp.
  assert.equal(transport.ensureChatConnection(chat, { userInitiated: true }), 'closing');
  assert.equal(chat.ws, socket);

  socket._crClosingSeenAt = Date.now() - 20000;
  assert.equal(transport.ensureChatConnection(chat), 'opening');
  assert.notEqual(chat.ws, socket);
}

{
  const chat = { id: 'open-socket', cursorSessionId: 'session-c' };
  const transport = createTransport(chat);
  transport.ensureChatConnection(chat);
  chat.ws.readyState = FakeWebSocket.OPEN;
  chat.ws._crCreatedAt = Date.now() - 60000;
  assert.equal(transport.ensureChatConnection(chat, { userInitiated: true }), 'open');
}

console.log('chat-transport-stale-socket: ok');
process.exit(0);
