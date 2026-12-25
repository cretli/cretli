/**
 * Playwright harness for chat creation: the real Create handler, local rows, local
 * pane, selection and outbox. The regular chat pane and controller are stand-ins.
 */
// Same load order as the app: the API index first, it sits on an import cycle.
import '../../app_front/core/api/index.js';
import { createChatFromModal } from '../../app_front/features/chat/services/chatCreateFromModal.js';
import { registerChatHost } from '../../app_front/features/chat/services/chatHost.js';
import { performSelectChat } from '../../app_front/features/chat/services/chatSelection.js';
import { discardLocalChat, startLocalChatSync } from '../../app_front/features/chat/services/chatLocalCreate.js';
import { resetNewChatFirstMessage } from '../../app_front/features/chat/views/newChatFirstMessage.js';
import { saveNewChatDraftFile, writeNewChatDraft } from '../../app_front/features/chat/newChatDraft.js';
import { openLocalChatPane } from '../../app_front/features/chat/views/chatLocalPane.js';
import { chatRuntime, chats } from '../../app_front/features/chat/state/chatRuntimeState.js';
import { readChatDraft, writeChatDraft } from '../../app_front/features/chat/chatStore.js';
import { ensureChatOutboxStarted } from '../../app_front/features/chat/chatOutboxSend.js';
import '../../app_front/components/chat/cr-chat-outbox-bar.js';

const sockets = [];
/** The stand-in for the regular pane: a composer and the real outbox bar. */
function openServerPane(chat) {
  sockets.push(chat.id);
  const pane = document.createElement('div');
  pane.className = 'chat-tab-pane';
  pane.dataset.chatId = chat.id;
  const input = document.createElement('textarea');
  input.value = readChatDraft(chat.id) || '';
  const bar = document.createElement('cr-chat-outbox-bar');
  bar.setAttribute('chat-id', chat.id);
  chat._outboxBar = bar;
  // Other send-bar methods called during selection do nothing here.
  pane._sendBar = new Proxy({ input, focusInput: () => input.focus() }, { get: (target, key) => target[key] ?? (() => {}) });
  pane.append(bar, input);
  document.getElementById('chat-tabs').append(pane);
  pane.classList.toggle('active', chatRuntime.activeChatId === chat.id);
  chat.pane = pane;
}

const chatController = {
  selectChat(id) {
    chatRuntime.activeChatId = id;
    document.querySelectorAll('.chat-tab-pane').forEach((p) => p.classList.toggle('active', p.dataset.chatId === id));
  },
  refreshChatListForWorkspace: () => {},
};

registerChatHost({
  chatController,
  chatView: { renderChatList: () => {}, updateChatBarSelect: () => {} },
  openTerminal(chat) {
    if (chat._localCreate) openLocalChatPane(chat);
    else if (!chat.pane) openServerPane(chat);
  },
  ensureEmbedNewChatFolderSelect: () => {},
  ensureChatConnection: () => 'no-session',
  readChatDraft,
  writeChatDraft,
  recordChatActivity: () => {},
  recordChatLastUsed: () => {},
  maybeAutoNameNewChat: () => {},
  getChats: () => chats,
  RETAINED_CHAT_PANE_LIMIT: 10,
});
chatRuntime.chatDiagnosticsApi = { stopChatContextUsageSync: () => {}, startChatContextUsageSync: () => {} };
chatRuntime.selectedWorkspaceFile = '/w/a.code-workspace';
chatRuntime.selectedWorkspaceFolder = '/w/a';

document.body.innerHTML = `
  <div id="chat-tabs"></div>
  <select id="chat-new-harness-select"><option value="claude">claude</option></select>
  <select id="chat-new-model-select"><option value="opus">opus</option></select>
  <input id="chat-new-title-input">
  <div id="chat-new-message-row">
    <textarea id="chat-new-message-input"></textarea>
    <button id="chat-new-open-toggle" aria-checked="true"></button>
  </div>
  <p id="chat-new-create-error" hidden></p>
  <button id="chat-new-create">Create</button>
`;

window.__create = {
  ready: false,
  sockets,
  /** Fills the dialog and presses Create. */
  create({ message = '', open = true } = {}) {
    // Opening the dialog first is what makes it own the draft it later releases.
    resetNewChatFirstMessage(true);
    document.getElementById('chat-new-message-input').value = message;
    document.getElementById('chat-new-open-toggle').setAttribute('aria-checked', String(open));
    createChatFromModal();
  },
  modalText: () => document.getElementById('chat-new-message-input').value,
  chats: () => chats.map((c) => ({ id: c.id, local: c._localCreate === true, title: c.title })),
  active: () => chatRuntime.activeChatId || '',
  select: (id) => performSelectChat(id),
  draft: (id) => readChatDraft(id),
  rows: () => ensureChatOutboxStarted()?.list() ?? [],
  discard: (id) => discardLocalChat(id),
  /** A saved dialog draft whose only file never reached the server. */
  async saveDraftWithFile(text) {
    await saveNewChatDraftFile('draft-file', new File(['content'], 'notes.txt', { type: 'text/plain' }));
    writeNewChatDraft({ text, title: '', attachments: [{ key: 'draft-file', name: 'notes.txt', kind: 'file', path: '', fingerprint: '' }] });
  },
  /** What opening the dialog does: restores the draft and retries its uploads. */
  openDialog: () => resetNewChatFirstMessage(true),
  submit: () => createChatFromModal(),
  addOtherChat() {
    chats.push({ id: 'other', title: 'Other', agentTransport: 'claude' });
    performSelectChat('other');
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

async function boot() {
  startLocalChatSync();
  const outbox = ensureChatOutboxStarted();
  if (outbox) await outbox.verifySession();
  window.__create.ready = true;
}

void boot();
