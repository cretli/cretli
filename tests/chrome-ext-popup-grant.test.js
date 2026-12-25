/** Popup & worker: per-domain Chrome grants and Cretli-only approval mode (all HTTPS). */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';

const popupSource = fs.readFileSync(new URL('../extensions/cretli-chrome/popup.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');

class FakeElement {
  constructor(tag = 'div') { this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.textContent = ''; this.hidden = false; this.disabled = false; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
}

async function renderPopup(status, { grantReply, statusReplies = [], requestResult = true, removeResult = true } = {}) {
  const elements = new Map();
  const document = {
    getElementById: (id) => { if (!elements.has(id)) elements.set(id, new FakeElement()); return elements.get(id); },
    createElement: (tag) => new FakeElement(tag),
  };
  const asked = [];
  const permissionCalls = [];
  const queue = [status, ...statusReplies];
  const askWorker = async (message) => {
    asked.push(message.type);
    if (message.type === 'grant') return grantReply;
    return queue.length > 1 ? queue.shift() : queue[0];
  };
  const gestures = [];
  const chrome = {
    tabs: { query: async opts => { gestures.push(opts); return [{ id: 42 }]; } },
    runtime: { onMessage: { addListener() {} }, sendMessage: async (message) => message.command === 'capture-gesture' ? gestures.push(message.tabId) : askWorker(message), openOptionsPage() {} },
    permissions: {
      request: async (arg) => { permissionCalls.push(['request', arg]); return requestResult; },
      remove: async (arg) => { permissionCalls.push(['remove', arg]); return removeResult; },
    },
  };
  const wrapped = `(async () => { ${popupSource} })()`;
  await vm.runInNewContext(wrapped, {
    document, chrome, askWorker, isStatus: messaging.isStatus, STATUS_EVENT: messaging.STATUS_EVENT,
    WORKER_UNAVAILABLE: messaging.WORKER_UNAVAILABLE, ALL_HTTPS_ORIGIN: domains.ALL_HTTPS_ORIGIN,
    updatePermission: () => 'https://example.test/*',
  });
  const rows = () => elements.get('domains').children.map((li) => li.children[1]);
  const el = (id) => elements.get(id);
  return { rows, el, asked, permissionCalls, gestures };
}

const base = { serverUrl: 'wss://x', paired: true, connected: true, killed: false, pending: [], version: '0.2.7' };

test('a granted host shows "Access granted" instead of the grant button', async () => {
  const { rows, el } = await renderPopup({ ...base, allowed: ['play.google.com', 'shop.example.com'], granted: ['play.google.com'], allHostsGranted: false });
  const [granted, missing] = rows();
  assert.equal(granted.tagName, 'SPAN');
  assert.equal(granted.textContent, 'Access granted');
  assert.equal(granted.dataset.tone, 'success');
  assert.equal(missing.tagName, 'BUTTON');
  assert.equal(missing.textContent, 'Grant Chrome access');
  assert.equal(el('approval-mode').textContent, 'Per-domain');
  assert.equal(el('toggle-all-hosts').textContent, 'Approve in Cretli only (grant all HTTPS)');
});

test('clicking grant re-renders from the returned status', async () => {
  const after = { ...base, allowed: ['shop.example.com'], granted: ['shop.example.com'], allHostsGranted: false };
  const { rows, asked } = await renderPopup({ ...base, allowed: ['shop.example.com'], granted: [], allHostsGranted: false }, { grantReply: after });
  await rows()[0].onclick();
  assert.deepEqual(asked, ['status', 'grant']);
  assert.equal(rows()[0].textContent, 'Access granted');
});

test('toggling Cretli-only mode requests and removes https://*/* and updates the popup UI', async () => {
  const afterEnable = { ...base, allowed: ['shop.example.com'], granted: ['shop.example.com'], allHostsGranted: true };
  const afterDisable = { ...base, allowed: ['shop.example.com'], granted: [], allHostsGranted: false };
  const { rows, el, permissionCalls } = await renderPopup(
    { ...base, allowed: ['shop.example.com'], granted: [], allHostsGranted: false },
    { statusReplies: [afterEnable, afterDisable] },
  );
  assert.equal(rows()[0].textContent, 'Grant Chrome access');
  await el('toggle-all-hosts').onclick();
  assert.deepEqual(structuredClone(permissionCalls[0]), ['request', { origins: ['https://*/*'] }]);
  assert.equal(el('approval-mode').textContent, 'Cretli only');
  assert.equal(el('approval-mode').dataset.tone, 'info');
  assert.equal(el('toggle-all-hosts').textContent, 'Require Chrome approval per domain');
  assert.equal(rows()[0].textContent, 'Access granted');

  await el('toggle-all-hosts').onclick();
  assert.deepEqual(structuredClone(permissionCalls[1]), ['remove', { origins: ['https://*/*'] }]);
  assert.equal(el('approval-mode').textContent, 'Per-domain');
  assert.equal(rows()[0].textContent, 'Grant Chrome access');
});

test('worker treats https://*/* as granted for allowed domains while still blocking unapproved domains', async () => {
  const grantedOrigins = new Set(['https://*/*']);
  let runtimeMessage;
  let socket;
  const sent = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(data) { sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
  }
  const chrome = {
    storage: {
      local: {
        get: async () => ({ installId: 'install', token: 'token' }),
        set: async () => {}, remove: async () => {},
      },
      session: {
        get: async () => ({ [AGENT_TABS_STORAGE_KEY]: { version: 1, entries: [{ tabId: 7, openerTabId: null, createdAt: 1 }] } }),
        set: async () => {}, remove: async () => {},
      },
    },
    permissions: {
      getAll: async () => ({ origins: [...grantedOrigins] }),
      contains: async ({ origins }) => origins.every((o) => grantedOrigins.has(o)),
    },
    tabs: {
      get: async () => ({ id: 7, url: 'https://shop.example.com/', status: 'complete', title: 'Shop' }),
      create: async () => ({ id: 7 }),
      update: async () => ({ id: 7 }),
      onUpdated: { addListener() {}, removeListener() {} },
    },
    runtime: {
      getManifest: () => ({ version: '0.2.7' }),
      onMessage: { addListener(fn) { runtimeMessage = fn; } },
      sendMessage: async () => {}, onStartup: { addListener() {} }, onInstalled: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  vm.runInNewContext(workerSource, {
    ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, chrome, WebSocket: Socket,
    createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '', paintGlow() {},
    AbortController, DOMException, URL, setTimeout: () => 0, clearTimeout() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed: ['shop.example.com'] }) });

  const status = await new Promise((resolve) => runtimeMessage({ type: messaging.COMMAND_TYPE, command: 'status' }, {}, resolve));
  assert.equal(status.allHostsGranted, true);
  assert.deepEqual(structuredClone(status.granted), ['shop.example.com']);

  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'cmd-1', name: 'page_state', args: { tabId: 7 } }) });
  await new Promise((resolve) => setImmediate(resolve));
  const okResult = sent.find((m) => m.type === 'result' && m.id === 'cmd-1');
  assert.equal(okResult.ok, true);

  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'cmd-2', name: 'open_url', args: { url: 'https://other.example.net/' } }) });
  await new Promise((resolve) => setImmediate(resolve));
  const deniedResult = sent.find((m) => m.type === 'result' && m.id === 'cmd-2');
  assert.equal(deniedResult.ok, false);
  assert.equal(deniedResult.error.code, 'E_DOMAIN_NOT_ALLOWED');
});

test('popup binds its capture gesture to the active tab of its own window', async () => {
  const { gestures } = await renderPopup(base);
  assert.deepEqual(JSON.parse(JSON.stringify(gestures)), [{ active: true, currentWindow: true }, 42]);
});
