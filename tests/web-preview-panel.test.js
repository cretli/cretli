import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebPreviewPanel } from '../app_front/features/browser/services/webPreviewPanel.js';
import { createCloseBrowserTab } from '../app_front/features/browser/services/closeBrowserTab.js';

test('Browser Web preview opens in a new tab and releases exactly its lease on tab close', async () => {
  const state = { initDone: true, sessionId: '', tabId: '' };
  const calls = [];
  const events = [];
  const web = createWebPreviewPanel({
    state,
    createSession: async () => { state.sessionId = 'session-1'; },
    createTab: async () => { state.tabId = 'tab-1'; return 'tab-1'; },
    navigate: async (url) => { calls.push(['navigate', url]); return true; },
    setStatus: (...args) => calls.push(['status', ...args]),
    request: async (url, init) => { calls.push(['release', url, init.method]); return { ok: true }; },
    dispatch: (leaseId) => events.push(leaseId),
  });
  await web.open('http://127.0.0.1:5000/cart', 'lease-1');
  const closeTab = createCloseBrowserTab({
    state, api: async (url, init) => { calls.push(['close', url, init.method]); },
    resetScrollInputCoalesce: () => calls.push(['reset']),
    releaseLease: web.releaseTab,
    reloadTabs: async () => calls.push(['reload']),
    setStatus: (...args) => calls.push(['status', ...args]),
  });
  await closeTab('tab-1');
  assert.deepEqual(calls, [
    ['navigate', 'http://127.0.0.1:5000/cart'], ['release', '/api/web/previews/lease-1/binding', 'POST'], ['reset'],
    ['close', '/sessions/session-1/tabs/tab-1', 'DELETE'],
    ['release', '/api/web/previews/lease-1', 'DELETE'], ['reload'],
  ]);
  assert.deepEqual(events, ['lease-1']);
  assert.equal(state.tabId, '');
  await web.releaseAll();
  assert.equal(events.length, 1);
});

test('failed release stays retryable after closing the Browser session', async () => {
  const state = { initDone: true, sessionId: 'session-2', tabId: '' };
  let allowed = false;
  const events = [];
  const errors = [];
  const web = createWebPreviewPanel({
    state, createSession: async () => {}, createTab: async () => { state.tabId = 'tab-2'; return 'tab-2'; },
    navigate: async () => true,
    setStatus: (...args) => errors.push(args),
    request: async (url) => url.endsWith('/binding') ? { ok: true } : ({ ok: allowed, status: allowed ? 200 : 403 }),
    dispatch: (leaseId) => events.push(leaseId),
  });
  await web.open('http://127.0.0.1:5001/', 'lease-2');
  await web.releaseAll();
  assert.equal(events.length, 0);
  assert.equal(errors.length, 1);
  allowed = true;
  await web.releaseAll();
  assert.deepEqual(events, ['lease-2']);
  await web.releaseAll();
  assert.deepEqual(events, ['lease-2']);
});

test('R1A1-F3: production tab-limit failure never navigates the old tab or overwrites its lease', async () => {
  const { createBrowserTab } = await import('../app_front/features/browser/services/createBrowserTab.js');
  const state = { initDone: true, sessionId: 'A', tabId: 'existing' };
  const calls = [];
  let limited = false;
  const createTab = createBrowserTab({ state,
    api: async () => { if (limited) throw new Error('max-tabs-per-session'); return { tab: { browserTabId: 'preview' } }; },
    resetScrollInputCoalesce: () => {}, reloadTabs: async () => {}, setStatus: () => {},
  });
  const web = createWebPreviewPanel({ state, createSession: async () => {}, createTab,
    navigate: async url => { calls.push(['navigate', url]); return true; }, setStatus: () => {},
    request: async (url, init) => { calls.push([init.method, url]); return { ok: true }; }, dispatch: () => {},
  });
  await web.open('http://localhost/one', 'lease-one');
  limited = true;
  await assert.rejects(web.open('http://localhost/two', 'lease-two'), /browser-tab-unavailable/);
  assert.equal(state.tabId, 'preview');
  assert.equal(calls.filter(([kind]) => kind === 'navigate').length, 1);
  assert.equal(calls.filter(([kind]) => kind === 'POST').length, 1);
  await web.releaseTab('preview');
  assert.deepEqual(calls.at(-1), ['DELETE', '/api/web/previews/lease-one']);
});

test('R1A1-F4/F5: session A release keeps session B heartbeat; missing remote tab stops renewing and clears timer', async () => {
  const state = { initDone: true, sessionId: 'A', tabId: '' };
  const calls = []; const events = []; const timers = new Set();
  let missing = false;
  const web = createWebPreviewPanel({ state, createSession: async () => {},
    createTab: async () => { state.tabId = 'same-tab-id'; return state.tabId; }, navigate: async () => true,
    setStatus: () => {}, dispatch: id => events.push(id),
    setIntervalFn: fn => { timers.add(fn); return fn; }, clearIntervalFn: fn => timers.delete(fn),
    request: async (url, init = {}) => { calls.push([init.method || 'GET', url]); return { ok: !missing, status: missing ? 404 : 200 }; },
  });
  await web.open('http://localhost/a', 'lease-a');
  state.sessionId = 'B';
  await web.open('http://localhost/b', 'lease-b');
  assert.equal(timers.size, 1);
  await web.releaseSession('A');
  assert.deepEqual(events, ['lease-a']);
  assert.equal(timers.size, 1);
  await web.heartbeat();
  assert.deepEqual(calls.at(-1), ['GET', '/api/web/previews/lease-b']);
  assert.equal(calls.some(([method, url]) => method === 'DELETE' && url.endsWith('lease-b')), false);
  missing = true; await web.heartbeat();
  assert.deepEqual(events, ['lease-a', 'lease-b']);
  assert.equal(timers.size, 0);
  web.dispose();
});

test('R1A1-F5: switching sessions while tab close is in flight releases only the captured session', async () => {
  const state = { sessionId: 'A', tabId: 'same-tab-id' };
  const released = [];
  const closeTab = createCloseBrowserTab({ state,
    api: async () => { state.sessionId = 'B'; },
    resetScrollInputCoalesce: () => {}, releaseLease: async (...args) => released.push(args),
    reloadTabs: async () => {}, setStatus: () => {},
  });
  await closeTab('same-tab-id');
  assert.deepEqual(released, [['same-tab-id', 'A']]);
  assert.equal(state.tabId, 'same-tab-id');
});
