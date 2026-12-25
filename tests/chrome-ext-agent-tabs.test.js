// Worker and registry tests for agent-owned tabs: open_url tracking, child tabs
// via chrome.tabs.onCreated(openerTabId), chrome.storage.session persistence
// across service-worker restarts, foreign tab rejection (E_NO_TAB), missing host
// permission scrubbing, reused tab-id protection, and concurrency races.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { paintAgentCursor } from '../extensions/cretli-chrome/agent-cursor.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';

const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createFakeBrowser({
  sessionData = {},
  localData = { installId: 'inst-1', token: 'tok-1' },
  grantedOrigins = ['https://shop.example.com/*'],
  initialTabs = [],
  nextTabId = 100,
  slowSessionGet = null,
  onTabsGet = null,
  onTabsCreate = null,
  captureBlobSizes = [4],
  captureError = null,
  onCapture = null,
  now = () => Date.now(),
} = {}) {
  const tabs = new Map();
  for (const t of initialTabs) tabs.set(t.id, { ...t });
  let idSeq = nextTabId;
  let fakeNow = Date.now();
  let browser;
  const listeners = {
    created: new Set(),
    removed: new Set(),
    replaced: new Set(),
    updated: new Set(),
    activated: new Set(),
    action: new Set(),
    command: new Set(),
  };
  const calls = {
    tabsGet: [],
    tabsCreate: [],
    tabsUpdate: [],
    tabsRemove: [],
    windowsUpdate: [],
    captures: [],
    captureOptions: [],
    canvasSizes: [],
  };
  const granted = new Set(grantedOrigins);

  function cloneTabForAccess(tab) {
    if (!tab) return null;
    if (tab.omitUrlTitle) {
      const { url: _u, title: _t, omitUrlTitle: _o, ...rest } = tab;
      return { ...rest };
    }
    const { omitUrlTitle: _o, ...rest } = tab;
    return { ...rest };
  }

  function makeChrome() {
    return {
      storage: {
        local: {
          get: async (keys) => {
            if (typeof keys === 'string') return { [keys]: localData[keys] };
            return { ...localData };
          },
          set: async (values) => { Object.assign(localData, values); },
          remove: async (keys) => {
            for (const key of (Array.isArray(keys) ? keys : [keys])) delete localData[key];
          },
        },
        session: {
          get: async (keys) => {
            if (slowSessionGet) await slowSessionGet();
            if (typeof keys === 'string') {
              return Object.prototype.hasOwnProperty.call(sessionData, keys)
                ? { [keys]: structuredClone(sessionData[keys]) }
                : {};
            }
            return structuredClone(sessionData);
          },
          set: async (values) => {
            for (const [k, v] of Object.entries(values)) sessionData[k] = structuredClone(v);
          },
          remove: async (keys) => {
            for (const key of (Array.isArray(keys) ? keys : [keys])) delete sessionData[key];
          },
        },
      },
      permissions: {
        contains: async ({ origins }) => origins.every((o) => granted.has(o)),
        getAll: async () => ({ origins: [...granted] }),
      },
      windows: {
        update: async (windowId, info) => {
          calls.windowsUpdate.push({ windowId, info: { ...info } });
          return { id: windowId, focused: info.focused === true };
        },
      },
      tabs: {
        get: async (tabId) => {
          calls.tabsGet.push(tabId);
          if (onTabsGet) await onTabsGet(tabId);
          const tab = tabs.get(tabId);
          if (!tab) throw new Error(`No tab with id: ${tabId}`);
          return cloneTabForAccess(tab);
        },
        query: async (filter = {}) => [...tabs.values()].filter((tab) => tab.active && (filter.windowId === undefined || tab.windowId === filter.windowId)),
        captureVisibleTab: async (windowId, opts) => {
          calls.captures.push({ windowId, opts });
          if (onCapture) await onCapture({ windowId, opts, tabs });
          if (captureError) throw captureError;
          return 'data:image/jpeg;base64,/9j/AAE=';
        },
        create: async ({ url, active = false }) => {
          const id = idSeq++;
          const tab = { id, windowId: 1, url, title: `Page ${id}`, active, status: 'complete' };
          calls.tabsCreate.push({ id, url, active });
          tabs.set(id, tab);
          if (onTabsCreate) {
            return onTabsCreate(tab, {
              emitCreated: (t = tab) => {
                tabs.set(t.id, { ...t });
                const emitted = cloneTabForAccess(t);
                for (const fn of listeners.created) fn(emitted);
              },
              clone: (t = tab) => cloneTabForAccess(t),
            });
          }
          const emitted = cloneTabForAccess(tab);
          for (const fn of listeners.created) fn(emitted);
          return cloneTabForAccess(tab);
        },
        update: async (tabId, props) => {
          calls.tabsUpdate.push({ tabId, props: { ...props } });
          const tab = tabs.get(tabId);
          if (!tab) throw new Error(`No tab with id: ${tabId}`);
          if (props.active === true) {
            for (const other of tabs.values()) {
              if (other.windowId === tab.windowId) other.active = other.id === tabId;
            }
          }
          if (props.url) tab.url = props.url;
          return cloneTabForAccess(tab);
        },
        remove: async (tabId) => {
          calls.tabsRemove.push(tabId);
          if (!tabs.has(tabId)) throw new Error(`No tab with id: ${tabId}`);
          tabs.delete(tabId);
          for (const fn of listeners.removed) fn(tabId);
        },
        onCreated: {
          addListener(fn) { listeners.created.add(fn); },
          removeListener(fn) { listeners.created.delete(fn); },
        },
        onRemoved: {
          addListener(fn) { listeners.removed.add(fn); },
          removeListener(fn) { listeners.removed.delete(fn); },
        },
        onReplaced: {
          addListener(fn) { listeners.replaced.add(fn); },
          removeListener(fn) { listeners.replaced.delete(fn); },
        },
        onUpdated: {
          addListener(fn) { listeners.updated.add(fn); },
          removeListener(fn) { listeners.updated.delete(fn); },
        },
        onActivated: { addListener(fn) { listeners.activated.add(fn); } },
      },
      scripting: {
        executeScript: async (details) => {
          const documentId = `doc-${details.target.tabId}`;
          if (details.func?.name === 'readDocumentUrl') return [{ result: tabs.get(details.target.tabId).url, documentId }];
          assert.deepEqual([...details.target.documentIds], [documentId]);
          return [{ result: {}, documentId }];
        },
      },
      runtime: {
        id: 'a'.repeat(32),
        getManifest: () => ({ version: '0.2.11' }),
        getURL: path => 'chrome-extension://test/' + path,
        sendMessage: async () => {},
        onMessage: { addListener(fn) { listeners.runtimeMessage = fn; } },
        onStartup: { addListener() {} },
        onInstalled: { addListener() {} },
      },
      action: { onClicked: { addListener(fn) { listeners.action.add(fn); } } },
      commands: { onCommand: { addListener(fn) { listeners.command.add(fn); } } },
      alarms: { create() {}, onAlarm: { addListener() {} } },
    };
  }

  async function spawnWorker({ allowed = ['shop.example.com'], interact = [] } = {}) {
    const sent = [];
    let socket;
    let runtimeMessage;
    const chrome = makeChrome();
    chrome.runtime.onMessage = { addListener(fn) { const prior = listeners.runtimeMessage; runtimeMessage = fn; listeners.runtimeMessage = (message, sender, reply) => { if (fn(message, sender, reply) !== true) prior?.(message, sender, reply); }; } };
    class Socket {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(payload) { sent.push(JSON.parse(payload)); }
      close() { this.readyState = 3; }
    }
    vm.runInNewContext(workerSource, {
      ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, paintAgentCursor, chrome,
      Date: { now: () => { fakeNow += 10; return fakeNow; } },
      createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '', paintGlow() {},
      WebSocket: Socket, URL, AbortController, DOMException, TextEncoder, Uint8Array,
      Blob,
      fetch: async () => ({ blob: async () => new Blob(['jpeg'], { type: 'image/jpeg' }) }),
      createImageBitmap: async () => ({ width: 100, height: 50, close() {} }),
      OffscreenCanvas: class { constructor(width, height) { this.width = width; this.height = height; } getContext() { return { drawImage() {} }; } async convertToBlob(options) { calls.captureOptions.push(options); calls.canvasSizes.push([this.width, this.height]); const size = captureBlobSizes.shift() ?? 4; return new Blob([new Uint8Array(size)], { type: 'image/jpeg' }); } },
      btoa: (value) => Buffer.from(value, 'binary').toString('base64'),
      setTimeout: () => 0, clearTimeout() {},
    });
    await tick();
    await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed, interact }) });
    let cmdSeq = 1;
    async function cmd(name, args = {}) {
      const id = `cmd-${cmdSeq++}`;
      const before = sent.length;
      await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id, name, args }) });
      for (let i = 0; i < 40; i += 1) {
        const reply = sent.slice(before).find((m) => m.type === 'result' && m.id === id);
        if (reply) return reply;
        await tick();
      }
      throw new Error(`Timed out waiting for result of ${name}`);
    }
    function stop() {
      for (const set of Object.values(listeners)) if (set instanceof Set) set.clear();
      socket.close();
    }
    async function kill() {
      return new Promise((resolve) => runtimeMessage({ type: messaging.COMMAND_TYPE, command: 'kill' }, {}, resolve));
    }
    return { cmd, stop, kill, sent, clickAction: (tabId) => [...listeners.action].forEach((fn) => fn({ id: tabId })), fireCommand: (name, tab) => [...listeners.command].forEach((fn) => fn(name, tab)), emitUrl: async (tabId, url) => { tabs.get(tabId).url = url; await Promise.all([...listeners.updated].map((fn) => fn(tabId, { url }, tabs.get(tabId)))); } };
  }

  browser = {
    tabs,
    calls,
    granted,
    sessionData,
    localData,
    spawnWorker,
    emitCreated(tab) {
      tabs.set(tab.id, { ...tab });
      const emitted = cloneTabForAccess(tab);
      for (const fn of listeners.created) fn(emitted);
    },
    emitRemoved(tabId) {
      tabs.delete(tabId);
      for (const fn of listeners.removed) fn(tabId);
    },
    async emitUrl(tabId, url) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      tab.url = url;
      for (const fn of listeners.updated) await fn(tabId, { url }, tab);
    },
    emitActivated(tabId) {
      const selected = tabs.get(tabId);
      if (!selected) return;
      for (const tab of tabs.values()) if (tab.windowId === selected.windowId) tab.active = tab.id === tabId;
      for (const fn of listeners.activated) fn({ tabId, windowId: selected.windowId });
    },
    async grantGesture(tabId) {
      await new Promise((resolve) => listeners.runtimeMessage?.({ type: messaging.COMMAND_TYPE, command: 'capture-gesture', tabId }, { id: 'a'.repeat(32), url: 'chrome-extension://test/popup.html' }, resolve));
    },
    emitReplaced(addedTabId, removedTabId) {
      const old = tabs.get(removedTabId);
      tabs.delete(removedTabId);
      if (old) tabs.set(addedTabId, { ...old, id: addedTabId });
      for (const fn of listeners.replaced) fn(addedTabId, removedTabId);
    },
  };
  return browser;
}

