import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWindow } from '@mixmark-io/domino';
import {
  PINNED_TABS_STORAGE_KEY,
  TABS_MORE_ITEMS,
  createTabsMoreMenu,
  normalizePinnedTabs,
  readPinnedTabs,
  writePinnedTabs,
} from '../app_front/app/appShell/tabsMoreMenu.js';
import { initSidebarContentMode } from '../app_front/features/sidebar/sidebarContentMode.js';
import { setSharedSpaNavigation } from '../app_front/app/appShell/spaNavigationBridge.js';

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    dump: () => Object.fromEntries(map.entries()),
  };
}

function makeFakeDropdown(doc) {
  const el = doc.createElement('div');
  let open = false;
  el.isOpen = () => open;
  el.show = async () => {
    open = true;
    el.dispatchEvent(new doc.defaultView.CustomEvent('cr-menu-open'));
  };
  el.close = () => {
    open = false;
    el.dispatchEvent(new doc.defaultView.CustomEvent('cr-menu-close'));
  };
  return el;
}

test('normalizePinnedTabs / readPinnedTabs / writePinnedTabs sanitize persisted ids', () => {
  const storage = createMemoryStorage();
  assert.deepEqual(normalizePinnedTabs(['devices', 'unknown', 'tasks', 'devices']), ['tasks', 'devices']);
  assert.deepEqual(readPinnedTabs(storage), []);
  writePinnedTabs(['devices', 'bogus'], storage);
  assert.deepEqual(readPinnedTabs(storage), ['devices']);
  storage.setItem(PINNED_TABS_STORAGE_KEY, '{not-json');
  assert.deepEqual(readPinnedTabs(storage), []);
});

test('More menu lists tasks and devices, tracks active state, and persists pinned tabs', async () => {
  const win = createWindow(`
    <div class="tabs">
      <button type="button" class="tab active" data-panel="chat">Chat</button>
      <button type="button" class="tab" data-panel="terminal">Terminal</button>
      <button type="button" class="tab" data-panel="git">Git</button>
      <button type="button" class="tab" data-panel="browser">Browser</button>
      <button type="button" class="tab" data-panel="apps">Apps</button>
      <button type="button" id="tabs-more-btn" class="tabs-more-btn" aria-expanded="false"></button>
    </div>
  `);
  const storage = createMemoryStorage();
  const selected = [];
  let createdMenu = null;
  const more = createTabsMoreMenu({
    isPanelAllowed: () => true,
    onSelectPanel: (panelId) => selected.push(panelId),
    storage,
    documentRef: win.document,
    windowRef: win,
    createMenu: () => {
      createdMenu = makeFakeDropdown(win.document);
      return createdMenu;
    },
  });

  more.init();
  const moreBtn = win.document.getElementById('tabs-more-btn');
  assert.equal(TABS_MORE_ITEMS.map((item) => item.panel).join(','), 'tasks,scheduled,devices,desktop');
  assert.equal(win.document.querySelectorAll('.tabs .tab').length, 5);
  assert.equal(moreBtn.hidden, false);

  // Activating an unpinned overflow panel marks #tabs-more-btn active.
  more.syncActivePanel('tasks');
  assert.equal(moreBtn.classList.contains('active'), true);
  assert.equal(moreBtn.getAttribute('data-active-panel'), 'tasks');

  // Opening the menu populates items and updates aria-expanded.
  moreBtn.click();
  await Promise.resolve();
  assert.ok(createdMenu);
  assert.equal(moreBtn.getAttribute('aria-expanded'), 'true');
  const optionItems = createdMenu.items.filter((item) => item.kind === 'option');
  assert.deepEqual(optionItems.map((item) => item.value), ['tasks', 'scheduled', 'devices', 'desktop']);
  assert.equal(optionItems[0].selected, true);
  assert.equal(optionItems[0].trailingCheckbox.checked, false);

  // Selecting an item navigates to that panel.
  createdMenu.dispatchEvent(new win.CustomEvent('cr-menu-select', { detail: { value: 'devices' } }));
  assert.deepEqual(selected, ['devices']);

  // Pinning tasks persists to localStorage, inserts the pinned tab before #tabs-more-btn,
  // and moves the active highlight from #tabs-more-btn to the pinned tab.
  createdMenu.dispatchEvent(new win.CustomEvent('cr-menu-toggle', { detail: { value: 'tasks', checked: true } }));
  assert.deepEqual(readPinnedTabs(storage), ['tasks']);
  const pinnedBtn = win.document.querySelector('.tabs .tab[data-panel="tasks"][data-pinned-tab="true"]');
  assert.ok(pinnedBtn);
  assert.equal(pinnedBtn.nextElementSibling, moreBtn);
  assert.equal(pinnedBtn.classList.contains('active'), true);
  assert.equal(moreBtn.classList.contains('active'), false);

  // Clicking the pinned tab navigates directly.
  pinnedBtn.click();
  assert.deepEqual(selected, ['devices', 'tasks']);

  // Unpinning removes the button and restores active state on #tabs-more-btn.
  more.setPinned('tasks', false);
  assert.equal(Boolean(win.document.querySelector('.tabs .tab[data-panel="tasks"]')), false);
  assert.equal(moreBtn.classList.contains('active'), true);
  assert.deepEqual(readPinnedTabs(storage), []);

  // Switching to a fixed tab clears #tabs-more-btn active state.
  more.syncActivePanel('chat');
  assert.equal(moreBtn.classList.contains('active'), false);
});

