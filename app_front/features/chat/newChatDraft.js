/**
 * Persisted draft of the new-chat dialog: first message, name and attachments.
 *
 * Text and attachment metadata live in localStorage, so every keystroke survives a reload.
 * The files themselves live in IndexedDB, so an attachment the server never received can
 * be uploaded again later. Every operation is best effort: unavailable storage must never
 * break the dialog.
 */

export const NEW_CHAT_DRAFT_KEY = 'cretli.newChat.draft';

const DB_NAME = 'cretli-new-chat-draft';
const STORE_NAME = 'files';

/**
 * @typedef {{ key: string, name: string, kind: 'image'|'video'|'file', path: string, fingerprint: string }} DraftAttachment
 * @typedef {{ text: string, title: string, attachments: DraftAttachment[] }} NewChatDraft
 */

/** @returns {NewChatDraft} */
function emptyDraft() {
  return { text: '', title: '', attachments: [] };
}

/**
 * @param {Pick<Storage, 'getItem'>} [storage]
 * @returns {NewChatDraft}
 */
export function readNewChatDraft(storage) {
  try {
    const raw = JSON.parse((storage || localStorage).getItem(NEW_CHAT_DRAFT_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return emptyDraft();
    const attachments = (Array.isArray(raw.attachments) ? raw.attachments : [])
      .filter((item) => item && typeof item.key === 'string' && item.key)
      .map((item) => ({
        key: item.key,
        name: String(item.name || ''),
        kind: item.kind === 'image' || item.kind === 'video' ? item.kind : 'file',
        path: String(item.path || ''),
        fingerprint: String(item.fingerprint || ''),
      }));
    return { text: String(raw.text || ''), title: String(raw.title || ''), attachments };
  } catch {
    return emptyDraft();
  }
}

/**
 * @param {NewChatDraft} draft
 * @param {Pick<Storage, 'setItem' | 'removeItem'>} [storage]
 */
export function writeNewChatDraft(draft, storage) {
  try {
    const target = storage || localStorage;
    if (!draft.text && !draft.title && draft.attachments.length === 0) {
      target.removeItem(NEW_CHAT_DRAFT_KEY);
      return;
    }
    const attachments = draft.attachments.map(({ key, name, kind, path, fingerprint }) => (
      { key, name, kind, path, fingerprint }
    ));
    target.setItem(NEW_CHAT_DRAFT_KEY, JSON.stringify({ text: draft.text, title: draft.title, attachments }));
  } catch {
    // Quota or private mode: the draft then lasts only as long as the page.
  }
}

/**
 * @template T
 * @param {IDBTransactionMode} mode
 * @param {(store: IDBObjectStore) => IDBRequest<T>} run
 * @returns {Promise<T | undefined>}
 */
function withStore(mode, run) {
  return new Promise((resolve) => {
    try {
      const open = indexedDB.open(DB_NAME, 1);
      open.onupgradeneeded = () => open.result.createObjectStore(STORE_NAME);
      open.onerror = () => resolve(undefined);
      open.onsuccess = () => {
        const db = open.result;
        try {
          const tx = db.transaction(STORE_NAME, mode);
          const request = run(tx.objectStore(STORE_NAME));
          tx.oncomplete = () => { db.close(); resolve(request.result); };
          tx.onabort = () => { db.close(); resolve(undefined); };
        } catch {
          db.close();
          resolve(undefined);
        }
      };
    } catch {
      resolve(undefined);
    }
  });
}

/** @param {string} key @param {File} file */
export function saveNewChatDraftFile(key, file) {
  return withStore('readwrite', (store) => store.put(file, key));
}

/** @param {string} key @returns {Promise<File | null>} */
export async function loadNewChatDraftFile(key) {
  const file = await withStore('readonly', (store) => store.get(key));
  return file instanceof Blob ? /** @type {File} */ (file) : null;
}

/** @param {string} key */
export function deleteNewChatDraftFile(key) {
  return withStore('readwrite', (store) => store.delete(key));
}
