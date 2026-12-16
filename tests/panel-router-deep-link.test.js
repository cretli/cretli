import assert from 'node:assert/strict';
import test from 'node:test';

const originalWindow = globalThis.window;

test('Todo remains routable but opens in the sidebar without replacing the main panel', async () => {
  const { createPanelRouter } = await import('../app_front/app/appShell/panelRouter.js');
  const { MAIN_PANELS, RESTORABLE_PANELS } = await import('../app_front/app/appShell/panelRegistry.js');
  assert.equal(MAIN_PANELS.includes('todo'), false);
  assert.equal(RESTORABLE_PANELS.includes('todo'), true);
  const originalDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const events = [];
  const activePanels = [];
  let todoActive = false;
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  globalThis.document = {
    querySelector: () => ({ id: 'chat-panel' }),
    getElementById: (id) => id === 'todo-panel' ? { classList: { add: () => { todoActive = true; } } } : null,
  };
  try {
    const router = createPanelRouter({ appModes: { main: { allowedPanels: RESTORABLE_PANELS } }, setActivePanel: (id) => activePanels.push(id) });
    router.showPanel('todo');
    assert.deepEqual(activePanels, []);
    assert.equal(todoActive, true);
    assert.deepEqual(events, ['cr-todo-browse']);
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = previousWindow;
  }
});

function setLocation(pathname, search) {
  globalThis.window = { location: { pathname, search } };
}

function setLocationSearch(search) {
  setLocation('/', search);
}

test.after(() => {
  globalThis.window = originalWindow;
});

test('readRequestedPanel / readRequestedChatId parse PWA and push deep links', async () => {
  setLocationSearch('?source=pwa&panel=chat&chat=abc-123');
  const { readRequestedPanel, readRequestedChatId } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  assert.equal(readRequestedPanel(), 'chat');
  assert.equal(readRequestedChatId(), 'abc-123');
});

test('deep-link readers return empty strings when parameters are absent', async () => {
  const { readRequestedPanel, readRequestedChatId } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  setLocationSearch('');
  assert.equal(readRequestedPanel(), '');
  assert.equal(readRequestedChatId(), '');
  setLocationSearch('?source=pwa');
  assert.equal(readRequestedPanel(), '');
});

