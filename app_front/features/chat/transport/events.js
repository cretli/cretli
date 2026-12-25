/**
 * Dispatch transport-originated application events.
 *
 * These events intentionally stay on the existing window channel. The socket
 * remains the only transport; this module only translates selected frames.
 */
import { requestWidgetResync } from '../widgets/widgetResync.js';

export function dispatchTodoChangedEvent(msg) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  const todoId = typeof msg?.todoId === 'string' ? msg.todoId.trim() : '';
  if (!todoId) return false;
  const workspaceFolder = typeof msg.workspaceFolder === 'string' ? msg.workspaceFolder.trim() : '';
  const reason = typeof msg.reason === 'string' ? msg.reason.trim() : '';
  window.dispatchEvent(new CustomEvent('cretli:todo-changed', {
    detail: { workspaceFolder, todoId, reason },
  }));
  return true;
}

/** Notify the Todo panel that a reconnect may have skipped a frame. */
export function dispatchTodoReconnectEvent() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  window.dispatchEvent(new CustomEvent('cretli:todo-changed', {
    detail: { workspaceFolder: '', todoId: '', reason: 'reconnect' },
  }));
  return true;
}

/** After a socket reconnect: the Todo panel, chat widgets and saved messages missed the frames of the gap. */
export function dispatchReconnectEvents() {
  requestWidgetResync('reconnect');
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('cretli-chat-socket-reconnected'));
  }
  return dispatchTodoReconnectEvent();
}


/** Tell the chat's consent card that its Browser navigation prompts changed. */
export function dispatchBrowserConsentEvent(msg) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  const chatId = typeof msg?.chatId === 'string' ? msg.chatId.trim() : '';
  if (!chatId) return false;
  window.dispatchEvent(new CustomEvent('cretli:browser-consent', { detail: { chatId } }));
  return true;
}

/** Tell the chat's consent card that its port exposure prompts changed. */
/** Apps or port exposures changed on the server; the Apps panel reloads when it is visible. */
export function dispatchAppsChangedEvent() {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  window.dispatchEvent(new CustomEvent('cretli:apps-changed'));
  return true;
}

export function dispatchPortExposeConsentEvent(msg) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  const chatId = typeof msg?.chatId === 'string' ? msg.chatId.trim() : '';
  if (!chatId) return false;
  window.dispatchEvent(new CustomEvent('cretli:port-expose-consent', { detail: { chatId } }));
  return true;
}

export function dispatchDeviceRunConsentEvent(msg) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false;
  const chatId = typeof msg?.chatId === 'string' ? msg.chatId.trim() : '';
  if (!chatId) return false;
  window.dispatchEvent(new CustomEvent('cretli:device-run-consent', { detail: { chatId } }));
  return true;
}

/** The project registry changed on the server (see app/appShell/workspacesLiveRefresh.js). */
export function dispatchWorkspacesChangedEvent(msg) {
  if (msg?.type !== 'workspacesChanged') return false;
  window.dispatchEvent(new CustomEvent('cretli-workspaces-changed'));
  return true;
}

/** Forward saved-message changes to stores subscribed on this page. */
export function dispatchMessageBookmarksChangedEvent(msg) {
  if (msg?.type !== 'messageBookmarksChanged') return false;
  window.dispatchEvent(new CustomEvent('cretli-message-bookmarks-changed', { detail: msg }));
  return true;
}

export function dispatchInitiativeChangedEvent(msg) {
  if (msg?.type !== 'initiativeChanged') return false;
  window.dispatchEvent(new CustomEvent('cr-initiatives-changed', { detail: msg }));
  return true;
}