test('AC1: list_tabs includes open_url tab and openerTabId child tab, never user tabs', async () => {
  const browser = createFakeBrowser({
    initialTabs: [
      { id: 10, windowId: 1, url: 'https://bank.private.example/account', title: 'Private Bank', active: true, status: 'complete' },
      { id: 11, windowId: 1, url: 'https://shop.example.com/user-cart', title: 'User Cart', active: false, status: 'complete' },
    ],
  });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/invoices' });
    assert.equal(opened.ok, true);
    const rootId = opened.data.tabId;

    // Child tab opened from the agent's tab on an approved host.
    browser.emitCreated({
      id: 201, windowId: 1, openerTabId: rootId,
      url: 'https://shop.example.com/invoice/42', title: 'Invoice 42', active: false, status: 'complete',
    });
    // Grandchild tab opened from the child tab.
    browser.emitCreated({
      id: 202, windowId: 1, openerTabId: 201,
      url: 'https://shop.example.com/invoice/42/print', title: 'Print 42', active: false, status: 'complete',
    });
    // New user tab opened manually (no opener) and child of a user tab.
    browser.emitCreated({
      id: 301, windowId: 1,
      url: 'https://shop.example.com/user-opened', title: 'User Opened', active: false, status: 'complete',
    });
    browser.emitCreated({
      id: 302, windowId: 1, openerTabId: 11,
      url: 'https://shop.example.com/user-child', title: 'User Child', active: false, status: 'complete',
    });

    const listed = await w.cmd('list_tabs');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.data.tabs, [
      {
        tabId: rootId,
        url: 'https://shop.example.com/invoices',
        title: `Page ${rootId}`,
        active: false,
        openerTabId: null,
        host_permission: true,
      },
      {
        tabId: 201,
        url: 'https://shop.example.com/invoice/42',
        title: 'Invoice 42',
        active: false,
        openerTabId: rootId,
        host_permission: true,
      },
      {
        tabId: 202,
        url: 'https://shop.example.com/invoice/42/print',
        title: 'Print 42',
        active: false,
        openerTabId: 201,
        host_permission: true,
      },
    ]);
    assert.ok(!JSON.stringify(listed).includes('Private Bank'));
    assert.ok(!JSON.stringify(listed).includes('User Cart'));
    assert.ok(!JSON.stringify(listed).includes('User Opened'));
    assert.ok(!JSON.stringify(listed).includes('User Child'));
  } finally {
    w.stop();
  }
});