test('an explicit panel in the URL wins over the panel stored in localStorage', async () => {
  setLocationSearch('?panel=terminal');
  const storage = new Map([['cretli-last-panel', 'chat']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter } = await import('../app_front/app/appShell/panelRouter.js');
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'terminal'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'terminal'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'terminal');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('a bare / path keeps the last panel from localStorage', async () => {
  setLocation('/', '');
  const storage = new Map([['cretli-last-panel', 'tasks']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'tasks'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'tasks'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'tasks');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('an explicit pathname wins over the panel stored in localStorage', async () => {
  setLocation('/settings/workspace', '');
  const storage = new Map([['cretli-last-panel', 'chat']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'settings'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'settings'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'settings');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('pathname /widget opens settings', async () => {
  setLocation('/widget', '');
  const storage = new Map([['cretli-last-panel', 'chat']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'settings'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'settings'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'settings');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('last-panel widget remaps to settings and stores the widgets tab', async () => {
  setLocation('/', '');
  const storage = new Map([['cretli-last-panel', 'widget']]);
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter, readRequestedSettingsTab } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'settings'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'settings'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'settings');
  assert.equal(readRequestedSettingsTab(), 'widgets');
  assert.equal(storage.get('cretli-settings-tab'), 'widgets');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('query panel=widget remaps to settings', async () => {
  setLocation('/', '?panel=widget');
  const storage = new Map();
  globalThis.localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  globalThis.document = { querySelector: () => null };
  const { createPanelRouter, readRequestedSettingsTab } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  const router = createPanelRouter({
    appModes: { main: { allowedPanels: ['chat', 'settings'], defaultPanel: 'chat' } },
  });
  const actual = router.resolveInitialPanel({
    allowedPanels: ['chat', 'settings'],
    defaultPanel: 'chat',
  });
  assert.equal(actual, 'settings');
  assert.equal(readRequestedSettingsTab(), 'widgets');
  delete globalThis.localStorage;
  delete globalThis.document;
});

test('replaceLocationView routes through SPA navigation with replace history', async () => {
  const intents = [];
  setLocation('/', '?source=pwa&panel=chat&tab=harness&chat=abc');
  const bridge = await import('../app_front/app/appShell/spaNavigationBridge.js');
  bridge.setSharedSpaNavigation({
    navigate(intent, options) {
      intents.push({ intent, options });
      return Promise.resolve();
    },
  });
  const { replaceLocationView } = await import(
    '../app_front/app/appShell/panelRouter.js'
  );
  replaceLocationView('settings', 'workspace');
  assert.equal(intents.length, 1);
  assert.equal(intents[0].intent.panel, 'settings');
  assert.equal(intents[0].intent.settingsTab, 'workspace');
  assert.equal(intents[0].options.history, 'replace');
  assert.equal(intents[0].options.explicit, false);
  bridge.setSharedSpaNavigation(null);
});

test('.tabs keeps only the 5 core workspace tabs plus the More menu while secondary panels stay mounted', async () => {
  const { readFileSync } = await import('node:fs');
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const tabsBar = html.split('<div class="tabs">')[1].split('</div>')[0];
  const dataPanels = [...tabsBar.matchAll(/data-panel="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(dataPanels, ['chat', 'terminal', 'git', 'browser', 'apps']);
  for (const [panel, key] of Object.entries({ chat: 'tabs.chat', terminal: 'tabs.terminal', git: 'tabs.git', browser: 'tabs.browser', apps: 'tabs.apps' })) {
    assert.match(tabsBar, new RegExp(`data-panel="${panel}"[^>]*data-i18n="${key}"`), `${panel} label uses i18n`);
  }
  assert.match(tabsBar, /id="tabs-more-btn"/);
  for (const panel of ['decisions', 'files', 'docs', 'plans', 'tasks', 'devices', 'logs', 'instances', 'fleet', 'projects', 'tests']) {
    assert.doesNotMatch(tabsBar, new RegExp(`data-panel="${panel}"`), `${panel} must not be fixed in .tabs`);
    assert.match(html, new RegExp(`id="${panel}-panel"`), `${panel} panel container stays mounted`);
  }
  assert.doesNotMatch(tabsBar, /data-panel="github"/);
  assert.match(html, /id="header-decisions-btn"/);
  const sidebarModes = html.split('id="sidebar-content-modes"')[1].split('</cr-segmented-control>')[0];
  assert.match(sidebarModes, /data-sidebar-content="files"/);
  assert.match(sidebarModes, /data-sidebar-content="docs"/);
  assert.match(sidebarModes, /data-sidebar-content="todo"/);
  assert.match(html, /id="todo-subview-switch"[\s\S]*data-todo-subview="tasks"[\s\S]*data-todo-subview="plans"/);
});

test('showPanel activates decisions, files and docs without .tab buttons and syncs header, sidebar and lastMainPanel', async () => {
  const { createPanelRouter } = await import('../app_front/app/appShell/panelRouter.js');
  const { MAIN_PANELS, RESTORABLE_PANELS, setLastMainPanel, getLastMainPanel } = await import('../app_front/app/appShell/panelRegistry.js');
  const originalDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousCustomEvent = globalThis.CustomEvent;
  const previousRaf = globalThis.requestAnimationFrame;
  const dispatched = [];
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (cls) => set.add(cls),
      remove: (cls) => set.delete(cls),
      toggle: (cls, force) => (force ? set.add(cls) : set.delete(cls)),
      contains: (cls) => set.has(cls),
    };
  };
  const chatTab = { classList: makeClassList(), dataset: { panel: 'chat' } };
  chatTab.classList.add('active');
  const decisionsBtnAttrs = new Map();
  const decisionsBtn = {
    classList: makeClassList(),
    setAttribute: (k, v) => decisionsBtnAttrs.set(k, v),
  };
  const panels = new Map(
    ['chat', 'decisions', 'files', 'docs'].map((id) => [`${id}-panel`, { id: `${id}-panel`, classList: makeClassList(), querySelector: () => null }]),
  );
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.window = {
    location: { pathname: '/', search: '' },
    dispatchEvent: (event) => dispatched.push({ type: event.type, detail: event.detail }),
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.document = {
    querySelectorAll: (selector) => {
      if (selector === '.panel') return [...panels.values()];
      if (selector === '.tabs button') return [chatTab];
      return [];
    },
    querySelector: (selector) => (selector === '.tab[data-panel="chat"]' ? chatTab : null),
    getElementById: (id) => {
      if (id === 'header-decisions-btn') return decisionsBtn;
      return panels.get(id) || null;
    },
  };
  try {
    setLastMainPanel('chat');
    const refreshed = [];
    const router = createPanelRouter({
      appModes: { main: { allowedPanels: RESTORABLE_PANELS } },
      mainPanels: MAIN_PANELS,
      setLastMainPanel,
      ensurePanelReady: () => Promise.resolve(),
      refreshFilesPanel: () => refreshed.push('files'),
      refreshDecisionsPanel: () => refreshed.push('decisions'),
      refreshDocsPanel: () => refreshed.push('docs'),
    });

    router.showPanel('decisions');
    assert.equal(panels.get('decisions-panel').classList.contains('active'), true);
    assert.equal(chatTab.classList.contains('active'), false);
    assert.equal(decisionsBtn.classList.contains('active'), true);
    assert.equal(decisionsBtnAttrs.get('aria-pressed'), 'true');
    assert.equal(getLastMainPanel(), 'decisions');

    router.showPanel('files');
    await Promise.resolve();
    assert.equal(panels.get('files-panel').classList.contains('active'), true);
    assert.equal(decisionsBtn.classList.contains('active'), false);
    assert.equal(decisionsBtnAttrs.get('aria-pressed'), 'false');
    assert.equal(getLastMainPanel(), 'files');
    assert.deepEqual(dispatched.at(-1), { type: 'cr-sidebar-content-sync', detail: { mode: 'files' } });

    router.showPanel('docs');
    assert.equal(panels.get('docs-panel').classList.contains('active'), true);
    assert.equal(getLastMainPanel(), 'docs');
    assert.deepEqual(dispatched.at(-1), { type: 'cr-sidebar-content-sync', detail: { mode: 'docs' } });
    assert.deepEqual(refreshed, ['decisions', 'files', 'docs']);
  } finally {
    setLastMainPanel('chat');
    globalThis.document = originalDocument;
    globalThis.window = previousWindow;
    globalThis.CustomEvent = previousCustomEvent;
    globalThis.requestAnimationFrame = previousRaf;
  }
});

test('showPanel routes github to git subview, syncs plans with Todo sidebar, and keeps direct ops panels working', async () => {
  const { createPanelRouter } = await import('../app_front/app/appShell/panelRouter.js');
  const { MAIN_PANELS, RESTORABLE_PANELS, setLastMainPanel, getLastMainPanel } = await import('../app_front/app/appShell/panelRegistry.js');
  const originalDocument = globalThis.document;
  const previousWindow = globalThis.window;
  const previousCustomEvent = globalThis.CustomEvent;
  const previousRaf = globalThis.requestAnimationFrame;
  const dispatched = [];
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (cls) => set.add(cls),
      remove: (cls) => set.delete(cls),
      toggle: (cls, force) => (force ? set.add(cls) : set.delete(cls)),
      contains: (cls) => set.has(cls),
    };
  };
  const tabs = new Map(
    ['chat', 'terminal', 'git', 'browser', 'apps'].map((id) => [id, { classList: makeClassList(), dataset: { panel: id } }]),
  );
  const panels = new Map(
    ['chat', 'terminal', 'git', 'plans', 'logs', 'instances', 'fleet', 'projects', 'tasks', 'devices', 'tests', 'todo'].map((id) => [
      `${id}-panel`,
      { id: `${id}-panel`, classList: makeClassList(), querySelector: () => null },
    ]),
  );
  globalThis.CustomEvent = class FakeCustomEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.detail = init.detail;
    }
  };
  globalThis.window = {
    location: { pathname: '/', search: '?debug-status=1' },
    dispatchEvent: (event) => dispatched.push({ type: event.type, detail: event.detail }),
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.document = {
    querySelectorAll: (selector) => {
      if (selector === '.panel') return [...panels.values()];
      if (selector === '.tabs button') return [...tabs.values()];
      return [];
    },
    querySelector: (selector) => {
      if (selector === '.panel.active') {
        return [...panels.values()].find((p) => p.classList.contains('active')) || null;
      }
      const tabMatch = /^\.tab\[data-panel="(\w+)"\]$/.exec(selector);
      return tabMatch ? (tabs.get(tabMatch[1]) || null) : null;
    },
    getElementById: (id) => panels.get(id) || null,
  };
  try {
    setLastMainPanel('chat');
    const gitSubviews = [];
    const refreshed = [];
    const router = createPanelRouter({
      appModes: { main: { allowedPanels: RESTORABLE_PANELS } },
      mainPanels: MAIN_PANELS,
      setLastMainPanel,
      ensurePanelReady: () => Promise.resolve(),
      refreshGitInfo: () => refreshed.push('git'),
      refreshGithubVisibility: () => refreshed.push('github-visibility'),
      applyGitSubview: (subview) => gitSubviews.push(subview),
      refreshInitiativesPanel: () => refreshed.push('plans'),
      refreshTasksList: () => refreshed.push('tasks'),
      refreshDevicesPanel: () => refreshed.push('devices'),
      refreshInstancesPanel: () => refreshed.push('instances'),
    });

    router.showPanel('terminal');
    assert.equal(panels.get('terminal-panel').classList.contains('active'), true);

    router.showPanel('plans');
    assert.equal(panels.get('plans-panel').classList.contains('active'), true);
    assert.equal(getLastMainPanel(), 'plans');
    assert.deepEqual(dispatched.at(-1), { type: 'cr-sidebar-content-sync', detail: { mode: 'todo', subview: 'plans' } });
    assert.ok(refreshed.includes('plans'));

    // Switching back to Todo from Plans leaves Plans and restores the last non-plans panel (terminal).
    router.showPanel('todo');
    assert.equal(panels.get('plans-panel').classList.contains('active'), false);
    assert.equal(panels.get('terminal-panel').classList.contains('active'), true);
    assert.equal(panels.get('todo-panel').classList.contains('active'), true);
    assert.deepEqual(dispatched.slice(-2), [
      { type: 'cr-todo-subview-sync', detail: { subview: 'tasks' } },
      { type: 'cr-todo-browse', detail: undefined },
    ]);

    // Direct github panel request activates Git + github subview.
    router.showPanel('github');
    await Promise.resolve();
    assert.equal(panels.get('git-panel').classList.contains('active'), true);
    assert.equal(tabs.get('git').classList.contains('active'), true);
    assert.deepEqual(gitSubviews, ['github']);
    assert.ok(refreshed.includes('git'));
    assert.ok(refreshed.includes('github-visibility'));

    // Direct routes for secondary/ops panels still activate their DOM panels.
    for (const panelId of ['logs', 'instances', 'fleet', 'projects', 'tasks', 'devices', 'tests']) {
      router.showPanel(panelId);
      assert.equal(panels.get(`${panelId}-panel`).classList.contains('active'), true, `${panelId}-panel activates`);
    }
  } finally {
    setLastMainPanel('chat');
    globalThis.document = originalDocument;
    globalThis.window = previousWindow;
    globalThis.CustomEvent = previousCustomEvent;
    globalThis.requestAnimationFrame = previousRaf;
  }
});
