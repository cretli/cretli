/**
 * Sidebar chat search modes: "titles" filters the chat list in place (sidebarSearchService), "content"
 * queries the chat search index and shows ranked chats with snippets in `cr-sidebar-content-search`.
 * The mode switch lives in the search row; the results panel replaces the chat list while it is active.
 * Mode and query state (and who owns the shared input) live in sidebarChatSearchState.js.
 */
import { t } from '../../i18n/index.js';
import { readChatSearchMode, readContentQuery, setContentQueryListener, writeChatSearchMode } from './sidebarChatSearchState.js';
import './cr-sidebar-content-search.js';

const CONTENT_SEARCH_KEY = 'sidebar.contentSearch.placeholder';

/**
 * @param {{ openChatAtSeq: (chatId: string, seq: number | null) => Promise<{ opened: boolean, revealed: boolean }> }} sidebar
 * @param {{
 *   search: (queryString: string) => Promise<any>,
 *   status: () => Promise<any>,
 *   rebuild: () => Promise<any>,
 *   getWorkspace: () => { workspaceFolder?: string, workspaceFile?: string },
 * }} deps
 */
export function initSidebarContentSearch(sidebar, deps) {
  const searchRow = document.getElementById('sidebar-search-row');
  const searchInput = /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput | null} */ (
    document.getElementById('sidebar-search'));
  const searchButton = document.getElementById('sidebar-search-btn');
  const switcher = /** @type {HTMLElement & { value: string } | null} */ (document.getElementById('sidebar-search-modes'));
  const panel = /** @type {import('./cr-sidebar-content-search.js').CrSidebarContentSearch | null} */ (
    document.getElementById('sidebar-content-search'));
  if (!searchRow || !searchInput || !switcher || !panel || document.body.classList.contains('embed-mode')) return;
  panel.deps = { ...deps, open: (chatId, seq) => sidebar.openChatAtSeq(chatId, seq) };
  let active = false;
  setContentQueryListener((query) => { if (active) panel.setQuery(query); });

  const isChatsContentMode = () => (document.body.dataset.sidebarContent || 'chats') === 'chats'
    && document.body.dataset.sidebarMode !== 'settings'
    && readChatSearchMode() === 'content';

  /**
   * Apply content-mode placeholder/aria labels after sidebarContentMode's syncTools() writes the default
   * chats search key, and mirror properties onto host attributes outside content mode so nothing stale stays.
   */
  const syncInputLabels = () => {
    if (isChatsContentMode()) {
      const label = t(CONTENT_SEARCH_KEY);
      if (searchInput.getAttribute('data-i18n-placeholder') !== CONTENT_SEARCH_KEY) {
        searchInput.setAttribute('data-i18n-placeholder', CONTENT_SEARCH_KEY);
      }
      if (searchInput.getAttribute('data-i18n-aria') !== CONTENT_SEARCH_KEY) {
        searchInput.setAttribute('data-i18n-aria', CONTENT_SEARCH_KEY);
      }
      // Property and attribute both: the cr-bar-input host reflects them onto its inner input.
      if (searchInput.placeholder !== label) searchInput.placeholder = label;
      if (searchInput.getAttribute('placeholder') !== label) searchInput.setAttribute('placeholder', label);
      if (searchInput.ariaLabel !== label) searchInput.ariaLabel = label;
      if (searchInput.getAttribute('aria-label') !== label) searchInput.setAttribute('aria-label', label);
      if (searchButton) {
        if (searchButton.getAttribute('data-i18n-title') !== CONTENT_SEARCH_KEY) {
          searchButton.setAttribute('data-i18n-title', CONTENT_SEARCH_KEY);
        }
        if (searchButton.getAttribute('data-i18n-aria') !== CONTENT_SEARCH_KEY) {
          searchButton.setAttribute('data-i18n-aria', CONTENT_SEARCH_KEY);
        }
        if (searchButton.title !== label) searchButton.title = label;
        if (searchButton.getAttribute('aria-label') !== label) searchButton.setAttribute('aria-label', label);
      }
      return;
    }
    const placeholder = typeof searchInput.placeholder === 'string' ? searchInput.placeholder : '';
    const ariaLabel = typeof searchInput.ariaLabel === 'string' ? searchInput.ariaLabel : placeholder;
    if (searchInput.getAttribute('placeholder') !== placeholder) searchInput.setAttribute('placeholder', placeholder);
    if (searchInput.getAttribute('aria-label') !== ariaLabel) searchInput.setAttribute('aria-label', ariaLabel);
  };

  const sync = () => {
    const content = document.body.dataset.sidebarContent || 'chats';
    const next = readChatSearchMode() === 'content' && !searchRow.hidden && content === 'chats'
      && document.body.dataset.sidebarMode !== 'settings';
    switcher.value = readChatSearchMode();
    switcher.hidden = content !== 'chats';
    panel.hidden = !next;
    document.body.classList.toggle('sidebar-content-search-active', next);
    syncInputLabels();
    if (next === active) return;
    active = next;
    if (active) {
      panel.setQuery(readContentQuery());
      panel.activate();
    } else {
      panel.deactivate();
    }
  };

  switcher.addEventListener('cr-segmented-change', (event) => {
    writeChatSearchMode(/** @type {CustomEvent} */ (event).detail?.value);
    // sidebarContentMode re-reads sidebar.getSearchQuery() on this event, then sync() restores content labels.
    document.dispatchEvent(new CustomEvent('cr-sidebar-resource-state-changed'));
    sync();
    searchInput.focus();
  });
  // Registered after initSidebarContentMode, so these run right after its syncTools() calls.
  searchInput.addEventListener('input', syncInputLabels);
  searchButton?.addEventListener('click', sync);
  document.addEventListener('cr-sidebar-resource-state-changed', syncInputLabels);
  window.addEventListener('cr-lang-changed', syncInputLabels);
  new MutationObserver(sync).observe(searchRow, { attributes: true, attributeFilter: ['hidden'] });
  new MutationObserver(sync).observe(document.body, { attributes: true, attributeFilter: ['data-sidebar-content', 'data-sidebar-mode'] });
  // Catch any other syncTools() pass (e.g. docs/resource state events, Escape, aside toggle) resetting the key.
  new MutationObserver(syncInputLabels).observe(searchInput, { attributes: true, attributeFilter: ['data-i18n-placeholder'] });
  sync();
}
