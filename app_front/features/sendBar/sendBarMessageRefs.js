/**
 * Saved-message references attached to the next message, shown as removable chips above the composer.
 * They are kept apart from the typed text (so a single-line input cannot mangle them), stored per chat
 * next to the draft, and appended as `cretli-ref chat=<uuid> seq=<n>` lines on send.
 */
import { t } from '../../i18n/index.js';
import { formatChatMessageRef } from '../../../lib/chat-message-ref.js';

const STORAGE_PREFIX = 'cretli-chat-draft-refs:';
export const MAX_DRAFT_REFS = 20;

/** Remove references stored for a chat that no longer exists. */
export function clearSendBarMessageRefs(chatId, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const id = String(chatId || '');
  if (!id || !storage) return;
  try { storage.removeItem(STORAGE_PREFIX + id); } catch { /* Private mode may reject storage writes. */ }
}

/**
 * @param {{
 *   host: HTMLElement,
 *   getChatId?: () => string,
 *   storage?: Storage | null,
 *   onLayoutChange?: () => void,
 *   doc?: Document,
 * }} options
 */
export function createSendBarMessageRefs(options) {
  const { host, onLayoutChange = () => {} } = options;
  const doc = options.doc || document;
  const storage = options.storage !== undefined
    ? options.storage
    : (typeof localStorage !== 'undefined' ? localStorage : null);
  const chatId = String(options.getChatId?.() || '');
  const storageKey = chatId ? STORAGE_PREFIX + chatId : '';

  /** @type {Array<{ ref: string, label: string }>} */
  let items = [];
  try {
    const stored = JSON.parse((storageKey && storage?.getItem(storageKey)) || '[]');
    if (Array.isArray(stored)) items = stored.filter((item) => typeof item?.ref === 'string' && item.ref);
  } catch { /* unreadable draft references are dropped */ }

  function persist() {
    if (!storageKey) return;
    try {
      if (items.length) storage?.setItem(storageKey, JSON.stringify(items));
      else storage?.removeItem(storageKey);
    } catch { /* quota / private mode: references last for this page */ }
  }

  function render() {
    host.textContent = '';
    host.hidden = items.length === 0;
    for (const item of items) {
      const chip = doc.createElement('span');
      chip.className = 'send-keys-ref-chip';
      const label = doc.createElement('span');
      label.className = 'send-keys-ref-chip-label';
      label.textContent = item.label || item.ref;
      label.title = item.ref;
      const clear = doc.createElement('button');
      clear.type = 'button';
      clear.className = 'send-keys-todo-chip-clear';
      clear.title = t('bookmarks.removeRef');
      clear.setAttribute('aria-label', t('bookmarks.removeRef'));
      const icon = doc.createElement('span');
      icon.className = 'mdi mdi-close';
      icon.setAttribute('aria-hidden', 'true');
      clear.appendChild(icon);
      clear.addEventListener('click', () => remove([item.ref]));
      chip.append(label, clear);
      host.appendChild(chip);
    }
    onLayoutChange();
  }

  /** @param {string[]} refs */
  function remove(refs) {
    const gone = new Set(refs);
    const next = items.filter((item) => !gone.has(item.ref));
    if (next.length === items.length) return;
    items = next;
    persist();
    render();
  }

  render();

  return {
    /**
     * @param {{ chatId: string, seq: number, label?: string }} source
     * @returns {'added' | 'duplicate' | 'invalid'}
     */
    add(source) {
      const ref = formatChatMessageRef(source);
      if (!ref) return 'invalid';
      if (items.some((item) => item.ref === ref)) return 'duplicate';
      if (items.length >= MAX_DRAFT_REFS) return 'invalid';
      items.push({ ref, label: String(source.label || '').replace(/\s+/g, ' ').trim().slice(0, 80) });
      persist();
      render();
      return 'added';
    },
    refs: () => items.map((item) => item.ref),
    remove,
  };
}
