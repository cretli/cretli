import { t } from '../../i18n/index.js';
import { readStorageValueWithAlias, writeStorageValueWithAlias } from '../../lib/storageKeyAlias.js';
import { navigateSpa } from '../../app/appShell/spaNavigationBridge.js';
import { getLastMainPanel } from '../../app/appShell/panelRegistry.js';
import { publishSidebarPref } from './sidebarPrefsSync.js';

const STORAGE_KEY = 'cretli-sidebar-content';
const MODES = ['chats', 'todo', 'files', 'docs'];
const SEARCH_KEYS = { chats: 'sidebar.searchPlaceholder', todo: 'todo.searchPlaceholder', files: 'files.sidebarSearch', docs: 'docs.search' };

/** Keep each navigation view mounted while the user switches between resources. */
export function initSidebarContentMode(sidebar) {
  const aside = document.getElementById('app-sidebar');
  const switcher = /** @type {import('../../components/ui/cr-segmented-control.js').CrSegmentedControl | null} */ (document.getElementById('sidebar-content-modes'));
  const bodies = Object.fromEntries(MODES.filter((key) => key !== 'chats').map((key) => [key, document.getElementById(`sidebar-${key}-body`)]));
  const searchRow = document.getElementById('sidebar-search-row');
  const searchInput = /** @type {import('../../components/ui/cr-bar-input.js').CrBarInput | null} */ (document.getElementById('sidebar-search'));
  const searchButton = document.getElementById('sidebar-search-btn');
  const refreshButton = /** @type {HTMLButtonElement | null} */ (document.getElementById('sidebar-docs-refresh'));
  const todoSubviewSwitch = /** @type {import('../../components/ui/cr-segmented-control.js').CrSegmentedControl | null} */ (document.getElementById('todo-subview-switch'));
  if (!aside || !switcher || Object.values(bodies).some((body) => !body) || !searchRow || !searchInput || !searchButton || !refreshButton || document.body.classList.contains('embed-mode')) return;
  let mode = 'chats';
  let todoSubview = document.getElementById('plans-panel')?.classList.contains('active') ? 'plans' : 'tasks';
  try { const saved = readStorageValueWithAlias(localStorage, STORAGE_KEY, ''); if (MODES.includes(saved)) mode = saved; } catch { /* Storage is optional. */ }
  const views = {};
  const loading = {};
  const searchOpen = Object.fromEntries(MODES.map((key) => [key, false]));
  const syncTodoSubview = (next) => {
    todoSubview = next === 'plans' ? 'plans' : 'tasks';
    if (todoSubviewSwitch) todoSubviewSwitch.value = todoSubview;
  };
  const syncTools = () => {
    const settings = document.body.dataset.sidebarMode === 'settings';
    const view = views[mode];
    const panel = mode === 'docs' ? view?.panel : view;
    const searchKey = SEARCH_KEYS[mode];
    searchInput.setAttribute('data-i18n-placeholder', searchKey);
    searchInput.setAttribute('data-i18n-aria', searchKey);
    searchInput.placeholder = t(searchKey);
    searchInput.ariaLabel = t(searchKey);
    searchInput.disabled = mode !== 'chats' && (!view?.ready || (mode !== 'docs' && panel?.busy));
    searchInput.value = mode === 'chats' ? sidebar.getSearchQuery()
      : mode === 'docs' ? (view?.query || '') : (panel?.query || '');
    searchRow.hidden = settings || mode === 'todo' || !searchOpen[mode];
    searchButton.hidden = settings;
    searchButton.setAttribute('data-i18n-title', searchKey);
    searchButton.setAttribute('data-i18n-aria', searchKey);
    searchButton.title = t(searchKey);
    searchButton.setAttribute('aria-label', t(searchKey));
    const expanded = mode === 'todo' ? !!view?.isSearchOpen() : !searchRow.hidden;
    searchButton.setAttribute('aria-controls', mode === 'todo' ? 'todo-search-row' : 'sidebar-search-row');
    searchButton.setAttribute('aria-expanded', String(expanded));
    searchButton.classList.toggle('is-active', expanded || !!searchInput.value);
    // Todo and Docs keep refresh inside their mode-bar filter menu.
    refreshButton.hidden = settings || mode === 'chats' || mode === 'todo' || mode === 'docs';
    refreshButton.disabled = !view || !!panel?.busy || !!panel?.loading;
  };
  const sync = () => {
    const settings = document.body.dataset.sidebarMode === 'settings';
    document.body.dataset.sidebarContent = mode;
    sidebar.refreshLayout();
    switcher.value = settings ? 'settings' : mode;
    if (todoSubviewSwitch) todoSubviewSwitch.value = todoSubview;
    for (const [key, body] of Object.entries(bodies)) {
      const visible = !settings && mode === key;
      body.hidden = !visible;
      if (views[key]) views[key].active = visible && !aside.hidden;
    }
    syncTools();
    if (!settings && mode !== 'chats' && !views[mode] && !loading[mode]) {
      const key = mode;
      const body = bodies[key];
      // Todo's existing DOM stays mounted so its full feature retains its bindings and view state.
      if (key !== 'todo') body.textContent = t(`${key}.loading`);
      const load = key === 'docs' ? import('../docs/cr-docs-sidebar.js').then((mod) => mod.mountDocsSidebar)
        : key === 'todo' ? import('../todo/cr-todo-sidebar.js').then((mod) => mod.mountTodoSidebar)
          : import('../files/cr-files-sidebar.js').then((mod) => mod.mountFilesSidebar);
      loading[key] = load.then((mount) => {
        views[key] = mount(body, sidebar);
        sync();
      }).catch(() => { loading[key] = null; if (key !== 'todo') body.textContent = t(`${key}.error`); });
    }
  };
  const setMode = (next, leaveSettings = true) => {
    if (!MODES.includes(next)) return;
    mode = next;
    let stored = '';
    try { stored = readStorageValueWithAlias(localStorage, STORAGE_KEY, ''); } catch { /* Storage is optional. */ }
    if (stored !== mode) {
      try { writeStorageValueWithAlias(localStorage, STORAGE_KEY, mode); } catch { /* Storage is optional. */ }
      publishSidebarPref('sidebarContent');
    }
    if (leaveSettings && document.body.dataset.sidebarMode === 'settings') {
      void navigateSpa({ panel: getLastMainPanel() }, { explicit: true }).then(sync);
    } else sync();
  };
  searchButton.addEventListener('click', () => {
    if (mode === 'todo') { views.todo?.toggleSearch(); syncTools(); return; }
    searchOpen[mode] = !searchOpen[mode];
    syncTools();
    if (searchOpen[mode]) searchInput.focus();
  });
  searchInput.addEventListener('input', () => {
    if (mode === 'docs') views.docs?.scheduleSearch(searchInput.value);
    else if (views[mode]) views[mode].query = searchInput.value;
    syncTools();
  });
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && mode === 'docs') {
      event.preventDefault();
      void views.docs?.scheduleSearch(searchInput.value, true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      searchInput.value = '';
      searchInput.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      searchOpen[mode] = false;
      syncTools();
      searchButton.focus();
    }
  });
  refreshButton.addEventListener('click', () => { void views[mode]?.refresh(); });
  document.addEventListener('cr-docs-state-changed', syncTools);
  document.addEventListener('cr-docs-sidebar-state-changed', syncTools);
  document.addEventListener('cr-sidebar-resource-state-changed', syncTools);
  window.addEventListener('cr-lang-changed', syncTools);
  switcher.addEventListener('cr-segmented-change', (event) => setMode(/** @type {CustomEvent} */ (event).detail.value));
  todoSubviewSwitch?.addEventListener('cr-segmented-change', (event) => {
    const nextSubview = /** @type {CustomEvent<{ value?: string }>} */ (event).detail?.value === 'plans' ? 'plans' : 'tasks';
    syncTodoSubview(nextSubview);
    if (nextSubview === 'plans') {
      void navigateSpa({ panel: 'plans' }, { explicit: true });
      if (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 768px)').matches) {
        sidebar.close();
      }
      return;
    }
    if (document.getElementById('plans-panel')?.classList.contains('active')) {
      void navigateSpa({ panel: 'todo' }, { explicit: true });
    }
  });
  window.addEventListener('cr-docs-browse', () => { setMode('docs'); sidebar.open(); });
  window.addEventListener('cr-todo-browse', () => { syncTodoSubview('tasks'); setMode('todo', false); sidebar.open(); });
  window.addEventListener('cr-sidebar-content-sync', (event) => {
    const detail = /** @type {CustomEvent<{ mode?: string, subview?: string }>} */ (event).detail || {};
    const next = detail.mode;
    if (next === 'files' || next === 'docs' || next === 'todo') setMode(next, false);
    if (detail.subview === 'plans' || detail.subview === 'tasks') syncTodoSubview(detail.subview);
  });
  window.addEventListener('cr-todo-subview-sync', (event) => {
    const subview = /** @type {CustomEvent<{ subview?: string }>} */ (event).detail?.subview;
    if (subview === 'plans' || subview === 'tasks') syncTodoSubview(subview);
  });
  window.addEventListener('cr-settings-sidebar-route', sync);
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) setMode(MODES.includes(event.newValue) ? event.newValue : 'chats', false);
  });
  new MutationObserver(sync).observe(aside, { attributes: true, attributeFilter: ['hidden'] });
  sync();
}
