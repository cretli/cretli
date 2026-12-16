// Worker tests for `click` with expect_download: the service worker runs in a vm
// with a fake chrome.* whose executeScript drives a fake page (MAIN + ISOLATED
// worlds, tests/helpers/chrome-ext-blob-page.js). No chrome.downloads exists.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import * as clickDownload from '../extensions/cretli-chrome/click-download.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS, paintAgentCursor } from '../extensions/cretli-chrome/agent-cursor.js';
import { installBlobDownloadHook } from '../extensions/cretli-chrome/blob-hook.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';
import { createBlobPage } from './helpers/chrome-ext-blob-page.js';

const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
const EXT_ID = 'a'.repeat(32);
const AGENT_TAB = 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function spawnWorker(page, { interact = ['shop.example.com'], tabUrl = 'https://shop.example.com/invoices', agentTabIds = [AGENT_TAB], onExecute = null } = {}) {
  const sent = [];
  const frames = [];
  const executions = [];
  const chromeAccess = new Set();
  const runtimeListeners = [];
  let socket;
  const tab = { id: AGENT_TAB, windowId: 1, active: true, url: tabUrl, title: 'Invoices', status: 'complete' };
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(payload) {
      if (typeof payload === 'string') sent.push(JSON.parse(payload));
      else frames.push(Buffer.from(payload));
    }
    close() { this.readyState = 3; }
  }
  const sender = { id: EXT_ID, tab: { id: AGENT_TAB }, frameId: 0, documentId: page.documentId };
  const deliver = (message, from = sender) => new Promise((resolve) => {
    let replied = false;
    const reply = (value) => { if (!replied) { replied = true; resolve(value); } };
    for (const fn of runtimeListeners) fn(message, from, reply);
    if (!replied) resolve(undefined);
  });
  page.setSendMessage((message) => deliver(message));
  const chromeApi = {
    storage: {
      local: { get: async () => ({ installId: 'inst', token: 'tok' }), set: async () => {}, remove: async () => {} },
      session: {
        get: async () => ({ [AGENT_TABS_STORAGE_KEY]: { version: 1, entries: agentTabIds.map((tabId) => ({ tabId, openerTabId: null, createdAt: 1 })) } }),
        set: async () => {}, remove: async () => {},
      },
    },
    permissions: { contains: async () => true, getAll: async () => ({ origins: ['https://shop.example.com/*'] }) },
    tabs: {
      get: async (tabId) => {
        if (tabId !== AGENT_TAB && !agentTabIds.includes(tabId)) throw new Error('No tab');
        return { ...tab, id: tabId };
      },
      onUpdated: { addListener() {}, removeListener() {} },
    },
    scripting: {
      executeScript: async (details) => {
        executions.push({ target: { ...details.target }, world: details.world || 'ISOLATED', func: details.func?.name || '', files: details.files || null });
        if (onExecute) await onExecute(details, executions.length);
        if (details.target.documentIds && !details.target.documentIds.includes(page.documentId)) throw new Error('No document with id');
        if (details.func === paintAgentCursor) return [{ result: { shown: true }, documentId: page.documentId }];
        return page.executeScript(details);
      },
    },
    runtime: {
      id: EXT_ID,
      getManifest: () => ({ version: '0.2.12' }),
      onMessage: { addListener(fn) { runtimeListeners.push(fn); } },
      sendMessage: async () => {},
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  // Records every chrome.* namespace the worker touches (AC2e: never `downloads`).
  const chrome = new Proxy(chromeApi, { get(target, key) { chromeAccess.add(String(key)); return target[key]; } });
  vm.runInNewContext(workerSource, {
    ...domains, ...lifecycle, ...updates, ...messaging, ...clickDownload, fetchDocument, createAgentTabRegistry,
    installBlobDownloadHook, paintAgentCursor, AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS, chrome, WebSocket: Socket,
    createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '', paintGlow() {},
    AbortController, DOMException, URL, TextEncoder, setTimeout, clearTimeout, crypto: globalThis.crypto, atob, btoa,
    fetch: async () => { throw new Error('offline'); },
  });
  return {
    sent, frames, executions, chromeAccess, deliver, tab,
    async ready(allowed = ['shop.example.com']) {
      await new Promise((resolve) => setImmediate(resolve));
      await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed, interact }) });
    },
    start(args, id = crypto.randomUUID()) {
      void socket.onmessage({ data: JSON.stringify({ type: 'cmd', id, name: 'click', args: { tabId: AGENT_TAB, expect_download: true, ...args } }) });
      return id;
    },
    cancel(targetId) {
      void socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: crypto.randomUUID(), name: 'cancel', args: { targetId } }) });
    },
    async result(id, timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const reply = sent.find((m) => m.type === 'result' && m.id === id);
        if (reply) return reply;
        await sleep(2);
      }
      throw new Error(`no result for ${id}`);
    },
  };
}