test('AC2: focus_tab and close_tab reject foreign/user tabs with E_NO_TAB leaving them untouched, and act on agent tabs', async () => {
  const browser = createFakeBrowser({
    initialTabs: [
      { id: 10, windowId: 2, url: 'https://bank.private.example/', title: 'Bank', active: false, status: 'complete' },
    ],
  });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/' });
    const agentTabId = opened.data.tabId;

    // Foreign user tab 10: focus_tab, close_tab, and page_state all fail with E_NO_TAB.
    const focusForeign = await w.cmd('focus_tab', { tabId: 10 });
    assert.equal(focusForeign.ok, false);
    assert.equal(focusForeign.error.code, 'E_NO_TAB');

    const closeForeign = await w.cmd('close_tab', { tabId: 10 });
    assert.equal(closeForeign.ok, false);
    assert.equal(closeForeign.error.code, 'E_NO_TAB');

    const stateForeign = await w.cmd('page_state', { tabId: 10 });
    assert.equal(stateForeign.ok, false);
    assert.equal(stateForeign.error.code, 'E_NO_TAB');

    // Foreign tab was never read, focused, activated or closed.
    assert.equal(browser.tabs.has(10), true);
    assert.equal(browser.calls.tabsUpdate.length, 0);
    assert.equal(browser.calls.windowsUpdate.length, 0);
    assert.equal(browser.calls.tabsRemove.length, 0);
    assert.ok(!browser.calls.tabsGet.includes(10));

    // Agent tab: focus_tab focuses window + activates tab.
    const focused = await w.cmd('focus_tab', { tabId: agentTabId });
    assert.equal(focused.ok, true);
    assert.deepEqual(focused.data, { focused: true, tabId: agentTabId, windowId: 1 });
    assert.deepEqual(browser.calls.windowsUpdate, [{ windowId: 1, info: { focused: true } }]);
    assert.deepEqual(browser.calls.tabsUpdate, [{ tabId: agentTabId, props: { active: true } }]);
    assert.equal(browser.tabs.get(agentTabId).active, true);

    // Agent tab: close_tab closes it and removes it from the registry.
    const closed = await w.cmd('close_tab', { tabId: agentTabId });
    assert.equal(closed.ok, true);
    assert.deepEqual(closed.data, { closed: true, tabId: agentTabId });
    assert.deepEqual(browser.calls.tabsRemove, [agentTabId]);
    assert.equal(browser.tabs.has(agentTabId), false);
    assert.deepEqual((await w.cmd('list_tabs')).data.tabs, []);

    // Closing the same tab a second time returns E_NO_TAB.
    const closeAgain = await w.cmd('close_tab', { tabId: agentTabId });
    assert.equal(closeAgain.ok, false);
    assert.equal(closeAgain.error.code, 'E_NO_TAB');
  } finally {
    w.stop();
  }
});

test('capture_tab requires agent membership, active tab and a fresh gesture invalidated by every URL update', async () => {
  const browser = createFakeBrowser({ grantedOrigins: ['https://shop.example.com/*', 'https://other.example.net/*'], initialTabs: [{ id: 8, windowId: 1, url: 'https://shop.example.com/a', title: 'A', active: true, status: 'complete' }] });
  const w = await browser.spawnWorker({ allowed: ['shop.example.com', 'other.example.net'] });
  try {
    browser.emitCreated({ ...browser.tabs.get(8), openerTabId: 99 });
    assert.equal((await w.cmd('capture_tab', { tabId: 8 })).error.code, 'E_NO_TAB');
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/b' });
    const tabId = opened.data.tabId;
    browser.tabs.get(8).active = false;
    browser.tabs.get(tabId).active = false;
    assert.equal((await w.cmd('capture_tab', { tabId })).error.code, 'E_TAB_NOT_ACTIVE');
    browser.tabs.get(tabId).active = true;
    await browser.emitUrl(tabId, 'https://shop.example.com/b#push');
    assert.equal((await w.cmd('capture_tab', { tabId })).error.code, 'E_CAPTURE_NEEDS_GESTURE');
    await browser.grantGesture(tabId);
    await tick();
    browser.tabs.get(tabId).active = true;
    const shot = await w.cmd('capture_tab', { tabId });
    assert.equal(shot.ok, true, JSON.stringify(shot));
    assert.equal(shot.data.mimeType, 'image/jpeg');
    assert.ok(shot.data.data.length < 1024 * 1024);
    assert.equal(browser.calls.captures.length, 1);
    assert.ok(browser.calls.captureOptions.some((options) => options.quality === 0.6));
    assert.equal((await w.cmd('capture_tab', { tabId })).error.code, 'E_LIMIT');
    await browser.emitUrl(tabId, 'https://other.example.net/c');
    assert.equal((await w.cmd('capture_tab', { tabId })).error.code, 'E_CAPTURE_NEEDS_GESTURE');
  } finally { w.stop(); }
});

