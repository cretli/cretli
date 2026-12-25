/**
 * "Saved" tab of the chat side panel: filter, search, cards and their actions.
 * The document and every side effect are injected so tests can drive it without a browser.
 */
import { t } from '../../i18n/index.js';

export const SAVED_SCOPES = Object.freeze(['chat', 'project', 'all']);
const SEARCH_DEBOUNCE_MS = 250;
const EXCERPT_CHARS = 400;

/** Short one-line label of a saved message, used by the composer chip. */
export function savedMessageLabel(card) {
  const text = String(card?.note || card?.text || '').replace(/\s+/g, ' ').trim();
  return text.length > 60 ? `${text.slice(0, 57)}…` : text;
}

/** @param {string} value */
function baseName(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || '';
}

/**
 * @param {{
 *   root: HTMLElement,
 *   store: { list: Function, remove: Function, setNote: Function, subscribe: Function },
 *   getCurrentChatId: () => string,
 *   isVisible: () => boolean,
 *   onOpen: (card: any) => Promise<string>,
 *   onRecall: (card: any) => string,
 *   onCheck: (card: any) => string,
 *   doc?: Document,
 * }} deps `onOpen` / `onRecall` / `onCheck` return a status text ('' when there is nothing to report).
 */
export function createSavedMessagesPanel(deps) {
  const { root, store } = deps;
  const doc = deps.doc || document;
  let scope = 'chat';
  let query = '';
  let requestSeq = 0;
  let searchTimer = null;
  let reloadTimer = null;
  /** @type {any[]} */
  let cards = [];
  let total = 0;
  /** @type {Map<string, string>} unsaved note text, kept across re-renders and failed saves */
  const noteDrafts = new Map();

  const make = (tag, className = '', text = '') => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const button = (label, action, onClick) => {
    const node = make('cr-bar-button', '', label);
    node.dataset.savedAction = action;
    node.addEventListener('click', onClick);
    return node;
  };

  const scopeSelect = /** @type {import('../../components/ui/cr-bar-select.js').CrBarSelect} */ (make('cr-bar-select'));
  const searchInput = /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput} */ (make('cr-bar-input'));
  searchInput.type = 'search';
  const status = make('p', 'chat-settings-hint-inline');
  status.setAttribute('role', 'status');
  const listEl = make('ul', 'chat-saved-list');
  const controls = make('div', 'chat-saved-controls');
  controls.append(scopeSelect, searchInput);
  root.replaceChildren(controls, status, listEl);

  function paintControls() {
    scopeSelect.options = SAVED_SCOPES.map(value => ({ value, label: t(`bookmarks.scope_${value}`) }));
    scopeSelect.value = scope;
    scopeSelect.setAttribute('aria-label', t('bookmarks.filter'));
    searchInput.placeholder = t('bookmarks.search');
    searchInput.setAttribute('aria-label', t('bookmarks.search'));
  }

  scopeSelect.addEventListener('change', () => {
    scope = SAVED_SCOPES.includes(scopeSelect.value) ? scopeSelect.value : 'chat';
    void load();
  });
  searchInput.addEventListener('input', () => {
    query = searchInput.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void load(), SEARCH_DEBOUNCE_MS);
  });

  const setStatus = (text) => { status.textContent = text || ''; };

  function renderCard(card) {
    const item = make('li', 'chat-saved-card');
    item.dataset.bookmarkId = card.id;
    const meta = [
      card.chatTitle || card.chatId,
      baseName(card.workspaceFolder || card.workspaceFile),
      t(card.variant === 'user' ? 'bookmarks.fromUser' : 'bookmarks.fromAgent'),
      card.archived ? t('bookmarks.archived') : '',
    ].filter(Boolean).join(' · ');
    const excerpt = card.text.length > EXCERPT_CHARS ? `${card.text.slice(0, EXCERPT_CHARS)}…` : card.text;
    const note = /** @type {HTMLTextAreaElement} */ (make('textarea', 'chat-saved-note'));
    note.rows = 2;
    note.maxLength = 1000;
    note.placeholder = t('bookmarks.notePlaceholder');
    note.setAttribute('aria-label', t('bookmarks.notePlaceholder'));
    note.value = noteDrafts.has(card.id) ? noteDrafts.get(card.id) : card.note;
    note.addEventListener('input', () => noteDrafts.set(card.id, note.value));
    note.addEventListener('change', async () => {
      const value = note.value;
      try {
        const saved = await store.setNote(card.id, value);
        card.note = saved.note;
        if (noteDrafts.get(card.id) === value) noteDrafts.delete(card.id);
        setStatus(t('bookmarks.noteSaved'));
      } catch {
        noteDrafts.set(card.id, value);
        setStatus(t('bookmarks.noteFailed'));
      }
    });
    const actions = make('div', 'chat-saved-actions');
    actions.append(
      button(t('bookmarks.open'), 'open', async () => setStatus(await deps.onOpen(card))),
      button(t('bookmarks.recall'), 'recall', () => setStatus(deps.onRecall(card))),
      button(t('bookmarks.check'), 'check', () => setStatus(deps.onCheck(card))),
      button(t('bookmarks.remove'), 'remove', () => void removeCard(card)),
    );
    item.append(make('div', 'chat-saved-meta', meta), make('div', 'chat-saved-excerpt', excerpt), note, actions);
    return item;
  }

  function render() {
    listEl.replaceChildren(...cards.map(renderCard));
    if (cards.length === 0) setStatus(t(query.trim() ? 'bookmarks.noMatches' : 'bookmarks.empty'));
    else if (total > cards.length) setStatus(t('bookmarks.truncated', { shown: cards.length, total }));
  }

  /** The card leaves at once and comes back when the server refuses. */
  async function removeCard(card) {
    const before = cards;
    cards = cards.filter((entry) => entry.id !== card.id);
    total -= 1;
    setStatus('');
    render();
    try {
      await store.remove(card);
      noteDrafts.delete(card.id);
    } catch {
      cards = before;
      total += 1;
      render();
      setStatus(t('bookmarks.removeFailed'));
    }
  }

  async function load() {
    const seq = ++requestSeq;
    const chatId = deps.getCurrentChatId();
    try {
      const data = await store.list({ scope, chatId, q: query.trim() });
      if (seq !== requestSeq) return;
      cards = data.items;
      total = data.total;
      setStatus('');
      render();
    } catch {
      if (seq !== requestSeq) return;
      // Another chat's cards must not stay on screen under this chat's filter.
      cards = [];
      listEl.replaceChildren();
      setStatus(t('bookmarks.loadFailed'));
    }
  }

  store.subscribe(() => {
    if (!deps.isVisible()) return;
    // A note being typed must not be re-rendered away under the cursor.
    if (doc.activeElement && doc.activeElement.className === 'chat-saved-note' && root.contains(doc.activeElement)) return;
    clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => void load(), 50);
  });

  return {
    activate() {
      paintControls();
      return load();
    },
  };
}