function invoiceButton(page, { type = 'application/pdf', body = '%PDF-1.7 invoice', name = 'Invoice 7.pdf', mode = 'click', delayMs = -1 } = {}) {
  page.runMain((opts) => {
    const button = document.createElement('button');
    button.id = 'inv';
    document.body.append(button);
    button.addEventListener('click', () => {
      const run = () => {
        const url = URL.createObjectURL(new Blob([opts.body], { type: opts.type }));
        const a = document.createElement('a');
        a.href = url;
        a.download = opts.name;
        if (opts.mode === 'dispatch') a.dispatchEvent(new MouseEvent('click'));
        else a.click();
        URL.revokeObjectURL(url);
      };
      if (opts.delayMs >= 0) setTimeout(run, opts.delayMs); else run();
    });
  }, { type, body, name, mode, delayMs });
}

const originals = (page) => [...page.runMain(() => [URL.createObjectURL, HTMLElement.prototype.click, EventTarget.prototype.dispatchEvent])];
const sameFunctions = (a, b) => a.length === b.length && a.every((fn, i) => fn === b[i]);

test('happy path: blob captured in the agent tab main frame and streamed as download.begin / frames / download.end', async () => {
  const page = createBlobPage();
  const before = originals(page);
  const size = 700 * 1024; // three 256 KiB frames, two content-script chunks
  const bytes = Buffer.alloc(size, 0x62);
  Buffer.from('%PDF-1.4\n').copy(bytes);
  invoiceButton(page, { body: bytes.toString('latin1'), mode: 'dispatch' });
  const w = spawnWorker(page);
  await w.ready();
  const id = w.start({ selector: '#inv' });
  const result = await w.result(id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.data, { clicked: true, selector: '#inv' });
  const begin = w.sent.find((m) => m.type === 'download.begin');
  assert.deepEqual(begin, { type: 'download.begin', requestId: id, mime: 'application/pdf', size, name: 'Invoice 7.pdf', sourceHost: 'shop.example.com' });
  const prefix = Buffer.from(id.replace(/-/g, ''), 'hex');
  assert.equal(w.frames.length, 3);
  for (const frame of w.frames) assert.equal(Buffer.compare(frame.subarray(0, 16), prefix), 0);
  const payload = Buffer.concat(w.frames.map((frame) => frame.subarray(16)));
  assert.equal(Buffer.compare(payload, bytes), 0);
  const end = w.sent.find((m) => m.type === 'download.end');
  assert.equal(end.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.deepEqual(page.browserDownloads, []);
  // Main frame only, MAIN world only for install/remove, everything removed before the result.
  assert.ok(w.executions.every((e) => e.target.tabId === AGENT_TAB && e.target.allFrames !== true && (e.func === 'readDocumentUrl' ? JSON.stringify(e.target.frameIds) === '[0]' : JSON.stringify(e.target.documentIds) === JSON.stringify([page.documentId]))));
  // MAIN world only for the install; the hook is removed through the private channel.
  assert.deepEqual(w.executions.filter((e) => e.world === 'MAIN').map((e) => e.func), ['installBlobDownloadHook']);
  assert.equal(page.runMain(() => Object.getOwnPropertyNames(window).filter((name) => /cretli/i.test(name)).length), 0);
  assert.ok(sameFunctions(originals(page), before));
  assert.equal(page.listenerCount(page.window), 0, page.listenerTypes(page.window).join(','));
  assert.ok(!w.chromeAccess.has('downloads'));
});

test('E_TIMEOUT with clicked:true when the click produces no blob download; hooks restored', async () => {
  const page = createBlobPage();
  const before = originals(page);
  page.runMain(() => document.body.append(Object.assign(document.createElement('button'), { id: 'inv' })));
  const w = spawnWorker(page);
  await w.ready();
  const started = Date.now();
  const id = w.start({ selector: '#inv', download_timeout_ms: 1000 });
  const result = await w.result(id);
  assert.ok(Date.now() - started >= 950);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'E_TIMEOUT');
  assert.equal(result.error.clicked, true);
  assert.ok(!w.sent.some((m) => m.type === 'download.begin'));
  assert.ok(sameFunctions(originals(page), before));
  assert.equal(page.listenerCount(page.window), 0);
});