test('capture_tab reduces oversized JPEGs by quality then scale and rejects irreducible output', async () => {
  const browser = createFakeBrowser({ captureBlobSizes: [800 * 1024, 800 * 1024, 800 * 1024, 800 * 1024, 4] });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/' });
    const tabId = opened.data.tabId;
    browser.tabs.get(tabId).active = true;
    await browser.grantGesture(tabId);
    const shot = await w.cmd('capture_tab', { tabId, quality: 60 });
    assert.equal(shot.ok, true);
    assert.ok(shot.data.data.length < 1024 * 1024);
    assert.ok(browser.calls.captureOptions.some((option) => option.quality === 0.3));
    assert.ok(browser.calls.canvasSizes.some(([width]) => width < 100));
  } finally { w.stop(); }

  const impossible = createFakeBrowser({ captureBlobSizes: Array(100).fill(800 * 1024) });
  const w2 = await impossible.spawnWorker();
  try {
    const opened = await w2.cmd('open_url', { url: 'https://shop.example.com/' });
    const tabId = opened.data.tabId;
    impossible.tabs.get(tabId).active = true;
    await impossible.grantGesture(tabId);
    assert.equal((await w2.cmd('capture_tab', { tabId })).error.code, 'E_LIMIT');
  } finally { w2.stop(); }
});

test('capture_tab maps permission denial and discards a frame when active tab changes during capture', async () => {
  const denied = createFakeBrowser({ captureError: new Error('activeTab permission required') });
  const w = await denied.spawnWorker();
  try {
    const tabId = (await w.cmd('open_url', { url: 'https://shop.example.com/' })).data.tabId;
    denied.tabs.get(tabId).active = true;
    await denied.grantGesture(tabId);
    assert.equal((await w.cmd('capture_tab', { tabId })).error.code, 'E_CAPTURE_NEEDS_GESTURE');
  } finally { w.stop(); }

  const switched = createFakeBrowser({ onCapture: async ({ tabs }) => { tabs.get(100).active = false; tabs.set(101, { id: 101, windowId: 1, url: 'https://private.example/', active: true }); } });
  const w2 = await switched.spawnWorker();
  try {
    const tabId = (await w2.cmd('open_url', { url: 'https://shop.example.com/' })).data.tabId;
    switched.tabs.get(tabId).active = true;
    await switched.grantGesture(tabId);
    assert.equal((await w2.cmd('capture_tab', { tabId })).error.code, 'E_TAB_NOT_ACTIVE');
  } finally { w2.stop(); }
});

test('capture_tab rejects A to B to A activation during capture and sends no frame', async () => {
  const browser = createFakeBrowser({ onCapture: async () => { browser.emitActivated(101); browser.emitActivated(100); } });
  const w = await browser.spawnWorker();
  try {
    const tabId = (await w.cmd('open_url', { url: 'https://shop.example.com/' })).data.tabId;
    browser.tabs.set(101, { id: 101, windowId: 1, url: 'https://private.example/', active: false });
    browser.emitActivated(tabId);
    await browser.grantGesture(tabId);
    const result = await w.cmd('capture_tab', { tabId });
    assert.equal(result.error.code, 'E_TAB_NOT_ACTIVE');
    assert.equal(w.sent.some((message) => message.type === 'result' && message.result?.ok), false);
  } finally { w.stop(); }
});

test('capture gesture URL validity survives worker restart after a fresh gesture', async () => {
  const sessionData = {};
  const browser = createFakeBrowser({ sessionData });
  const first = await browser.spawnWorker();
  const tabId = (await first.cmd('open_url', { url: 'https://shop.example.com/a' })).data.tabId;
  browser.tabs.get(tabId).active = true;
  await browser.emitUrl(tabId, 'https://shop.example.com/b');
  await browser.grantGesture(tabId);
  first.stop();
  sessionData.cretliAgentTabs = { version: 1, entries: [{ tabId, openerTabId: null, createdAt: Date.now() }] };
  const restarted = await browser.spawnWorker();
  try {
    const restartedResult = await restarted.cmd('capture_tab', { tabId });
    assert.equal(restartedResult.ok, true);
  } finally { restarted.stop(); }
});

test('capture gesture invalidation on one tab cannot resurrect it when another tab receives a gesture', async () => {
  const browser = createFakeBrowser({
    initialTabs: [],
  });
  const w = await browser.spawnWorker();
  try {
    const rootId = (await w.cmd('open_url', { url: 'https://shop.example.com/a' })).data.tabId;
    const childId = 101;
    browser.emitCreated({ id: childId, windowId: 1, openerTabId: rootId, url: 'https://shop.example.com/b', title: 'B', active: false, status: 'complete' });
    await tick();
    await browser.grantGesture(rootId);
    await Promise.all([browser.emitUrl(rootId, 'https://shop.example.com/a#next'), browser.grantGesture(childId)]);
    browser.tabs.get(rootId).active = true;
    assert.equal((await w.cmd('capture_tab', { tabId: rootId })).error.code, 'E_CAPTURE_NEEDS_GESTURE');
    browser.tabs.get(rootId).active = false;
    browser.tabs.get(childId).active = true;
    assert.equal((await w.cmd('capture_tab', { tabId: childId })).ok, true);
  } finally { w.stop(); }
});