test('More menu hides #tabs-more-btn when no overflow panels are allowed (e.g. embed mode)', () => {
  const win = createWindow(`
    <div class="tabs">
      <button type="button" class="tab active" data-panel="chat">Chat</button>
      <button type="button" id="tabs-more-btn" class="tabs-more-btn"></button>
    </div>
  `);
  const storage = createMemoryStorage({ [PINNED_TABS_STORAGE_KEY]: JSON.stringify(['tasks', 'devices']) });
  const more = createTabsMoreMenu({
    isPanelAllowed: (panel) => panel === 'chat',
    storage,
    documentRef: win.document,
    windowRef: win,
  });
  more.init();
  assert.equal(win.document.getElementById('tabs-more-btn').hidden, true);
  assert.equal(win.document.querySelectorAll('.tabs .tab[data-pinned-tab="true"]').length, 0);
});

test('Todo sidebar switcher toggles between Tasks and Development plans and syncs with /plans', () => {
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const previousCustomEvent = globalThis.CustomEvent;
  const previousLocalStorage = globalThis.localStorage;
  const previousMutationObserver = globalThis.MutationObserver;
  const win = createWindow(`
    <aside id="app-sidebar">
      <div id="sidebar-content-modes"></div>
      <div id="sidebar-search-row" hidden></div>
      <input id="sidebar-search" />
      <button id="sidebar-search-btn"></button>
      <button id="sidebar-docs-refresh"></button>
      <div id="sidebar-todo-body" hidden>
        <div id="todo-subview-switch"></div>
      </div>
      <div id="sidebar-files-body" hidden></div>
      <div id="sidebar-docs-body" hidden></div>
    </aside>
    <div id="plans-panel" class="panel"></div>
  `);
  win.document.body.dataset = {};
  globalThis.window = win;
  globalThis.document = win.document;
  globalThis.CustomEvent = win.CustomEvent;
  globalThis.localStorage = createMemoryStorage();
  globalThis.MutationObserver = class FakeMutationObserver {
    observe() {}
    disconnect() {}
  };
  const navigated = [];
  let sidebarClosed = 0;
  let sidebarOpened = 0;
  win.matchMedia = () => ({ matches: true });
  setSharedSpaNavigation({
    navigate: async (intent, options) => {
      navigated.push({ intent, options });
      if (intent.panel === 'plans') {
        win.document.getElementById('plans-panel').classList.add('active');
      } else {
        win.document.getElementById('plans-panel').classList.remove('active');
      }
    },
  });
  try {
    initSidebarContentMode({
      refreshLayout: () => {},
      getSearchQuery: () => '',
      open: () => { sidebarOpened += 1; },
      close: () => { sidebarClosed += 1; },
    });

    const subviewSwitch = win.document.getElementById('todo-subview-switch');
    // Deep link to /plans syncs sidebar to todo mode and plans subview.
    win.dispatchEvent(new win.CustomEvent('cr-sidebar-content-sync', { detail: { mode: 'todo', subview: 'plans' } }));
    assert.equal(win.document.body.dataset.sidebarContent, 'todo');
    assert.equal(subviewSwitch.value, 'plans');

    // Leaving plans resets switcher back to tasks without changing sidebar mode.
    win.dispatchEvent(new win.CustomEvent('cr-todo-subview-sync', { detail: { subview: 'tasks' } }));
    assert.equal(subviewSwitch.value, 'tasks');

    // User clicks Development plans in Todo sidebar -> navigates to plans and closes mobile drawer.
    subviewSwitch.dispatchEvent(new win.CustomEvent('cr-segmented-change', { detail: { value: 'plans' } }));
    assert.equal(navigated.at(-1).intent.panel, 'plans');
    assert.equal(sidebarClosed, 1);

    // User switches back to Tasks while plans-panel is active -> navigates to todo.
    subviewSwitch.dispatchEvent(new win.CustomEvent('cr-segmented-change', { detail: { value: 'tasks' } }));
    assert.equal(navigated.at(-1).intent.panel, 'todo');

    // Direct cr-todo-browse resets subview to tasks and opens sidebar.
    win.dispatchEvent(new win.CustomEvent('cr-todo-browse'));
    assert.equal(subviewSwitch.value, 'tasks');
    assert.equal(sidebarOpened, 1);
  } finally {
    setSharedSpaNavigation(null);
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (previousCustomEvent === undefined) delete globalThis.CustomEvent;
    else globalThis.CustomEvent = previousCustomEvent;
    if (previousLocalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previousLocalStorage;
    if (previousMutationObserver === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = previousMutationObserver;
  }
});