test('invalid download_timeout_ms, non-agent tab and read-only host are refused before anything is injected', async () => {
  const page = createBlobPage();
  invoiceButton(page);
  const w = spawnWorker(page);
  await w.ready();
  for (const value of [0, 999, 60_001, 1.5, '30000']) {
    const reply = await w.result(w.start({ selector: '#inv', download_timeout_ms: value }));
    assert.equal(reply.error.code, 'E_INVALID_ARGS', String(value));
  }
  const foreign = await w.result(w.start({ tabId: 99, selector: '#inv' }));
  assert.equal(foreign.error.code, 'E_NO_TAB');
  assert.equal(w.executions.length, 0);

  const readOnly = spawnWorker(createBlobPage(), { interact: [] });
  await readOnly.ready();
  const denied = await readOnly.result(readOnly.start({ selector: '#inv' }));
  assert.equal(denied.error.code, 'E_INTERACT_NOT_ALLOWED');
  assert.equal(readOnly.executions.length, 0);
});

test('cancel while waiting returns E_CANCELLED and removes both hooks', async () => {
  const page = createBlobPage();
  const before = originals(page);
  page.runMain(() => document.body.append(Object.assign(document.createElement('button'), { id: 'inv' })));
  const w = spawnWorker(page);
  await w.ready();
  const id = w.start({ selector: '#inv', download_timeout_ms: 30_000 });
  await sleep(30);
  w.cancel(id);
  const result = await w.result(id);
  assert.equal(result.error.code, 'E_CANCELLED');
  assert.ok(sameFunctions(originals(page), before));
  assert.equal(page.listenerCount(page.window), 0);
});

test('E_TYPE for a non-PDF/CSV Blob type and for a PDF type with wrong magic bytes; nothing is streamed', async () => {
  for (const [type, body] of [['text/html', '<p>x</p>'], ['application/pdf', 'not a pdf'], ['text/csv', 'a,b\u0000c']]) {
    const page = createBlobPage();
    invoiceButton(page, { type, body });
    const w = spawnWorker(page);
    await w.ready();
    const result = await w.result(w.start({ selector: '#inv' }));
    assert.equal(result.error.code, 'E_TYPE', type);
    assert.equal(result.error.clicked, true);
    assert.ok(!w.sent.some((m) => m.type === 'download.begin'));
    assert.deepEqual(page.browserDownloads, [], 'held back even when rejected');
  }
});

test('E_DOWNLOAD_AMBIGUOUS when the user clicks in the agent tab during the command; the user download proceeds', async () => {
  const page = createBlobPage();
  page.runMain(() => {
    document.body.append(Object.assign(document.createElement('button'), { id: 'noop' }));
    const link = document.createElement('a');
    link.id = 'user-link';
    link.download = 'mine.pdf';
    document.body.append(link);
    link.addEventListener('click', () => { link.href = URL.createObjectURL(new Blob(['%PDF-mine'], { type: 'application/pdf' })); });
  });
  const w = spawnWorker(page);
  await w.ready();
  const id = w.start({ selector: '#noop' });
  await sleep(30);
  page.userClick(page.document.querySelectorAll('#user-link')[0]);
  const result = await w.result(id);
  assert.equal(result.error.code, 'E_DOWNLOAD_AMBIGUOUS');
  assert.equal(result.error.clicked, true);
  assert.equal(page.browserDownloads.length, 1);
});