test('AC3: registry survives service-worker restart via chrome.storage.session and removes closed tabs', async () => {
  const sessionData = {};
  const browser = createFakeBrowser({ sessionData });

  // Worker 1 opens a root tab and receives a child tab.
  const w1 = await browser.spawnWorker();
  const opened = await w1.cmd('open_url', { url: 'https://shop.example.com/a' });
  const rootId = opened.data.tabId;
  browser.emitCreated({
    id: 210, windowId: 1, openerTabId: rootId,
    url: 'https://shop.example.com/b', title: 'Child B', active: false, status: 'complete',
  });
  await tick();
  assert.equal(sessionData[AGENT_TABS_STORAGE_KEY].entries.length, 2);
  w1.stop();

  // Worker 2 wakes up fresh and restores the registry from chrome.storage.session.
  const w2 = await browser.spawnWorker();
  const afterRestart = await w2.cmd('list_tabs');
  assert.equal(afterRestart.ok, true);
  assert.deepEqual(afterRestart.data.tabs.map((t) => t.tabId), [rootId, 210]);

  // Close the child tab while worker 2 is alive -> removed from registry and storage.session.
  browser.emitRemoved(210);
  await tick();
  const afterClose = await w2.cmd('list_tabs');
  assert.deepEqual(afterClose.data.tabs.map((t) => t.tabId), [rootId]);
  assert.deepEqual(sessionData[AGENT_TABS_STORAGE_KEY].entries.map((e) => e.tabId), [rootId]);
  w2.stop();

  // Root tab closes while worker is asleep (missed onRemoved), then worker 3 wakes up.
  browser.tabs.delete(rootId);
  const w3 = await browser.spawnWorker();
  try {
    const afterSleepClose = await w3.cmd('list_tabs');
    assert.deepEqual(afterSleepClose.data.tabs, []);
    assert.deepEqual(sessionData[AGENT_TABS_STORAGE_KEY].entries, []);
  } finally {
    w3.stop();
  }
});

test('AC4: child tab on a host without host permission returns url:null, title:null, host_permission:false', async () => {
  const browser = createFakeBrowser({
    grantedOrigins: ['https://shop.example.com/*'],
  });
  const w = await browser.spawnWorker({ allowed: ['shop.example.com'] });
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/start' });
    const rootId = opened.data.tabId;

    // Chrome without `tabs` permission omits url and title for hosts lacking host permission.
    browser.emitCreated({
      id: 220, windowId: 1, openerTabId: rootId,
      omitUrlTitle: true, url: 'https://ungranted.other.example/secret?tok=1', title: 'Secret Title',
      active: false, status: 'complete',
    });

    // Even if a host had Chrome permission (e.g. https://*/*), an unapproved domain stays scrubbed.
    browser.granted.add('https://*/*');
    browser.emitCreated({
      id: 221, windowId: 1, openerTabId: rootId,
      url: 'https://bank.unapproved.example/oauth?code=secret', title: 'Bank OAuth',
      active: false, status: 'complete',
    });

    const listed = await w.cmd('list_tabs');
    assert.equal(listed.ok, true);
    const byId = new Map(listed.data.tabs.map((t) => [t.tabId, t]));
    assert.deepEqual(byId.get(220), {
      tabId: 220,
      url: null,
      title: null,
      active: false,
      openerTabId: rootId,
      host_permission: false,
    });
    assert.deepEqual(byId.get(221), {
      tabId: 221,
      url: null,
      title: null,
      active: false,
      openerTabId: rootId,
      host_permission: false,
    });
    assert.ok(!JSON.stringify(listed).includes('Secret Title'));
    assert.ok(!JSON.stringify(listed).includes('Bank OAuth'));

    // Focusing and closing the ungranted agent child tab still works because it is an agent tab.
    const focusedChild = await w.cmd('focus_tab', { tabId: 220 });
    assert.equal(focusedChild.ok, true);
    assert.deepEqual(focusedChild.data, { focused: true, tabId: 220, windowId: 1 });
    const closedChild = await w.cmd('close_tab', { tabId: 220 });
    assert.equal(closedChild.ok, true);
    assert.deepEqual(closedChild.data, { closed: true, tabId: 220 });
  } finally {
    w.stop();
  }
});

test('reused tab id after close is never treated as an agent tab (including missed onRemoved and reuseTab)', async () => {
  const localData = { installId: 'inst-1', token: 'tok-1' };
  const browser = createFakeBrowser({ localData });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/first' });
    const reusedId = opened.data.tabId;
    assert.equal(localData.cretliTabId, reusedId);

    // Close the agent tab, then simulate Chrome reusing the exact same numeric tabId for a user tab.
    assert.equal((await w.cmd('close_tab', { tabId: reusedId })).ok, true);
    browser.emitCreated({
      id: reusedId, windowId: 1,
      url: 'https://shop.example.com/user-reused', title: 'User Reused Tab', active: true, status: 'complete',
    });

    assert.deepEqual((await w.cmd('list_tabs')).data.tabs, []);
    assert.equal((await w.cmd('focus_tab', { tabId: reusedId })).error.code, 'E_NO_TAB');
    assert.equal((await w.cmd('close_tab', { tabId: reusedId })).error.code, 'E_NO_TAB');
    assert.equal((await w.cmd('page_state', { tabId: reusedId })).error.code, 'E_NO_TAB');
    assert.equal(browser.tabs.has(reusedId), true, 'reused user tab stays untouched');

    // open_url with reuseTab:true must NOT hijack cretliTabId once it is no longer in agentTabs.
    const reopened = await w.cmd('open_url', { url: 'https://shop.example.com/second', reuseTab: true });
    assert.equal(reopened.ok, true);
    assert.notEqual(reopened.data.tabId, reusedId);
    assert.equal(browser.tabs.get(reusedId).url, 'https://shop.example.com/user-reused');

    // Also test missed onRemoved: tab disappears without onRemoved, then a user tab is created with the same id.
    const secondId = reopened.data.tabId;
    browser.tabs.delete(secondId);
    browser.emitCreated({
      id: secondId, windowId: 1,
      url: 'https://shop.example.com/user-after-missed-remove', title: 'User After Missed', active: false, status: 'complete',
    });
    assert.deepEqual((await w.cmd('list_tabs')).data.tabs, []);
    assert.equal((await w.cmd('close_tab', { tabId: secondId })).error.code, 'E_NO_TAB');
    assert.equal(browser.tabs.has(secondId), true);
  } finally {
    w.stop();
  }
});

