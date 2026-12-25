/**
 * Playwright harness for the composer path: real send bar, send handlers, outbox
 * bar and HTTP transport (the spec scripts the server with page.route).
 */
// Same load order as the app: the API index first, it sits on an import cycle.
import '../../app_front/core/api/index.js';
import { createSendBar } from '../../app_front/features/sendBar/index.js';
import { createChatSendHandlers } from '../../app_front/features/chat/services/chatSendHandlers.js';
import { registerChatHost } from '../../app_front/features/chat/services/chatHost.js';
import { bindChatDraftInput, readChatDraft, writeChatDraft } from '../../app_front/features/chat/chatStore.js';
import { canUseChatOutbox, countUnsentChatMessages, ensureChatOutboxStarted } from '../../app_front/features/chat/chatOutboxSend.js';
import { noteOutboxProof } from '../../app_front/features/chat/chatOutboxProof.js';
import { CHAT_OUTBOX_DB_NAME } from '../../app_front/features/chat/chatOutboxSchema.js';
import '../../app_front/components/chat/cr-chat-outbox-bar.js';

const frames = [];
const notices = [];
registerChatHost({
  readChatDraft,
  writeChatDraft,
  recordChatActivity: () => {},
  ensureChatConnection: () => 'connecting',
  maybeAutoNameNewChat: () => {},
  processAgentOutput: () => {},
  getChats: () => [],
  SEND_ENTER_DELAY_MS: 0,
  ENTER_FOCUS_DELAY_MS: 0,
});

const chat = {
  id: 'chat-1',
  agentTransport: 'claude',
  sdkMode: 'agent',
  ws: { readyState: WebSocket.OPEN, send: (data) => frames.push(JSON.parse(data)) },
  _sdkRichView: {
    appendMetaNotice: (text) => notices.push(text),
    appendUserPrompt: () => {},
    appendQueuedPrompt: () => {},
  },
};

const { chatOnSend } = createChatSendHandlers(chat);
const sendBar = createSendBar({
  onSend: chatOnSend,
  getChatId: () => chat.id,
  showScreenshotButton: true,
  uploadScreenshot: async () => ({ ok: false }),
  keepFailedUploads: () => canUseChatOutbox(chat),
});
const bar = document.createElement('cr-chat-outbox-bar');
bar.setAttribute('chat-id', chat.id);
let idle = false;
bar.isRecipientIdle = () => idle;

window.__composer = {
  ready: false,
  frames,
  notices,
  chatOnSend,
  proof: (operationId) => noteOutboxProof(`chatop:0123456789abcdef:${operationId}`),
  rows: () => ensureChatOutboxStarted()?.list() ?? [],
  setIdle: (value) => { idle = value; },
  unsent: countUnsentChatMessages,
  draft: () => readChatDraft(chat.id),
  /** Clicks Send and, in the same task, keeps typing while the message is being stored. */
  sendThenType(text, more) {
    sendBar.input.value = text;
    root.querySelector('.send-keys-btn').click();
    const during = sendBar.input.value;
    sendBar.input.value += more;
    sendBar.input.dispatchEvent(new Event('input', { bubbles: true }));
    return during;
  },
  failNextWrite() {
    const original = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function add(...args) {
      const request = original.apply(this, args);
      if (this.name === 'operations') {
        IDBObjectStore.prototype.add = original;
        this.transaction.abort();
      }
      return request;
    };
  },
};

const root = sendBar.root;

async function boot() {
  await new Promise((resolve) => {
    const request = indexedDB.deleteDatabase(CHAT_OUTBOX_DB_NAME);
    request.onsuccess = request.onerror = () => resolve();
  });
  const pane = document.createElement('div');
  pane.append(root);
  document.body.append(pane);
  bindChatDraftInput(pane, chat.id);
  bar.addEventListener('cr-chat-outbox-edit', (event) => sendBar.setValue(event.detail.text));
  const outbox = ensureChatOutboxStarted();
  if (outbox) await outbox.verifySession();
  document.body.prepend(bar);
  window.__composer.ready = true;
}

void boot();