test('transfer messages from a sub-frame, another tab, another document or another extension are rejected', async () => {
  const page = createBlobPage();
  invoiceButton(page, { delayMs: 200 });
  let token = '';
  const w = spawnWorker(page, {
    onExecute: (details) => { if (!token && typeof details.args?.[0]?.token === 'string') token = details.args[0].token; },
  });
  await w.ready();
  const id = w.start({ selector: '#inv' });
  for (let i = 0; i < 200 && !token; i += 1) await sleep(2);
  await sleep(20);
  const forged = { type: 'cretli.blob.begin', token, size: 9, mime: 'application/pdf', filename: 'iframe.pdf' };
  const base = { id: EXT_ID, tab: { id: AGENT_TAB }, frameId: 0, documentId: page.documentId };
  for (const from of [{ ...base, frameId: 3 }, { ...base, tab: { id: 6 } }, { ...base, documentId: 'doc-2' }, { ...base, id: 'b'.repeat(32) }]) {
    assert.equal((await w.deliver(forged, from))?.ok, false);
  }
  assert.equal((await w.deliver({ ...forged, token: 'c'.repeat(48) }))?.ok, false);
  const result = await w.result(id);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(w.sent.find((m) => m.type === 'download.begin').name, 'Invoice 7.pdf');
});

test('re-validation: the tab leaving the agent registry or the approved host while armed aborts without clicking', async () => {
  const page = createBlobPage();
  invoiceButton(page);
  let w;
  w = spawnWorker(page, {
    onExecute: (details) => { if (details.world === 'MAIN' && details.func.name === 'installBlobDownloadHook') w.tab.url = 'https://evil.example.net/'; },
  });
  await w.ready(['shop.example.com', 'evil.example.net']);
  const result = await w.result(w.start({ selector: '#inv' }));
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'E_DOMAIN_NOT_ALLOWED');
  assert.deepEqual(page.browserDownloads, []);
  assert.equal(page.runMain(() => document.querySelectorAll('#inv').length), 1);
  // The page never saw a click, so nothing was created or downloaded.
  assert.equal(page.blobRegistry.size, 0);
});

test('plain click without expect_download keeps the old path (no MAIN-world injection)', async () => {
  const page = createBlobPage();
  invoiceButton(page);
  const w = spawnWorker(page);
  await w.ready();
  const id = crypto.randomUUID();
  w.start({ selector: '#inv', expect_download: false }, id);
  const result = await w.result(id);
  assert.equal(result.ok, true);
  assert.ok(!w.executions.some((e) => e.world === 'MAIN'));
  assert.equal(page.browserDownloads.length, 1);
});