test('L3 race: onRemoved during cold-start hydration does not resurrect closed tab, and mid-flight removal aborts focus/close', async () => {
  let releaseHydrate;
  const hydrateGate = new Promise((resolve) => { releaseHydrate = resolve; });
  const sessionData = {
    [AGENT_TABS_STORAGE_KEY]: {
      version: 1,
      entries: [
        { tabId: 50, openerTabId: null, createdAt: 1 },
        { tabId: 51, openerTabId: 50, createdAt: 2 },
      ],
    },
  };
  let removeOnGet = false;
  const browser = createFakeBrowser({
    sessionData,
    initialTabs: [
      { id: 50, windowId: 1, url: 'https://shop.example.com/50', title: 'Tab 50', active: false, status: 'complete' },
      { id: 51, windowId: 1, url: 'https://shop.example.com/51', title: 'Tab 51', active: false, status: 'complete' },
    ],
    slowSessionGet: () => hydrateGate,
    onTabsGet: async (tabId) => {
      if (removeOnGet && tabId === 51) {
        removeOnGet = false;
        browser.emitRemoved(51);
      }
    },
  });

  const w = await browser.spawnWorker();
  try {
    // Tab 50 closes BEFORE storage.session.get resolves.
    browser.emitRemoved(50);
    releaseHydrate();

    const listed = await w.cmd('list_tabs');
    assert.deepEqual(listed.data.tabs.map((t) => t.tabId), [51], 'tab 50 must not be resurrected by late hydration');

    // Tab 51 closes concurrently during chrome.tabs.get inside close_tab -> must not call tabs.remove.
    removeOnGet = true;
    const raceClose = await w.cmd('close_tab', { tabId: 51 });
    assert.equal(raceClose.ok, false);
    assert.equal(raceClose.error.code, 'E_NO_TAB');
    assert.equal(browser.calls.tabsRemove.length, 0);
  } finally {
    w.stop();
  }
});

test('kill switch clears agent tab registry and list_tabs caps at 50 tabs', async () => {
  const sessionData = {};
  const initialTabs = [];
  const entries = [];
  for (let i = 1; i <= 60; i += 1) {
    initialTabs.push({ id: i, windowId: 1, url: `https://shop.example.com/${i}`, title: `T${i}`, active: i === 1, status: 'complete' });
    entries.push({ tabId: i, openerTabId: null, createdAt: i });
  }
  sessionData[AGENT_TABS_STORAGE_KEY] = { version: 1, entries };
  const browser = createFakeBrowser({ sessionData, initialTabs });
  const w = await browser.spawnWorker();
  try {
    const listed = await w.cmd('list_tabs');
    assert.equal(listed.ok, true);
    assert.equal(listed.data.tabs.length, 50);
    assert.equal(listed.data.truncated, true);
    await w.kill();
    assert.equal(sessionData[AGENT_TABS_STORAGE_KEY], undefined);
  } finally {
    w.stop();
  }
});

test('L1-F6: worker list_tabs sets truncated:true for 51 live tabs and truncated:false for <=50 live tabs (pruning stale)', async () => {
  // 50 live tabs + 1 stale (closed) entry -> truncated:false and stale entry removed.
  const session50 = {};
  const tabs50 = [];
  const entries50 = [];
  for (let i = 1; i <= 50; i += 1) {
    tabs50.push({ id: i, windowId: 1, url: `https://shop.example.com/${i}`, title: `T${i}`, active: i === 1, status: 'complete' });
    entries50.push({ tabId: i, openerTabId: null, createdAt: i });
  }
  entries50.push({ tabId: 51, openerTabId: null, createdAt: 51 }); // missing in tabs50
  session50[AGENT_TABS_STORAGE_KEY] = { version: 1, entries: entries50 };
  const browser50 = createFakeBrowser({ sessionData: session50, initialTabs: tabs50 });
  const w50 = await browser50.spawnWorker();
  try {
    const res = await w50.cmd('list_tabs');
    assert.equal(res.ok, true);
    assert.equal(res.data.tabs.length, 50);
    assert.equal(res.data.truncated, false);
    assert.equal(session50[AGENT_TABS_STORAGE_KEY].entries.length, 50, 'stale 51st entry pruned');
  } finally {
    w50.stop();
  }

  // 51 live tabs -> capped at 50 with truncated:true.
  const session51 = {};
  const tabs51 = [];
  const entries51 = [];
  for (let i = 1; i <= 51; i += 1) {
    tabs51.push({ id: i, windowId: 1, url: `https://shop.example.com/${i}`, title: `T${i}`, active: i === 1, status: 'complete' });
    entries51.push({ tabId: i, openerTabId: null, createdAt: i });
  }
  session51[AGENT_TABS_STORAGE_KEY] = { version: 1, entries: entries51 };
  const browser51 = createFakeBrowser({ sessionData: session51, initialTabs: tabs51 });
  const w51 = await browser51.spawnWorker();
  try {
    const res = await w51.cmd('list_tabs');
    assert.equal(res.ok, true);
    assert.equal(res.data.tabs.length, 50);
    assert.equal(res.data.truncated, true);
  } finally {
    w51.stop();
  }
});

test('L1-F7: onCreated arriving AFTER tabs.create resolves (distinct object) keeps agent tab, and subsequent reused id still evicts', async () => {
  let fireLateCreated = null;
  const browser = createFakeBrowser({
    onTabsCreate: (tab, { emitCreated, clone }) => {
      // Do NOT fire onCreated before create resolves; caller triggers it afterwards with a fresh object.
      fireLateCreated = () => emitCreated({ ...tab });
      return clone(tab);
    },
  });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/late-event' });
    assert.equal(opened.ok, true);
    const tabId = opened.data.tabId;

    // Late onCreated arrives AFTER registerOpened completed, with a distinct JS object.
    fireLateCreated();
    await tick();

    const listed = await w.cmd('list_tabs');
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.data.tabs.map((t) => t.tabId), [tabId], 'late onCreated must not evict the freshly opened tab');
    assert.equal((await w.cmd('focus_tab', { tabId })).ok, true);

    // After the matching onCreated was consumed, a missed onRemoved + reused user tab id MUST still evict.
    browser.tabs.delete(tabId);
    browser.emitCreated({
      id: tabId, windowId: 1,
      url: 'https://shop.example.com/user-reused-after-late', title: 'User Reused', active: false, status: 'complete',
    });
    await tick();
    assert.deepEqual((await w.cmd('list_tabs')).data.tabs, []);
    assert.equal((await w.cmd('close_tab', { tabId })).error.code, 'E_NO_TAB');
  } finally {
    w.stop();
  }
});

