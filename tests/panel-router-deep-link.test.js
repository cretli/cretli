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