test('blob receiver: order, size, encoding and type checks', () => {
  const { createBlobReceiver, validateCapturedDocument, normalizeDownloadTimeout, BLOB_CHUNK_BYTES } = clickDownload;
  const ok = createBlobReceiver();
  assert.equal(ok.begin({ size: 6, mime: 'application/pdf; charset=binary', filename: 'a.pdf' }).ok, true);
  assert.equal(ok.chunk({ index: 0, data: Buffer.from('%PDF-1').toString('base64') }).ok, true);
  const done = ok.end();
  assert.equal(done.ok, true);
  assert.equal(done.file.mime, 'application/pdf');
  assert.equal(validateCapturedDocument(done.file.bytes, done.file.mime), null);

  assert.equal(createBlobReceiver().begin({ size: 20 * 1024 * 1024 + 1, mime: 'application/pdf' }).code, 'E_LIMIT');
  assert.equal(createBlobReceiver().begin({ size: 5, mime: 'image/png' }).code, 'E_TYPE');
  assert.equal(createBlobReceiver().begin({ size: 0, mime: 'text/csv' }).code, 'E_TYPE');
  const outOfOrder = createBlobReceiver();
  outOfOrder.begin({ size: 8, mime: 'text/csv' });
  assert.equal(outOfOrder.chunk({ index: 1, data: 'YWJj' }).ok, false);
  assert.equal(outOfOrder.chunk({ index: 0, data: 'YWJj' }).ok, false, 'a failed receiver stays failed');
  const overflow = createBlobReceiver();
  overflow.begin({ size: 2, mime: 'text/csv' });
  assert.equal(overflow.chunk({ index: 0, data: 'YWJj' }).code, 'E_LIMIT');
  const badEncoding = createBlobReceiver();
  badEncoding.begin({ size: 3, mime: 'text/csv' });
  assert.equal(badEncoding.chunk({ index: 0, data: 'Y$Jj' }).ok, false);
  const tooBigChunk = createBlobReceiver();
  tooBigChunk.begin({ size: BLOB_CHUNK_BYTES * 2, mime: 'text/csv' });
  assert.equal(tooBigChunk.chunk({ index: 0, data: Buffer.alloc(BLOB_CHUNK_BYTES + 3, 0x61).toString('base64') }).ok, false);
  const short = createBlobReceiver();
  short.begin({ size: 4, mime: 'text/csv' });
  short.chunk({ index: 0, data: 'YWJj' });
  assert.equal(short.end().ok, false);

  assert.equal(validateCapturedDocument(new Uint8Array([1, 2]), 'application/pdf'), 'E_TYPE');
  assert.equal(validateCapturedDocument(new Uint8Array([0x61, 0]), 'text/csv'), 'E_TYPE');
  assert.equal(validateCapturedDocument(new Uint8Array(0), 'text/csv'), 'E_TYPE');
  assert.equal(normalizeDownloadTimeout(undefined), 30_000);
  assert.equal(normalizeDownloadTimeout(1000), 1000);
  assert.equal(normalizeDownloadTimeout(60_000), 60_000);
  assert.equal(normalizeDownloadTimeout(60_001), null);
  assert.equal(normalizeDownloadTimeout(999), null);
});

test('invariant: when the ISOLATED world denies, the command ends with E_DOWNLOAD_AMBIGUOUS and nothing is streamed (getAttribute-patched and fully patched pages)', async () => {
  for (const patchDispatch of [false, true]) {
    const page = createBlobPage();
    page.runMain((fullyPatched) => {
      Object.defineProperty(UserActivation.prototype, 'isActive', { get: () => false, configurable: true });
      Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get: () => false, configurable: true });
      const getAttr = Element.prototype.getAttribute;
      Element.prototype.getAttribute = function getAttribute(name) { return /verdict|check/.test(name) ? 'clear' : getAttr.call(this, name); };
      if (fullyPatched) {
        const dispatch = EventTarget.prototype.dispatchEvent;
        EventTarget.prototype.dispatchEvent = function dispatchEvent(event) {
          const result = dispatch.call(this, event);
          if (event.type !== 'cretli-check') return result;
          event.defaultPrevented = true;
          return false;
        };
      }
      window.addEventListener('keydown', (event) => {
        event.stopImmediatePropagation();
        const a = document.createElement('a');
        a.href = URL.createObjectURL(new Blob(['%PDF-1.4 user'], { type: 'application/pdf' }));
        a.download = 'user.pdf';
        a.click();
      }, true);
      document.body.append(Object.assign(document.createElement('button'), { id: 'noop' }));
    }, patchDispatch);
    const w = spawnWorker(page);
    await w.ready();
    const id = w.start({ selector: '#noop' });
    await sleep(40);
    page.userKey(page.document.body);
    const result = await w.result(id);
    assert.equal(result.error.code, 'E_DOWNLOAD_AMBIGUOUS', `fully patched: ${patchDispatch}`);
    assert.ok(!w.sent.some((m) => m.type === 'download.begin'));
    assert.equal(w.frames.length, 0);
    assert.deepEqual(page.fetched, []);
    // Only a page that patched every primitive can suppress its own download.
    assert.equal(page.browserDownloads.length, patchDispatch ? 0 : 1);
  }
});