test('L1-F7: onCreated arriving BEFORE tabs.create resolves (distinct object) keeps agent tab, and immediate reused id still evicts', async () => {
  const browser = createFakeBrowser({
    onTabsCreate: async (tab, { emitCreated, clone }) => {
      emitCreated({ ...tab });
      await tick();
      return clone(tab);
    },
  });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/early-event' });
    assert.equal(opened.ok, true);
    const tabId = opened.data.tabId;

    assert.deepEqual((await w.cmd('list_tabs')).data.tabs.map((t) => t.tabId), [tabId]);

    // Missed onRemoved + reused id right away must evict because open_url's onCreated was already observed.
    browser.tabs.delete(tabId);
    browser.emitCreated({
      id: tabId, windowId: 1,
      url: 'https://shop.example.com/user-reused-after-early', title: 'User Reused', active: false, status: 'complete',
    });
    await tick();
    assert.deepEqual((await w.cmd('list_tabs')).data.tabs, []);
    assert.equal((await w.cmd('focus_tab', { tabId })).error.code, 'E_NO_TAB');
  } finally {
    w.stop();
  }
});

test('L1-F9: overflowed or expired onCreated history never adopts a reused user tab id', async (t) => {
  for (const mode of ['overflow', 'ttl']) {
    await t.test(mode, async () => {
      let clock = 1000;
      const browser = createFakeBrowser({
        now: () => clock,
        onTabsCreate: async (tab, { emitCreated, clone }) => {
          emitCreated({ ...tab });
          if (mode === 'overflow') {
            for (let id = 1000; id < 1064; id += 1) emitCreated({ id, windowId: 1, url: 'https://other.example/', title: 'Other' });
          } else {
            clock += 6000;
          }
          await tick();
          return clone(tab);
        },
      });
      const w = await browser.spawnWorker();
      try {
        const opened = await w.cmd('open_url', { url: 'https://shop.example.com/agent' });
        assert.equal(opened.ok, true);
        const tabId = opened.data.tabId;

        // Simulate an unobserved onRemoved followed by a user tab reusing the numeric id.
        browser.tabs.delete(tabId);
        browser.emitCreated({
          id: tabId, windowId: 1, url: 'https://shop.example.com/secret-user-page',
          title: 'Secret User Tab', active: true, status: 'complete',
        });
        await tick();

        const listed = await w.cmd('list_tabs');
        assert.equal(listed.ok, true);
        assert.equal(listed.data.tabs.some((entry) => entry.tabId === tabId), false);
        assert.equal(JSON.stringify(listed).includes('secret-user-page'), false);
        assert.equal(JSON.stringify(listed).includes('Secret User Tab'), false);
        assert.equal((await w.cmd('focus_tab', { tabId })).error.code, 'E_NO_TAB');
        assert.equal((await w.cmd('close_tab', { tabId })).error.code, 'E_NO_TAB');
        assert.equal(browser.calls.windowsUpdate.length, 0);
        assert.equal(browser.calls.tabsUpdate.length, 0);
        assert.equal(browser.calls.tabsRemove.length, 0);
        assert.equal(browser.tabs.has(tabId), true);
      } finally {
        w.stop();
      }
    });
  }
});

test('L1-F10: lost older history does not disable late-created correlation for newer agent ids', async (t) => {
  for (const mode of ['overflow', 'ttl']) {
    await t.test(mode, async () => {
      let clock = 1000;
      const lateCreated = [];
      const browser = createFakeBrowser({
        now: () => clock,
        nextTabId: 1100,
        onTabsCreate: async (tab, { emitCreated, clone }) => {
          lateCreated.push(() => emitCreated({ ...tab }));
          if (lateCreated.length === 1 && mode === 'overflow') {
            for (let id = 1000; id < 1064; id += 1) {
              emitCreated({ id, windowId: 1, url: 'https://other.example/', title: 'Other' });
            }
          } else if (lateCreated.length === 1 && mode === 'ttl') {
            clock += 6000;
          }
          await tick();
          return clone(tab);
        },
      });
      const w = await browser.spawnWorker();
      try {
        browser.emitCreated({ id: 900, windowId: 1, url: 'https://other.example/old', title: 'Old User Tab' });
        await tick();
        if (mode === 'ttl') clock += 6000;
        const first = await w.cmd('open_url', { url: 'https://shop.example.com/first-late' });
        const second = await w.cmd('open_url', { url: 'https://shop.example.com/second-late' });
        assert.equal(first.ok, true);
        assert.equal(second.ok, true);
        assert.ok(first.data.tabId > 1063);
        assert.ok(second.data.tabId > first.data.tabId);

        lateCreated[0]();
        lateCreated[1]();
        await tick();

        const listed = await w.cmd('list_tabs');
        assert.deepEqual(listed.data.tabs.map((entry) => entry.tabId), [first.data.tabId, second.data.tabId]);
        assert.equal((await w.cmd('focus_tab', { tabId: first.data.tabId })).ok, true);
        assert.equal((await w.cmd('focus_tab', { tabId: second.data.tabId })).ok, true);
      } finally {
        w.stop();
      }
    });
  }
});

test('L1-F7: child and grandchild onCreated before parent registerOpened completes are retained, while closed or expired pending children are dropped', async () => {
  const sessionData = {};
  const browser = createFakeBrowser({
    sessionData,
    onTabsCreate: async (tab, { emitCreated, clone }) => {
      // Child and grandchild onCreated fire BEFORE chrome.tabs.create resolves (before registerOpened).
      emitCreated({ ...tab });
      emitCreated({
        id: 250, windowId: 1, openerTabId: tab.id,
        url: 'https://shop.example.com/early-child', title: 'Early Child', active: false, status: 'complete',
      });
      emitCreated({
        id: 251, windowId: 1, openerTabId: 250,
        url: 'https://shop.example.com/early-grandchild', title: 'Early Grandchild', active: false, status: 'complete',
      });
      await tick();
      return clone(tab);
    },
  });
  const w = await browser.spawnWorker();
  try {
    const opened = await w.cmd('open_url', { url: 'https://shop.example.com/parent' });
    assert.equal(opened.ok, true);
    const parentId = opened.data.tabId;

    const listed = await w.cmd('list_tabs');
    assert.equal(listed.ok, true);
    assert.deepEqual(
      listed.data.tabs.map((t) => ({ tabId: t.tabId, openerTabId: t.openerTabId })),
      [
        { tabId: parentId, openerTabId: null },
        { tabId: 250, openerTabId: parentId },
        { tabId: 251, openerTabId: 250 },
      ],
    );
    assert.deepEqual(sessionData[AGENT_TABS_STORAGE_KEY].entries.map((e) => e.tabId), [parentId, 250, 251]);
  } finally {
    w.stop();
  }

  // Direct registry checks: closed pending child is not resurrected, and expired pending child is not promoted.
  let clock = 1000;
  const registry = createAgentTabRegistry({ now: () => clock, pendingChildTtlMs: 500 });
  await registry.handleCreated({ id: 301, openerTabId: 300 });
  await registry.handleCreated({ id: 302, openerTabId: 300 });
  await registry.handleRemoved(301); // closed before parent settles
  assert.equal(await registry.has(302), false, 'pending child is not visible before parent registers');
  await registry.registerOpened({ id: 300 });
  assert.equal(await registry.has(300), true);
  assert.equal(await registry.has(301), false, 'removed pending child must not be resurrected');
  assert.equal(await registry.has(302), true, 'live pending child is promoted on parent registerOpened');

  // Pending child older than TTL must expire and not be adopted by a later open_url with that id.
  await registry.handleCreated({ id: 401, openerTabId: 400 });
  clock += 1000;
  await registry.registerOpened({ id: 400 });
  assert.equal(await registry.has(400), true);
  assert.equal(await registry.has(401), false, 'expired pending child must not be adopted');
});

test('onReplaced transfers agent tab identity and drops replaced user tab stale entries', async () => {
  const sessionData = {};
  const registry = createAgentTabRegistry({
    storage: {
      get: async () => structuredClone(sessionData),
      set: async (v) => Object.assign(sessionData, structuredClone(v)),
      remove: async (k) => { delete sessionData[k]; },
    },
  });
  await registry.registerOpened({ id: 7 });
  await registry.handleReplaced(8, 7);
  assert.equal(await registry.has(7), false);
  assert.equal(await registry.has(8), true);
  // Replacing an untracked tab with id 8 clears stale entry 8.
  await registry.handleReplaced(8, 999);
  assert.equal(await registry.has(8), false);
});

test('open_url refuses to claim success when Chrome hides the destination after redirect', async () => {
  const browser = createFakeBrowser({
    onTabsCreate: (tab, { emitCreated, clone }) => {
      tab.url = 'https://www.example.com/catalog';
      tab.omitUrlTitle = true;
      emitCreated();
      return clone();
    },
  });
  const worker = await browser.spawnWorker();
  try {
    const result = await worker.cmd('open_url', { url: 'https://shop.example.com' });
    assert.equal(result.error?.code, 'E_PERMISSION_DENIED');
    assert.equal(result.data, undefined);
  } finally {
    worker.stop();
  }
});

test('capture shortcut stays bound to its originating tab when focus moves', async () => {
  const browser = createFakeBrowser({ initialTabs: [] });
  const w = await browser.spawnWorker();
  try {
    const open = async path => (await w.cmd('open_url', { url: 'https://shop.example.com/' + path })).data.tabId;
    const source = await open('settings');
    const other = await open('other');
    browser.tabs.get(source).active = false;
    browser.tabs.get(other).active = true;
    w.fireCommand('capture-allow', { id: source });
    await tick();
    assert.equal((await w.cmd('capture_tab', { tabId: other })).error?.code, 'E_CAPTURE_NEEDS_GESTURE');
    browser.tabs.get(other).active = false;
    browser.tabs.get(source).active = true;
    assert.equal((await w.cmd('capture_tab', { tabId: source })).ok, true);
  } finally { w.stop(); }
});

test('agent tabs and deferred children share one named group per window without adopting user tabs', async () => {
  const tabs = Array.from({ length: 9 }, (_, i) => ({
    id: i + 1, windowId: i === 4 ? 2 : 1, groupId: i === 0 || i === 6 ? 10 : -1, pinned: i === 5,
  }));
  const groups = [{ id: 10, title: 'Cretli', windowId: 1 }];
  const chromeApi = {
    tabs: {
      get: async id => tabs[id - 1],
      query: async ({ groupId }) => tabs.filter(tab => tab.groupId === groupId),
      group: async ({ tabIds, groupId, createProperties }) => {
        if (groupId == null) {
          groupId = 10 + groups.length;
          groups.push({ id: groupId, ...createProperties });
        }
        for (const id of tabIds) tabs[id - 1].groupId = groupId;
        return groupId;
      },
    },
    tabGroups: {
      query: async ({ title, windowId }) => groups.filter(g => g.title === title && g.windowId === windowId),
      update: async (id, patch) => Object.assign(groups.find(g => g.id === id), patch),
    },
  };
  const registry = createAgentTabRegistry({ chromeApi });
  await registry.handleCreated({ id: 3, openerTabId: 2 });
  await Promise.all([2, 4, 5, 6, 7].map(id => registry.registerOpened(id)));
  await registry.handleCreated({ id: 8, openerTabId: 4 });
  await new Promise(setImmediate);
  assert.deepEqual(tabs.map(tab => tab.groupId), [10, 11, 11, 11, 12, -1, 10, 11, -1]);
  assert.deepEqual(groups.slice(1), [1, 2].map(windowId => ({
    id: 10 + windowId, windowId, title: 'Cretli', color: 'blue',
  })));
  tabs[8].groupId = 11;
  assert.equal(await registry.has(9), false);
});

test('grouping failures never block an agent tab or the next grouping attempt', async () => {
  const attempts = [];
  const registry = createAgentTabRegistry({ chromeApi: {
    tabs: {
      get: async () => ({ windowId: 1, groupId: -1 }),
      group: async ({ tabIds }) => { attempts.push(...tabIds); throw new Error('Window closed'); },
    },
    tabGroups: { query: async () => [] },
  } });
  await registry.registerOpened(1);
  await registry.registerOpened(2);
  await new Promise(setImmediate);
  assert.deepEqual(attempts, [1, 2]);
  assert.equal(await registry.has(1), true);
});
