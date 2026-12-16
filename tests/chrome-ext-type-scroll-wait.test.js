// type_text, scroll and wait_for (leaf 5): the content script on a fake DOM, the
// worker's interact gate, agent cursor and abortable wait loop, the bridge's
// validation / timeouts / sanitization, and the MCP catalog entries.
import './helpers/isolated-data-dir.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as diagnostics from '../extensions/cretli-chrome/diagnostics.js';
import crypto from 'node:crypto';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';
import { createGlowController, GLOW_COLOR, paintGlow } from '../extensions/cretli-chrome/glow.js';
import { AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS, paintAgentCursor } from '../extensions/cretli-chrome/agent-cursor.js';
import { SAFE_MESSAGES, ERROR_CODES, sanitizeError, sanitizeResult } from '../lib/browser/cretli-extension-bridge.js';
import { createChromeExtToolExecutor, CHROME_EXT_MCP_TOOLS } from '../lib/mcp/builtin/chrome-ext-tools.js';
import { createFixture, ctxFor, openShopTab, OWNER } from './helpers/chrome-ext-fixture.js';

const contentSource = fs.readFileSync(new URL('../extensions/cretli-chrome/content-script.js', import.meta.url), 'utf8');
const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PASSWORD_QUERY = 'input[type="password" i], [autocomplete*="password" i]';

// ---------------------------------------------------------------------------
// Fake DOM: capture/bubble dispatch up to window, native value setters on the
// input/textarea prototypes, focus, and page / element scrolling.
// ---------------------------------------------------------------------------
class FakeEvent {
  constructor(type, init = {}) {
    Object.assign(this, init);
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.cancelable = init.cancelable === true;
    this.defaultPrevented = false;
    this.isTrusted = false;
    this.stopped = false;
  }

  preventDefault() { if (this.cancelable) this.defaultPrevented = true; }

  stopPropagation() { this.stopped = true; }
}

class FakeNode {
  constructor() { this.listeners = []; }

  addEventListener(type, fn, capture) { this.listeners.push({ type, fn, capture: capture === true || capture?.capture === true }); }

  removeEventListener(type, fn) { this.listeners = this.listeners.filter((entry) => entry.type !== type || entry.fn !== fn); }
}

function isPasswordLike(el) {
  return String(el.getAttribute?.('autocomplete') || '').toLowerCase().includes('password')
    || (el.tagName === 'INPUT' && String(el.getAttribute('type') || '').toLowerCase() === 'password');
}

function createPage() {
  const win = new FakeNode();
  const doc = new FakeNode();
  const sent = [];

  function dispatch(target, event) {
    const path = [];
    for (let node = target; node; node = node.parentElement) path.push(node);
    path.push(doc, win);
    event.target = target;
    for (const node of [...path].reverse()) {
      for (const entry of node.listeners) if (entry.type === event.type && entry.capture) entry.fn(event);
      if (event.stopped) return !event.defaultPrevented;
    }
    for (const [index, node] of path.entries()) {
      if (index > 0 && !event.bubbles) break;
      for (const entry of node.listeners) if (entry.type === event.type && !entry.capture) entry.fn(event);
      if (event.stopped) break;
    }
    return !event.defaultPrevented;
  }

  class FakeElement extends FakeNode {
    constructor(tag, attrs = {}) {
      super();
      this.tagName = tag.toUpperCase();
      this.nodeType = 1;
      this.attrs = { ...attrs };
      this.children = [];
      this.parentElement = null;
      this.scrollTop = 0;
      this.scrollLeft = 0;
      this.scrollHeight = 0;
      this.clientHeight = 0;
      this.offsetTop = 0;
    }

    getAttribute(name) { return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null; }

    setAttribute(name, value) { this.attrs[name] = String(value); }

    append(...kids) {
      for (const kid of kids) {
        kid.parentElement = this;
        this.children.push(kid);
      }
      return this;
    }

    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter((kid) => kid !== this);
      this.parentElement = null;
    }

    get isConnected() {
      let node = this;
      while (node.parentElement) node = node.parentElement;
      return node === html;
    }

    get id() { return this.attrs.id || ''; }

    descendants() { return this.children.flatMap((kid) => [kid, ...kid.descendants()]); }

    contains(node) { return node === this || this.descendants().includes(node); }

    querySelector(sel) {
      if (sel === PASSWORD_QUERY) return this.descendants().find(isPasswordLike) || null;
      return this.descendants().find((node) => matches(node, sel)) || null;
    }

    focus() { doc.activeElement = this; }

    dispatchEvent(event) { return dispatch(this, event); }

    scrollIntoView(opts) {
      this.scrolledIntoView = opts;
      sandbox.scrollY = Math.max(0, this.offsetTop - 400);
    }

    scrollTo({ top }) { this.scrollTop = Math.max(0, Math.min(top, this.scrollHeight - this.clientHeight)); }

    getBoundingClientRect() { return { left: 10, top: 20, width: 100, height: 30 }; }
  }

  function withValue(Base, tag) {
    class Field extends Base {
      constructor(attrs) {
        super(tag, attrs);
        this._value = '';
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this.disabled = false;
        this.readOnly = false;
      }

      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      }
    }
    return Field;
  }
  class HTMLInputElement extends withValue(FakeElement, 'input') {
    get type() { return String(this.getAttribute('type') || 'text').toLowerCase(); }

    set type(next) { this.setAttribute('type', next); }
  }
  class HTMLTextAreaElement extends withValue(FakeElement, 'textarea') {}
  // Like Chrome: `value` is an own accessor of each element prototype.
  for (const Ctor of [HTMLInputElement, HTMLTextAreaElement]) {
    Object.defineProperty(Ctor.prototype, 'value', {
      configurable: true,
      get() { return this._value; },
      set(next) {
        this._value = String(next);
        this.selectionStart = this._value.length;
        this.selectionEnd = this._value.length;
      },
    });
  }

  function matches(node, sel) {
    if (sel.startsWith('#')) return node.id === sel.slice(1);
    if (sel.startsWith('.')) return String(node.getAttribute('class') || '').split(/\s+/).includes(sel.slice(1));
    if (/[^a-z0-9-]/i.test(sel)) throw new SyntaxError('unsupported selector');
    return node.tagName === sel.toUpperCase();
  }

  const html = new FakeElement('html');
  const body = new FakeElement('body');
  html.append(body);
  html.scrollHeight = 5000;
  html.clientHeight = 800;
  Object.assign(doc, {
    documentElement: html,
    scrollingElement: html,
    body,
    activeElement: body,
    URL: 'https://shop.example.com/',
    contains: (node) => html.contains(node),
    querySelectorAll: (sel) => html.descendants().filter((node) => matches(node, sel)),
    querySelector: (sel) => html.querySelector(sel),
  });
  Object.defineProperty(body, 'innerText', { get: () => body.descendants().map((node) => node.text || '').join(' ') });

  const sandbox = {
    document: doc,
    location: { href: 'https://shop.example.com/', origin: 'https://shop.example.com' },
    crypto: globalThis.crypto,
    chrome: { runtime: { sendMessage: async (message) => { sent.push(JSON.parse(JSON.stringify(message))); } } },
    Event: FakeEvent,
    KeyboardEvent: class extends FakeEvent {},
    InputEvent: class extends FakeEvent {},
    HTMLInputElement,
    HTMLTextAreaElement,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    scrollTo: ({ top }) => { sandbox.scrollY = Math.max(0, Math.min(top, html.scrollHeight - 800)); },
    addEventListener: (type, fn, capture) => win.addEventListener(type, fn, capture),
    removeEventListener: (type, fn) => win.removeEventListener(type, fn),
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.runInNewContext(contentSource, sandbox);
  const ext = sandbox.__cretliExt;

  /** Records every keyboard/input event reaching `el` with the field value at that moment. */
  function record(el) {
    const log = [];
    for (const type of ['keydown', 'keypress', 'beforeinput', 'input', 'keyup']) {
      el.addEventListener(type, (event) => log.push(`${type}:${event.key ?? event.data ?? ''}:${el.value ?? ''}`));
    }
    return log;
  }

  return { sandbox, doc, body, html, win, ext, sent, record, FakeElement, HTMLInputElement, HTMLTextAreaElement };
}

// ---------------------------------------------------------------------------
// AC1: content script typing
// ---------------------------------------------------------------------------
test('AC1: every character fires keydown, keypress, beforeinput, input, keyup in order and the value changes through the native setter', () => {
  const page = createPage();
  const input = new page.HTMLInputElement({ id: 'q' });
  page.body.append(input);
  // React-style value tracker on the instance: a plain `el.value = x` would go through it.
  let trackerWrites = 0;
  Object.defineProperty(input, 'value', {
    configurable: true,
    get() { return Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value').get.call(this); },
    set(next) { trackerWrites += 1; Object.getOwnPropertyDescriptor(page.HTMLInputElement.prototype, 'value').set.call(this, next); },
  });
  const log = page.record(input);
  const out = page.ext.typeText({ selector: '#q', text: 'ab' });
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { typed: 2, keys: 0, selector: '#q' });
  assert.deepEqual(log, [
    'keydown:a:', 'keypress:a:', 'beforeinput:a:', 'input:a:a', 'keyup:a:a',
    'keydown:b:a', 'keypress:b:a', 'beforeinput:b:a', 'input:b:ab', 'keyup:b:ab',
  ]);
  assert.equal(input.value, 'ab');
  assert.equal(trackerWrites, 0, 'the native prototype setter bypasses the instance tracker');
  assert.equal(page.doc.activeElement, input, 'the field is focused before typing');
});

test('clear:true empties the field first so typed text replaces the content', () => {
  const page = createPage();
  const input = new page.HTMLInputElement({ id: 'q' });
  input.value = 'old text';
  page.body.append(input);
  const log = page.record(input);
  const out = page.ext.typeText({ selector: '#q', text: 'new', clear: true });
  assert.deepEqual(JSON.parse(JSON.stringify(out)), { typed: 3, keys: 0, cleared: true, selector: '#q' });
  assert.equal(input.value, 'new');
  assert.ok(log.some((line) => line.startsWith('beforeinput:')) && log.some((line) => line.startsWith('input:')), 'clearing fires beforeinput and input');
  assert.equal(page.ext.typeText({ selector: '#q', clear: true }).cleared, true, 'clear alone is a valid command');
  assert.equal(input.value, '');
  assert.equal(page.ext.typeText({ selector: '#q', text: 'x', clear: 'yes' }).error, 'E_INVALID_ARGS');
});

test('AC1: a cancelled beforeinput or keydown leaves the value alone (no input event)', () => {
  const page = createPage();
  const input = new page.HTMLInputElement({ id: 'q' });
  page.body.append(input);
  const log = page.record(input);
  input.addEventListener('beforeinput', (event) => { if (event.data === 'x') event.preventDefault(); });
  input.addEventListener('keydown', (event) => { if (event.key === 'y') event.preventDefault(); });
  page.ext.typeText({ selector: '#q', text: 'axyb' });
  assert.equal(input.value, 'ab');
  assert.ok(!log.includes('input:x:ax') && !log.some((line) => line.startsWith('input:x')));
  assert.ok(!log.some((line) => line.startsWith('keypress:y') || line.startsWith('beforeinput:y')), 'cancelled keydown skips keypress and beforeinput');
  assert.ok(log.includes('keyup:y:a'), 'keyup still fires');
});

test('AC1: whitelisted special keys work (Backspace, arrows, Enter in a textarea); any other key is refused', () => {
  const page = createPage();
  const area = new page.HTMLTextAreaElement({ id: 'note' });
  page.body.append(area);
  const out = page.ext.typeText({ selector: '#note', text: 'abc', keys: ['Backspace', 'ArrowLeft', 'Enter', 'ArrowRight', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown'] });
  assert.equal(out.keys, 8);
  assert.equal(area.value, 'a\nb');
  for (const key of ['F5', 'Delete', 'Control', 'a', 'enter', '']) {
    const before = area.value;
    const log = page.record(area);
    assert.equal(page.ext.typeText({ selector: '#note', text: 'z', keys: [key] }).error, 'E_INVALID_ARGS', key);
    assert.equal(area.value, before, 'nothing is typed when a key is refused');
    assert.deepEqual(log, []);
  }
  assert.equal(page.ext.typeText({ selector: '#note', text: 'a\tb' }).error, 'E_INVALID_ARGS', 'control characters other than newline are refused');
  assert.equal(page.ext.typeText({ selector: '#note', text: 'x'.repeat(2001) }).error, 'E_LIMIT');
  assert.equal(page.ext.typeText({ selector: '#note', text: '' }).error, 'E_INVALID_ARGS');
  // Enter in a single-line input inserts nothing and never submits.
  const input = new page.HTMLInputElement({ id: 'one' });
  page.body.append(input);
  page.ext.typeText({ selector: '#one', text: 'ok', keys: ['Enter'] });
  assert.equal(input.value, 'ok');
});

test('AC1: password fields are refused with E_FIELD_FORBIDDEN (type, autocomplete, nested, focus delegation, type flipped mid-typing)', () => {
  const page = createPage();
  const pw = new page.HTMLInputElement({ id: 'pw', type: 'password' });
  const pwUpper = new page.HTMLInputElement({ id: 'pw2', type: 'PASSWORD' });
  const current = new page.HTMLInputElement({ id: 'cur', autocomplete: 'current-password' });
  const fresh = new page.HTMLTextAreaElement({ id: 'new', autocomplete: 'username new-password' });
  const wrapper = new page.FakeElement('div', { id: 'wrap' });
  wrapper.append(new page.HTMLInputElement({ type: 'password' }));
  page.body.append(pw, pwUpper, current, fresh, wrapper);
  for (const id of ['pw', 'pw2', 'cur', 'new', 'wrap']) {
    const log = page.record(page.doc.querySelector(`#${id}`));
    assert.equal(page.ext.typeText({ selector: `#${id}`, text: 'secret' }).error, 'E_FIELD_FORBIDDEN', id);
    assert.deepEqual(log, [], `${id}: no event reaches the field`);
  }
  assert.equal(pw.value, '');
  assert.equal(current.value, '');

  // Focus delegated into an open shadow root that holds a password field.
  const host = new page.FakeElement('x-login', { id: 'host' });
  const inner = new page.HTMLInputElement({ type: 'password' });
  host.shadowRoot = { activeElement: inner, querySelector: () => null };
  page.body.append(host);
  assert.equal(page.ext.typeText({ selector: '#host', text: 'x' }).error, 'E_FIELD_FORBIDDEN');

  // The page turns the field into a password field while the agent types.
  const flip = new page.HTMLInputElement({ id: 'flip' });
  page.body.append(flip);
  flip.addEventListener('keydown', (event) => { if (event.key === 'c') flip.type = 'password'; });
  assert.equal(page.ext.typeText({ selector: '#flip', text: 'abcd' }).error, 'E_FIELD_FORBIDDEN');
  assert.equal(flip.value, 'ab', 'typing stops before the first character after the flip');
});

test('AC1 + leaf 4: a typed Escape is synthetic (isTrusted false) and never stops the agent', () => {
  const page = createPage();
  const input = new page.HTMLInputElement({ id: 'q' });
  page.body.append(input);
  const seen = [];
  page.win.addEventListener('keydown', (event) => seen.push({ key: event.key, trusted: event.isTrusted }), true);
  assert.equal(page.ext.typeText({ selector: '#q', keys: ['Escape'] }).keys, 1);
  assert.deepEqual(seen, [{ key: 'Escape', trusted: false }], 'the Escape reached the window-level stop listener');
  assert.deepEqual(page.sent, [], 'no stop-agent message');
});

// ---------------------------------------------------------------------------
// AC2: scroll and wait_for in the content script
// ---------------------------------------------------------------------------
test('AC2: scroll to an element, by delta, to the bottom, and inside a container changes the position', () => {
  const page = createPage();
  const row = new page.FakeElement('div', { id: 'row' });
  row.offsetTop = 2400;
  const list = new page.FakeElement('div', { id: 'list' });
  list.scrollHeight = 3000;
  list.clientHeight = 500;
  page.body.append(row, list);

  const toRow = page.ext.scrollPage({ selector: '#row' });
  assert.equal(toRow.target, 'page');
  assert.equal(toRow.y, 2000);
  assert.equal(toRow.height, 5000);
  assert.deepEqual(JSON.parse(JSON.stringify(row.scrolledIntoView)), { block: 'center', inline: 'nearest', behavior: 'instant' });

  assert.equal(page.ext.scrollPage({ delta_y: -500 }).y, 1500);
  const bottom = page.ext.scrollPage({ to: 'bottom' });
  assert.equal(bottom.y, 4200);
  assert.equal(bottom.at_end, true);
  assert.equal(page.ext.scrollPage({ to: 'top' }).y, 0);

  const inside = page.ext.scrollPage({ selector: '#list', to: 'bottom' });
  assert.deepEqual(JSON.parse(JSON.stringify(inside)), {
    scrolled: true, target: 'element', x: 0, y: 2500, height: 3000, viewport_height: 500, at_end: true, selector: '#list',
  });
  assert.equal(page.ext.scrollPage({}).error, 'E_INVALID_ARGS');
  assert.equal(page.ext.scrollPage({ selector: '#missing' }).error, 'E_SELECTOR');
});

test('AC2: waitCheck reports presence of a selector or text without returning page text', () => {
  const page = createPage();
  assert.deepEqual(JSON.parse(JSON.stringify(page.ext.waitCheck({ selector: '.row' }))), { present: false, matches: 0 });
  const spinner = new page.FakeElement('div', { class: 'spinner' });
  page.body.append(spinner);
  assert.equal(page.ext.waitCheck({ selector: '.spinner' }).present, true);
  spinner.remove();
  assert.equal(page.ext.waitCheck({ selector: '.spinner' }).present, false);
  const note = new page.FakeElement('p');
  note.text = 'Invoices   LOADED';
  page.body.append(note);
  const found = page.ext.waitCheck({ text: 'invoices loaded' });
  assert.deepEqual(JSON.parse(JSON.stringify(found)), { present: true });
  assert.equal(page.ext.waitCheck({ selector: 'a[b' }).error, 'E_SELECTOR');
});

// ---------------------------------------------------------------------------
// Worker: interact gate, agent cursor, abortable wait loop (real timers)
// ---------------------------------------------------------------------------
const EXT_ID = 'a'.repeat(32);
const POPUP = { id: EXT_ID, url: `chrome-extension://${EXT_ID}/popup.html` };

async function spawnWorker({ interact = ['shop.example.com'], ext: extOverrides = {}, networkPermission = true } = {}) {
  const calls = [];
  const scriptCalls = [];
  const sent = [];
  const onRuntime = [];
  const glowPending = new Set();
  const glowTimers = new Map();
  let glowTimerId = 1;
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(payload) { sent.push(JSON.parse(payload)); }
    close() { this.readyState = 3; }
  }
  const sessionData = { [AGENT_TABS_STORAGE_KEY]: { version: 1, entries: [{ tabId: 1, openerTabId: null, createdAt: 1 }] } };
  const localData = { installId: 'inst-1', token: 'tok-1' };
  const tab = { id: 1, windowId: 1, url: 'https://shop.example.com/', title: 'Shop', active: true, status: 'complete' };
  const area = (data) => ({
    get: async (key) => (typeof key === 'string' ? (key in data ? { [key]: structuredClone(data[key]) } : {}) : structuredClone(data)),
    set: async (values) => { Object.assign(data, structuredClone(values)); },
    remove: async (keys) => { for (const key of [keys].flat()) delete data[key]; },
  });
  const sandbox = {};
  // The main-frame document of tab 1: its documentId, URL and whether the content script is in it.
  const page = { doc: { id: 'doc-1', url: tab.url, hasExt: true }, before: null, after: null };
  const updatedListeners = new Set();
  const chrome = {
    storage: { local: area(localData), session: area(sessionData) },
    permissions: { contains: async (request) => request.permissions ? networkPermission : true, getAll: async () => ({ origins: [] }) },
    tabs: {
      get: async (id) => { if (id !== 1) throw new Error('no tab'); return { ...tab }; },
      query: async () => [{ ...tab }],
      onCreated: { addListener() {} }, onRemoved: { addListener() {} }, onReplaced: { addListener() {} },
      onUpdated: { addListener(fn) { updatedListeners.add(fn); }, removeListener(fn) { updatedListeners.delete(fn); } },
      onActivated: { addListener() {} },
    },
    scripting: {
      // Like Chrome: a documentIds target runs only in that document, else the call fails.
      executeScript: async (details) => {
        await page.before?.(details);
        const doc = page.doc;
        const record = {
          world: details.world,
          target: structuredClone(details.target),
          files: details.files ? [...details.files] : null,
          func: details.func ? (details.func === paintGlow ? 'paintGlow' : details.func === paintAgentCursor ? 'paintAgentCursor' : details.func.name || 'anonymous') : null,
          args: details.args ? structuredClone(details.args) : null,
          docId: doc.id,
          refused: false,
        };
        scriptCalls.push(record);
        if (details.target?.documentIds && !details.target.documentIds.includes(doc.id)) {
          record.refused = true;
          throw new Error('No document with id');
        }
        if (details.func?.name === 'readDocumentUrl' && page.identityUnavailable) return [];
        if (details.files) { calls.push(`inject:${doc.id}`); doc.hasExt = true; return [{ result: undefined, documentId: doc.id }]; }
        if (details.func === paintGlow) {
          calls.push(`glow:${details.args?.[0] ? 'on' : 'off'}:${doc.id}`);
          return [{ result: undefined, documentId: doc.id }];
        }
        if (details.func === paintAgentCursor) {
          calls.push(`cursor:${details.args[0].action}:${details.args[0].label || ''}`);
          return [{ result: { shown: true, moveMs: 0 }, documentId: doc.id }];
        }
        if (details.func.name === 'readDocumentUrl') calls.push(`identity:${doc.id}`);
        if (details.func.name === 'check') calls.push(`check:${doc.id}`);
        sandbox.__cretliExt = doc.hasExt ? ext : undefined;
        const result = await details.func(...(details.args || []));
        await page.after?.(details);
        return [{ result, documentId: doc.id }];
      },
    },
    runtime: {
      id: EXT_ID,
      getURL: (path) => `chrome-extension://${EXT_ID}/${path}`,
      getManifest: () => ({ version: '0.2.14' }),
      sendMessage: async () => {},
      onMessage: { addListener(fn) { onRuntime.push(fn); } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} }, reload() {},
    },
    commands: { onCommand: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  // The fake page API the worker's injected functions call through `globalThis.__cretliExt`.
  const ext = {
    targetRect: () => { calls.push('probe'); return { rect: { x: 1, y: 2, w: 3, h: 4 } }; },
    typeText: (opts) => { calls.push(`action:typeText:${opts.text}`); return { typed: opts.text.length, keys: opts.keys.length, selector: opts.selector }; },
    scrollPage: () => { calls.push('action:scrollPage'); return { scrolled: true, target: 'page', x: 0, y: 900, height: 5000, viewport_height: 800, at_end: false }; },
    click: () => { calls.push('action:click'); return { clicked: true }; },
    waitCheck: () => ({ present: false }),
    ...extOverrides,
  };
  sandbox.__cretliExt = ext;
  Object.defineProperty(sandbox, 'location', { get: () => ({ href: page.doc.url }) });
  // Exercise the real glow controller and worker execute callback; track async work and
  // keep idle timers controlled so tests never wait 6 s for glow cleanup.
  const trackedGlowController = (opts) => createGlowController({
    ...opts,
    execute: (tabId, on) => {
      const p = Promise.resolve().then(() => opts.execute(tabId, on));
      const settled = p.catch(() => {});
      glowPending.add(settled);
      settled.finally(() => glowPending.delete(settled));
      return p;
    },
    setTimeoutFn: (fn) => {
      const id = glowTimerId++;
      glowTimers.set(id, fn);
      return id;
    },
    clearTimeoutFn: (id) => { glowTimers.delete(id); },
  });
  Object.assign(sandbox, {
    ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, chrome,
    createGlowController: trackedGlowController, GLOW_COLOR, paintGlow,
    paintAgentCursor, AGENT_CURSOR_LABELS, AGENT_CURSOR_MOVE_MS,
    WebSocket: Socket, URL, AbortController, DOMException, TextEncoder, Uint8Array, Blob,
    setTimeout, clearTimeout, crypto,
  });
  const pageListeners = new Map();
  const originalConsole = Object.fromEntries(['error', 'warn', 'info', 'log'].map((level) => [level, () => {}]));
  Object.assign(sandbox, {
    console: { ...originalConsole },
    addEventListener: (type, fn) => pageListeners.set(type, fn),
    removeEventListener: (type) => pageListeners.delete(type),
    performance: { now: () => 0, interactionCount: 0, getEntriesByType: () => [] },
    PerformanceObserver: class { static supportedEntryTypes = []; },
  });
  for (const [name, fn] of Object.entries(diagnostics)) sandbox[name] = vm.runInNewContext(`(${fn.toString()})`, sandbox);
  const networkEvents = () => {
    const listeners = new Set();
    return { listeners, addListener(fn) { listeners.add(fn); }, removeListener(fn) { listeners.delete(fn); } };
  };
  chrome.webRequest = { onBeforeRequest: networkEvents(), onCompleted: networkEvents(), onErrorOccurred: networkEvents() };
  vm.runInNewContext(workerSource, sandbox);
  await tick();
  await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed: ['shop.example.com'], interact, stopped: false }) });
  for (let i = 0; i < 5; i += 1) await tick();
  let seq = 1;
  return {
    calls, scriptCalls, sent, tab, ext, page, sandbox, originalConsole, pageListeners, webRequest: chrome.webRequest,
    /** Waits for all in-flight real glow executions to settle. */
    async flushGlow() {
      for (let i = 0; i < 10; i += 1) {
        if (glowPending.size === 0) await tick();
        if (glowPending.size === 0) break;
        await Promise.allSettled([...glowPending]);
      }
    },
    /** Fires all pending glow idle timers (turning glow off). */
    fireGlowIdle() {
      const fns = [...glowTimers.values()];
      glowTimers.clear();
      fns.forEach((fn) => fn());
    },
    /** The tab commits a new main-frame document on `url` (without the content script). */
    navigate(url, id) {
      page.doc = { id, url, hasExt: false };
      tab.url = url;
    },
    fireUpdated(info) { for (const fn of [...updatedListeners]) fn(1, info, { ...tab }); },
    updatedListenerCount: () => updatedListeners.size,
    async cmd(name, args) {
      const id = `cmd-${seq++}`;
      void socket.onmessage({ data: JSON.stringify({ type: 'cmd', id, name, args }) });
      for (;;) {
        const reply = sent.find((m) => m.type === 'result' && m.id === id);
        if (reply) return reply;
        await sleep(5);
      }
    },
    stop() {
      return new Promise((resolve) => {
        for (const fn of onRuntime) if (fn({ type: messaging.COMMAND_TYPE, command: 'stop-agent' }, POPUP, resolve) === true) return;
      });
    },
  };
}

test('worker: type_text shows the "Wpisuję" cursor before typing; type_text and scroll need interact, wait_for does not', async () => {
  const w = await spawnWorker();
  const typed = await w.cmd('type_text', { tabId: 1, selector: '#q', text: 'abc', keys: ['Enter'] });
  assert.equal(typed.ok, true, JSON.stringify(typed.error));
  assert.deepEqual(w.calls.filter((call) => call.startsWith('cursor') || call.startsWith('action')),
    ['cursor:show:Wpisuję', 'action:typeText:abc']);
  const scrolled = await w.cmd('scroll', { tabId: 1, to: 'bottom' });
  assert.equal(scrolled.ok, true);
  assert.equal(scrolled.data.y, 900);

  const readOnly = await spawnWorker({ interact: [], ext: { waitCheck: () => ({ present: true, matches: 1 }) } });
  assert.equal((await readOnly.cmd('type_text', { tabId: 1, selector: '#q', text: 'a', keys: [] })).error.code, 'E_INTERACT_NOT_ALLOWED');
  assert.equal((await readOnly.cmd('scroll', { tabId: 1, to: 'bottom' })).error.code, 'E_INTERACT_NOT_ALLOWED');
  assert.ok(!readOnly.calls.some((call) => call.startsWith('action')), 'no page action on a read-only host');
  const waited = await readOnly.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 1000 });
  assert.equal(waited.ok, true, JSON.stringify(waited.error));
  assert.deepEqual(waited.data.matches, 1);
});

test('worker waits for the virtual pointer to arrive before clicking', async () => {
  const w = await spawnWorker();
  let arrive;
  let entered;
  const arrival = new Promise((resolve) => { arrive = resolve; });
  const moving = new Promise((resolve) => { entered = resolve; });
  w.page.before = (details) => {
    if (details.func === paintAgentCursor && details.args?.[0]?.action === 'show') {
      entered();
      return arrival;
    }
  };
  const pending = w.cmd('click', { tabId: 1, selector: '#target' });
  await moving;
  assert.ok(!w.calls.includes('action:click'), 'the target cannot activate while the pointer is moving');
  arrive();
  assert.equal((await pending).ok, true);
  assert.ok(w.calls.includes('action:click'));
  const painted = w.scriptCalls.find((call) => call.func === 'paintAgentCursor' && call.args?.[0]?.action === 'show');
  assert.equal(painted.args[0].motion, 'full', 'the user-visible pointer explicitly requests animated travel');
});

test('AC2 worker: wait_for ends when the element appears or disappears, and with E_TIMEOUT after timeout_ms', async () => {
  let polls = 0;
  const w = await spawnWorker({ ext: { waitCheck: () => { polls += 1; return { present: polls >= 3, matches: polls >= 3 ? 2 : 0 }; } } });
  const appeared = await w.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 5000 });
  assert.equal(appeared.ok, true, JSON.stringify(appeared.error));
  assert.equal(appeared.data.met, true);
  assert.equal(appeared.data.matches, 2);
  assert.equal(polls, 3);

  let spinner = 2;
  w.ext.waitCheck = () => { spinner -= 1; return { present: spinner > 0 }; };
  const gone = await w.cmd('wait_for', { tabId: 1, selector: '.spinner', gone: true, timeout_ms: 5000 });
  assert.equal(gone.ok, true);
  assert.equal(gone.data.gone, true);

  w.ext.waitCheck = () => ({ present: false });
  const started = Date.now();
  const timedOut = await w.cmd('wait_for', { tabId: 1, text: 'never', gone: false, timeout_ms: 1000 });
  assert.equal(timedOut.error.code, 'E_TIMEOUT');
  assert.ok(Date.now() - started >= 950, 'waits the whole timeout');
  assert.equal((await w.cmd('wait_for', { tabId: 1, selector: '.x', timeout_ms: 999 })).error.code, 'E_INVALID_ARGS');
  assert.equal((await w.cmd('wait_for', { tabId: 1, timeout_ms: 1000 })).error.code, 'E_INVALID_ARGS');
});

test('AC2 worker: wait_for navigation ends when the tab finishes loading', async () => {
  let polls = 0;
  const w = await spawnWorker();
  const realGet = w.tab;
  const baseline = w.updatedListenerCount(); // the worker's own permanent listener
  const pending = w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 5000 });
  // The navigation starts after the command and finishes a moment later.
  setTimeout(() => { realGet.status = 'loading'; realGet.url = 'https://shop.example.com/next'; }, 50);
  setTimeout(() => { realGet.status = 'complete'; realGet.title = 'Next'; polls += 1; }, 400);
  const done = await pending;
  assert.equal(done.ok, true, JSON.stringify(done.error));
  assert.equal(done.data.navigated, true);
  assert.equal(done.data.url, 'https://shop.example.com/next');
  assert.equal(polls, 1);
  assert.equal(w.updatedListenerCount(), baseline, 'the wait_for tabs.onUpdated listener is removed');
});

test('L5-NAV: navigation:true needs an observed navigation; a later one (> 1 s) succeeds, none ends with E_TIMEOUT', async () => {
  const w = await spawnWorker();
  const baseline = w.updatedListenerCount();
  let started = Date.now();
  const none = await w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 1500 });
  assert.equal(none.error?.code, 'E_TIMEOUT', 'a complete tab without any navigation is not a finished navigation');
  assert.ok(Date.now() - started >= 1400);

  started = Date.now();
  const pending = w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 5000 });
  setTimeout(() => { w.tab.status = 'loading'; }, 1500);
  setTimeout(() => { w.tab.status = 'complete'; w.tab.url = 'https://shop.example.com/later'; }, 1800);
  const later = await pending;
  assert.equal(later.ok, true, JSON.stringify(later.error));
  assert.equal(later.data.navigated, true);
  assert.ok(later.data.elapsed_ms >= 1500, 'waited for the delayed navigation');
  assert.equal(later.data.url, 'https://shop.example.com/later');

  // A quick reload between two polls is seen only through tabs.onUpdated.
  const quick = w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 3000 });
  setTimeout(() => w.fireUpdated({ status: 'loading' }), 100);
  const reloaded = await quick;
  assert.equal(reloaded.ok, true, JSON.stringify(reloaded.error));
  assert.equal(w.updatedListenerCount(), baseline);
});

test('navigation wait recognizes and consumes a fast navigation after an interaction', async () => {
  for (const reload of [false, true]) {
    const w = await spawnWorker();
    assert.equal((await w.cmd('click', { tabId: 1, selector: '#next' })).ok, true);
    if (!reload) w.navigate('https://shop.example.com/next', 'doc-2');
    w.fireUpdated({ status: 'loading' });
    w.fireUpdated({ status: 'complete' });
    const done = await w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 1000 });
    assert.equal(done.ok, true, JSON.stringify(done.error));
    assert.ok(done.data.elapsed_ms < 500, 'already completed navigation returns immediately');
    const again = await w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 1000 });
    assert.equal(again.error?.code, 'E_TIMEOUT', 'the same navigation cannot satisfy another wait');
  }
});

test('navigation before an interaction and expired interaction baselines do not satisfy waits', async () => {
  const w = await spawnWorker();
  w.fireUpdated({ status: 'loading' });
  w.fireUpdated({ status: 'complete' });
  assert.equal((await w.cmd('click', { tabId: 1, selector: '#stay' })).ok, true);
  assert.equal((await w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 1000 })).error?.code, 'E_TIMEOUT');
  w.fireUpdated({ status: 'loading' });
  vm.runInNewContext('interactionNavigations.get(1).at -= 60001', w.sandbox);
  assert.equal((await w.cmd('wait_for', { tabId: 1, navigation: true, timeout_ms: 1000 })).error?.code, 'E_TIMEOUT');
});

test('L5-F2: a positive probe that arrives after timeout_ms ends with E_TIMEOUT, not met', async () => {
  const w = await spawnWorker({ ext: { waitCheck: () => new Promise((resolve) => setTimeout(() => resolve({ present: true, matches: 1 }), 1500)) } });
  const started = Date.now();
  const late = await w.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 1000 });
  assert.equal(late.error?.code, 'E_TIMEOUT', JSON.stringify(late));
  assert.ok(Date.now() - started < 1400, 'the slow probe does not extend the wait');
});

const EVIL = 'https://evil.example.net/';

test('L5-F1: host changes between tabAccess and the probe: nothing runs on the unapproved host and the wait fails closed', async () => {
  let reads = 0;
  const w = await spawnWorker({ ext: { waitCheck: () => { reads += 1; return { present: false }; } } });
  // tabs.get still reports the approved URL, but the frame already shows host B.
  w.page.before = (details) => { if (details.func?.name === 'readDocumentUrl') w.page.doc = { id: 'doc-B', url: EVIL, hasExt: true }; };
  const result = await w.cmd('wait_for', { tabId: 1, selector: '.spinner', gone: true, timeout_ms: 3000 });
  assert.equal(result.error?.code, 'E_DOMAIN_NOT_ALLOWED', JSON.stringify(result));
  assert.equal(reads, 0, 'no condition is read on host B');
  assert.ok(!w.calls.some((call) => call === 'check:doc-B' || call === 'inject:doc-B'), w.calls.join());
});

test('L5-F1: host changes between the missing probe and the re-injection: no injection into B, no result', async () => {
  let reads = 0;
  const w = await spawnWorker({ ext: { waitCheck: () => { reads += 1; return { present: false }; } } });
  w.page.doc.hasExt = false;
  w.page.before = (details) => { if (details.files) w.navigate(EVIL, 'doc-B'); };
  const result = await w.cmd('wait_for', { tabId: 1, text: 'loading', gone: true, timeout_ms: 3000 });
  assert.equal(result.error?.code, 'E_DOMAIN_NOT_ALLOWED', JSON.stringify(result));
  assert.equal(reads, 0);
  assert.ok(!w.calls.some((call) => call.endsWith(':doc-B') && !call.startsWith('identity')), w.calls.join());
  assert.ok(!w.calls.includes('inject:doc-B'));
});

test('L5-F1: host changes during the probe: the result is discarded and the wait fails closed', async () => {
  const w = await spawnWorker({ ext: { waitCheck: () => ({ present: false }) } });
  // The spinner is "gone" in doc-1, but the tab has moved to host B before the result is accepted.
  w.page.after = (details) => { if (details.func?.name === 'check') w.navigate(EVIL, 'doc-B'); };
  const result = await w.cmd('wait_for', { tabId: 1, selector: '.spinner', gone: true, timeout_ms: 3000 });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'E_DOMAIN_NOT_ALLOWED');
});

test('L5-F1: a new document on the same approved host gets the content script pinned to it and is read normally', async () => {
  let polls = 0;
  const w = await spawnWorker({ ext: { waitCheck: () => { polls += 1; return { present: polls >= 2, matches: 1 }; } } });
  w.page.after = (details) => {
    if (details.func?.name === 'check' && polls === 1) {
      w.page.after = null;
      w.navigate('https://shop.example.com/page-2', 'doc-2');
    }
  };
  const result = await w.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 5000 });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.ok(w.calls.includes('inject:doc-2'), w.calls.join());
  assert.ok(w.calls.includes('check:doc-2'));
});

test('L5-F1 glow: approved agent tab gets pinned content script + glow; unapproved navigation receives neither', async () => {
  // 1. Approved host: glow pins both file injection and paintGlow(true) to documentIds.
  const okWorker = await spawnWorker();
  okWorker.page.doc.hasExt = false;
  const state = await okWorker.cmd('page_state', { tabId: 1 });
  assert.equal(state.ok, true);
  await okWorker.flushGlow();
  assert.ok(okWorker.calls.includes('inject:doc-1'), okWorker.calls.join());
  assert.ok(okWorker.calls.includes('glow:on:doc-1'), okWorker.calls.join());
  const glowOnCalls = okWorker.scriptCalls.filter((c) => c.files || (c.func === 'paintGlow' && c.args?.[0] === true));
  assert.ok(glowOnCalls.length >= 2);
  for (const call of glowOnCalls) {
    assert.deepEqual(call.target, { tabId: 1, documentIds: ['doc-1'] }, JSON.stringify(call));
  }
  // Idle off removes glow without injecting content scripts.
  okWorker.fireGlowIdle();
  await okWorker.flushGlow();
  assert.ok(okWorker.calls.includes('glow:off:doc-1'), okWorker.calls.join());
  const offIndex = okWorker.scriptCalls.findIndex((c) => c.func === 'paintGlow' && c.args?.[0] === false);
  assert.ok(offIndex >= 0);
  assert.ok(!okWorker.scriptCalls.slice(offIndex).some((c) => c.files), 'glow off must not inject scripts');

  // 2. Navigation to unapproved host before glow reads location.href (Chrome host permission still granted).
  const w1 = await spawnWorker({ ext: { waitCheck: () => ({ present: false }) } });
  w1.page.doc.hasExt = false;
  w1.page.before = (details) => {
    if (details.func?.name === 'readDocumentUrl') w1.page.doc = { id: 'doc-B', url: EVIL, hasExt: false };
  };
  const r1 = await w1.cmd('wait_for', { tabId: 1, selector: '.spinner', gone: true, timeout_ms: 2000 });
  await w1.flushGlow();
  assert.equal(r1.error?.code, 'E_DOMAIN_NOT_ALLOWED', JSON.stringify(r1));
  assert.ok(!w1.calls.some((call) => call === 'inject:doc-B' || call === 'glow:on:doc-B' || call === 'check:doc-B'), w1.calls.join());
  assert.deepEqual(w1.scriptCalls.filter((c) => c.files || (c.func === 'paintGlow' && c.args?.[0] === true)), [], 'no files or paintGlow(true) call on unapproved host');

  // 3. Navigation to unapproved host after glow validated doc-1, right before file injection.
  const w2 = await spawnWorker();
  w2.page.doc.hasExt = false;
  w2.page.before = (details) => {
    if (details.files) w2.navigate(EVIL, 'doc-B');
  };
  const r2 = await w2.cmd('page_state', { tabId: 1 });
  assert.equal(r2.ok, true);
  await w2.flushGlow();
  assert.ok(!w2.calls.some((call) => call === 'inject:doc-B' || call === 'glow:on:doc-B'), w2.calls.join());
  assert.deepEqual(
    w2.scriptCalls.filter((c) => !c.refused && (c.files || (c.func === 'paintGlow' && c.args?.[0] === true)) && c.docId === 'doc-B'),
    [],
    'pinned documentIds refuses file injection and paintGlow on doc-B',
  );
  assert.ok(
    w2.scriptCalls.filter((c) => c.files || (c.func === 'paintGlow' && c.args?.[0] === true)).every((c) => Array.isArray(c.target?.documentIds)),
    'no tabId-only file or paintGlow(true) injection',
  );
});

const pinnedCommands = [
  ['type_text', 'typeText', { selector: '#q', text: 'a', keys: [] }],
  ['scroll', 'scrollPage', { to: 'bottom' }],
  ['click', 'click', { selector: '#buy' }],
];

for (const [command, method, args] of pinnedCommands) {
  for (const phase of ['injection', 'action']) {
    test(`R3A1-F2: ${command} refuses navigation after validation before ${phase}`, async () => {
      const w = await spawnWorker();
      let changed = false;
      w.page.before = (details) => {
        if (!changed && (phase === 'injection' ? details.files : details.args?.[0] === method)) {
          changed = true;
          w.navigate(EVIL, 'doc-B');
        }
      };
      const result = await w.cmd(command, { tabId: 1, ...args });
      await w.flushGlow();
      assert.equal(changed, true, 'the race was exercised');
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'E_INTERNAL');
      assert.ok(!w.calls.some((c) => c.startsWith('action:')), w.calls.join());
      const pageCalls = w.scriptCalls.filter((c) => c.func !== 'readDocumentUrl');
      assert.ok(pageCalls.length > 0);
      assert.ok(pageCalls.every((c) => JSON.stringify(c.target) === JSON.stringify({ tabId: 1, documentIds: ['doc-1'] })), JSON.stringify(pageCalls));
      assert.ok(!pageCalls.some((c) => c.docId === 'doc-B' && !c.refused), JSON.stringify(pageCalls));
    });
  }
  test(`R3A1-F2: ${command} fails closed when the frame already left the approved host`, async () => {
    const w = await spawnWorker();
    w.page.before = (details) => {
      if (details.func?.name === 'readDocumentUrl') w.page.doc = { id: 'doc-B', url: EVIL, hasExt: true };
    };
    const result = await w.cmd(command, { tabId: 1, ...args });
    await w.flushGlow();
    assert.equal(result.error?.code, 'E_DOMAIN_NOT_ALLOWED', JSON.stringify(result));
    assert.ok(w.scriptCalls.every((c) => c.func === 'readDocumentUrl'), JSON.stringify(w.scriptCalls));
  });
}

for (const command of pinnedCommands) {
  test(`R3A1-F2: ${command[0]} rejects a missing document identity without injection`, async () => {
    const w = await spawnWorker();
    w.page.identityUnavailable = true;
    const result = await w.cmd(command[0], { tabId: 1, ...command[2] });
    await w.flushGlow();
    assert.equal(result.error?.code, 'E_INTERNAL', JSON.stringify(result));
    assert.ok(w.scriptCalls.every((c) => c.func === 'readDocumentUrl'));
  });
}

for (const newUrl of [EVIL, 'https://shop.example.com/next']) {
  test(`R3A1-F3: glow idle cleanup never runs in the replacement document (${newUrl})`, async () => {
    const w = await spawnWorker();
    assert.equal((await w.cmd('page_state', { tabId: 1 })).ok, true);
    await w.flushGlow();
    assert.ok(w.calls.includes('glow:on:doc-1'));
    w.navigate(newUrl, 'doc-B');
    const before = w.scriptCalls.length;
    w.fireGlowIdle();
    await w.flushGlow();
    const cleanup = w.scriptCalls.slice(before);
    assert.equal(cleanup.length, 1, JSON.stringify(cleanup));
    assert.deepEqual(cleanup[0].target, { tabId: 1, documentIds: ['doc-1'] });
    assert.equal(cleanup[0].func, 'paintGlow');
    assert.equal(cleanup[0].args[0], false);
    assert.equal(cleanup[0].refused, true);
    assert.ok(!w.calls.includes('glow:off:doc-B'));
    w.fireGlowIdle();
    await w.flushGlow();
    assert.equal(w.scriptCalls.length, before + 1, 'cleanup dropped the stale record');
  });
}

test('L5-F1 stale positive: positive probe in doc-1 followed by same-host navigation to doc-2 ends with E_TIMEOUT, not met', async () => {
  const w = await spawnWorker({
    ext: {
      // Condition is true only in doc-1, false in doc-2 on the same approved host.
      waitCheck: () => (w.page.doc.id === 'doc-1' ? { present: true, matches: 1 } : { present: false, matches: 0 }),
    },
  });
  let navigated = false;
  w.page.after = (details) => {
    if (details.func?.name === 'check' && !navigated) {
      navigated = true;
      w.navigate('https://shop.example.com/page-2', 'doc-2');
    }
  };
  const result = await w.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 1200 });
  await w.flushGlow();
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error?.code, 'E_TIMEOUT', JSON.stringify(result));
  assert.ok(w.calls.includes('check:doc-1'), w.calls.join());
  assert.ok(w.calls.includes('identity:doc-2'), w.calls.join());
  assert.ok(w.calls.includes('check:doc-2'), w.calls.join());
});

test('AC2 worker: a user stop aborts wait_for with E_STOPPED_BY_USER and the poll loop ends', async () => {
  let polls = 0;
  const w = await spawnWorker({ ext: { waitCheck: () => { polls += 1; return { present: false }; } } });
  const pending = w.cmd('wait_for', { tabId: 1, selector: '.row', gone: false, timeout_ms: 60000 });
  while (polls < 2) await sleep(10);
  const startedStop = Date.now();
  await w.stop();
  const result = await pending;
  assert.equal(result.error.code, 'E_STOPPED_BY_USER');
  assert.ok(Date.now() - startedStop < 1000, 'the stop does not wait for the timeout');
  const after = polls;
  await sleep(700);
  assert.equal(polls, after, 'no poll after the stop (timer cleared)');
});

// ---------------------------------------------------------------------------
// AC3: bridge
// ---------------------------------------------------------------------------
test('AC3 bridge: interact gate for type_text/scroll, wait_for on a read-only host, timeout_ms bounds and command timeout', async () => {
  const fx = await createFixture();
  try {
    const ext = await fx.pairedClient();
    const tabId = await openShopTab(fx, ext);
    for (const [name, args] of [
      ['type_text', { tabId, selector: '#q', text: 'abc' }],
      ['scroll', { tabId, to: 'bottom' }],
    ]) {
      const denied = await fx.bridge.execute(ctxFor(), name, args);
      assert.equal(denied.error.code, 'E_INTERACT_NOT_ALLOWED', name);
    }
    for (const timeout of [999, 60001, 1500.5, '5000']) {
      const bad = await fx.bridge.execute(ctxFor(), 'wait_for', { tabId, selector: '.row', timeout_ms: timeout });
      assert.equal(bad.error.code, 'E_INVALID_ARGS', String(timeout));
    }
    for (const args of [{ tabId }, { tabId, selector: '.a', text: 'b' }, { tabId, navigation: true, gone: true }, { tabId, text: 'x'.repeat(201) }]) {
      assert.equal((await fx.bridge.execute(ctxFor(), 'wait_for', args)).error.code, 'E_INVALID_ARGS', JSON.stringify(args));
    }
    const seen = [];
    ext.respondWith((cmd) => {
      seen.push(cmd);
      return { ok: true, data: { met: true, condition: 'text', gone: false, elapsed_ms: 12, text: 'SECRET PAGE TEXT', cookie: 'sid=1' } };
    });
    const waited = await fx.bridge.execute(ctxFor(), 'wait_for', { tabId, text: '  Invoices   loaded ' });
    assert.deepEqual(waited, { ok: true, data: { met: true, condition: 'text', gone: false, elapsed_ms: 12 } });
    assert.deepEqual(seen[0].args, { tabId, text: 'Invoices loaded', gone: false, timeout_ms: 10000 });
    assert.equal(seen[0].timeoutMs, 15000, 'default 10 s + 5 s grace');
    await fx.bridge.execute(ctxFor(), 'wait_for', { tabId, navigation: true, timeout_ms: 60000 });
    assert.equal(seen[1].timeoutMs, 65000);
    assert.deepEqual(seen[1].args, { tabId, navigation: true, timeout_ms: 60000 });

    fx.store.approveDomain(OWNER, 'shop.example.com', { interact: true });
    fx.bridge.pushDomains(OWNER);
    for (const [args, code] of [
      [{ tabId, text: 'a' }, 'E_SELECTOR'],
      [{ tabId, selector: '#q', ref: 'e12345678-1', text: 'a' }, 'E_SELECTOR'],
      [{ tabId, selector: '#q', text: 'x'.repeat(2001) }, 'E_LIMIT'],
      [{ tabId, selector: '#q', keys: Array(51).fill('Tab') }, 'E_LIMIT'],
      [{ tabId, selector: '#q', text: 'a', keys: ['F5'] }, 'E_INVALID_ARGS'],
      [{ tabId, selector: '#q', text: 'a\tb' }, 'E_INVALID_ARGS'],
      [{ tabId, selector: '#q' }, 'E_INVALID_ARGS'],
    ]) {
      assert.equal((await fx.bridge.execute(ctxFor(), 'type_text', args)).error.code, code, JSON.stringify(args).slice(0, 80));
    }
    for (const args of [{ tabId }, { tabId, to: 'middle' }, { tabId, to: 'top', delta_y: 5 }, { tabId, delta_y: 100001 }]) {
      assert.equal((await fx.bridge.execute(ctxFor(), 'scroll', args)).error.code, 'E_INVALID_ARGS', JSON.stringify(args));
    }
    ext.respondWith((cmd) => {
      seen.push(cmd);
      if (cmd.name === 'type_text') return { ok: false, error: { code: 'E_FIELD_FORBIDDEN', message: 'value=hunter2' } };
      return { ok: true, data: { scrolled: true, target: 'page', x: 0, y: 4200.4, height: 5000, viewport_height: 800, at_end: true, text: 'leak' } };
    });
    const forbidden = await fx.bridge.execute(ctxFor(), 'type_text', { tabId, selector: '#pw', text: 'abc\r\ndef', keys: ['Enter'] });
    assert.deepEqual(forbidden, { ok: false, error: { code: 'E_FIELD_FORBIDDEN', message: SAFE_MESSAGES.E_FIELD_FORBIDDEN } });
    assert.deepEqual(seen.at(-1).args, { tabId, selector: '#pw', text: 'abc\ndef', keys: ['Enter'] });
    const scrolled = await fx.bridge.execute(ctxFor(), 'scroll', { tabId, to: 'bottom' });
    assert.deepEqual(scrolled.data, { scrolled: true, target: 'page', x: 0, y: 4200, height: 5000, viewport_height: 800, at_end: true });
  } finally {
    await fx.close();
  }
});

test('AC3 bridge: E_FIELD_FORBIDDEN is a known code with a static message; results are whitelisted', () => {
  assert.ok(ERROR_CODES.includes('E_FIELD_FORBIDDEN'));
  assert.match(SAFE_MESSAGES.E_FIELD_FORBIDDEN, /Password fields are disabled for the agent/);
  assert.deepEqual(sanitizeError({ code: 'E_FIELD_FORBIDDEN', message: 'typed hunter2' }), { code: 'E_FIELD_FORBIDDEN', message: SAFE_MESSAGES.E_FIELD_FORBIDDEN });
  assert.deepEqual(sanitizeResult('type_text', { typed: 3, keys: 1, ref: 'e12345678-4', value: 'abc' }), { typed: 3, keys: 1, ref: 'e12345678-4' });
  assert.deepEqual(sanitizeResult('wait_for', { met: true, condition: 'navigation', navigated: true, elapsed_ms: 40, url: 'https://u:p@shop.example.com/x', title: 'T', text: 'body' }),
    { met: true, condition: 'navigation', navigated: true, elapsed_ms: 40, url: 'https://shop.example.com/x', title: 'T' });
  assert.deepEqual(sanitizeResult('wait_for', { met: true, condition: 'selector', gone: false, elapsed_ms: 1, matches: 5, html: '<b>' }),
    { met: true, condition: 'selector', gone: false, elapsed_ms: 1, matches: 5 });
});

// ---------------------------------------------------------------------------
// AC4: MCP catalog
// ---------------------------------------------------------------------------
test('AC4 MCP: chrome_ext_type requires confirm:true; scroll and wait map to their commands without it', async () => {
  const calls = [];
  const folder = '/work/acme';
  const session = { chatId: 'chat-1', sessionId: 'run-1', harness: 'codex', workspaceFolder: folder, mode: 'agent' };
  const execute = createChromeExtToolExecutor({
    loadChat: async () => ({ id: 'chat-1', workspaceFolder: folder }),
    resolveOwner: () => 'user-1', ownerActive: () => true, allowsExtension: () => true, policyConsent: () => null, anyOwner: () => '',
    bridge: { async execute(context, name, args) { await context.authorize(); calls.push({ name, args }); return { ok: true, data: {} }; } },
  });
  const typeDef = CHROME_EXT_MCP_TOOLS.find((tool) => tool.name === 'chrome_ext_type');
  assert.deepEqual(typeDef.inputSchema.required, ['tabId', 'confirm']);
  assert.deepEqual(typeDef.inputSchema.properties.keys.items.enum, ['Enter', 'Tab', 'Escape', 'Backspace', 'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);
  assert.match(typeDef.description, /E_FIELD_FORBIDDEN/);
  for (const confirm of [undefined, false, 'true']) {
    await assert.rejects(execute('chrome_ext_type', { tabId: 1, selector: '#q', text: 'a', confirm }, session), { code: 'VALIDATION_ERROR' });
  }
  for (const args of [
    { tabId: 1, text: 'a', confirm: true },
    { tabId: 1, selector: '#q', ref: 'e12345678-1', text: 'a', confirm: true },
    { tabId: 1, selector: '#q', confirm: true },
    { tabId: 1, selector: '#q', keys: ['F12'], confirm: true },
  ]) {
    await assert.rejects(execute('chrome_ext_type', args, session), { code: 'VALIDATION_ERROR' }, JSON.stringify(args));
  }
  await assert.rejects(execute('chrome_ext_wait', { tabId: 1, selector: '.a', timeout_ms: 61000 }, session), { code: 'VALIDATION_ERROR' });
  await assert.rejects(execute('chrome_ext_scroll', { tabId: 1, selector: '#a', ref: 'e12345678-1' }, session), { code: 'VALIDATION_ERROR' });
  assert.equal(calls.length, 0);
  await execute('chrome_ext_type', { tabId: 1, ref: 'e12345678-1', text: 'abc', keys: ['Enter'], confirm: true }, session);
  await execute('chrome_ext_scroll', { tabId: 1, to: 'bottom' }, session);
  await execute('chrome_ext_wait', { tabId: 1, selector: '.spinner', gone: true }, session);
  assert.deepEqual(calls, [
    { name: 'type_text', args: { tabId: 1, ref: 'e12345678-1', text: 'abc', keys: ['Enter'] } },
    { name: 'scroll', args: { tabId: 1, to: 'bottom' } },
    { name: 'wait_for', args: { tabId: 1, selector: '.spinner', gone: true } },
  ]);
  for (const name of ['chrome_ext_scroll', 'chrome_ext_wait']) {
    assert.ok(!CHROME_EXT_MCP_TOOLS.find((tool) => tool.name === name).inputSchema.properties.confirm, name);
  }
});


test('diagnostics worker: MAIN console hook is document-pinned, cleaned after window and stop; perf uses same helpers', async () => {
  const w = await spawnWorker();
  const pending = w.cmd('console_capture', { tabId: 1, duration_ms: 1000 });
  while (!w.pageListeners.has('error')) await sleep(5);
  w.sandbox.console.warn('captured');
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.data.entries[0].text, 'captured');
  assert.deepEqual(w.sandbox.console, w.originalConsole);
  const hook = w.scriptCalls.find((call) => call.func === 'consoleCapture');
  assert.equal(hook.world, 'MAIN');
  assert.deepEqual(hook.target, { tabId: 1, documentIds: ['doc-1'] });
  const again = w.cmd('console_capture', { tabId: 1, duration_ms: 30000 });
  while (!w.pageListeners.has('error')) await sleep(5);
  await w.stop();
  assert.equal((await again).error.code, 'E_STOPPED_BY_USER');
  assert.deepEqual(w.sandbox.console, w.originalConsole);
  assert.equal(w.pageListeners.size, 0);
  const perf = await spawnWorker();
  assert.equal((await perf.cmd('perf_metrics', { tabId: 1, duration_ms: 1000 })).ok, true);
  assert.ok(perf.scriptCalls.filter((call) => call.func === 'perfCapture').every((call) => call.target.documentIds[0] === 'doc-1'));
});

test('diagnostics worker: permission and agent tab gates, network listener cleanup after stop and navigation', async () => {
  const denied = await spawnWorker({ networkPermission: false });
  assert.equal((await denied.cmd('network_capture', { tabId: 1, duration_ms: 1000 })).error.code, 'E_OPTIONAL_PERMISSION');
  assert.equal((await denied.cmd('console_capture', { tabId: 2, duration_ms: 1000 })).error.code, 'E_NO_TAB');
  assert.ok(!denied.scriptCalls.some((call) => call.func === 'consoleCapture'));
  const w = await spawnWorker();
  const pending = w.cmd('network_capture', { tabId: 1, duration_ms: 30000 });
  while (!w.webRequest.onBeforeRequest.listeners.size) await sleep(5);
  await w.stop(); assert.equal((await pending).error.code, 'E_STOPPED_BY_USER');
  assert.ok(Object.values(w.webRequest).every((e) => e.listeners.size === 0));
  const moved = await spawnWorker();
  const capture = moved.cmd('network_capture', { tabId: 1, duration_ms: 1000 });
  while (!moved.webRequest.onBeforeRequest.listeners.size) await sleep(5);
  const queuedBefore = [...moved.webRequest.onBeforeRequest.listeners][0];
  const request = { tabId: 1, requestId: 'before', type: 'fetch', url: 'https://shop.example.com/a', method: 'GET', timeStamp: Date.now() };
  queuedBefore(request);
  moved.navigate('https://unapproved.example/', 'doc-2'); moved.fireUpdated({ url: 'https://unapproved.example/' });
  assert.ok(Object.values(moved.webRequest).every((e) => e.listeners.size === 0), 'navigation detaches listeners synchronously, before the command resolves');
  queuedBefore({ ...request, requestId: 'after', url: 'https://unapproved.example/secret' });
  assert.equal((await capture).error.code, 'E_DOMAIN_NOT_ALLOWED');
  assert.ok(Object.values(moved.webRequest).every((e) => e.listeners.size === 0));
  assert.ok(!moved.scriptCalls.some((call) => call.func === 'resourceSizes'));
});


test('R2A1-F2 worker: main-frame request interrupts a long network capture immediately', async () => {
  const w = await spawnWorker();
  const capture = w.cmd('network_capture', { tabId: 1, duration_ms: 30000 });
  while (!w.webRequest.onBeforeRequest.listeners.size) await sleep(5);
  const before = [...w.webRequest.onBeforeRequest.listeners][0];
  before({ tabId: 1, type: 'main_frame', url: 'https://unapproved.example/', requestId: 'nav' });
  assert.ok(Object.values(w.webRequest).every((e) => e.listeners.size === 0));
  const outcome = await Promise.race([capture, sleep(1000).then(() => ({ error: { code: 'TEST_TIMEOUT' } }))]);
  assert.equal(outcome.error.code, 'E_NO_TAB');
  assert.ok(!w.scriptCalls.some((call) => call.func === 'resourceSizes'));
});


test('R2A1-F1 worker: full URL timing correlation stays inside document injection; socket result is redacted', async () => {
  const w = await spawnWorker();
  const capture = w.cmd('network_capture', { tabId: 1, duration_ms: 1000 });
  while (!w.webRequest.onBeforeRequest.listeners.size) await sleep(5);
  const stamp = Date.now();
  const url = 'https://shop.example.com/api/x?page=secret';
  w.sandbox.performance.timeOrigin = stamp - 100;
  w.sandbox.performance.getEntriesByType = (type) => type === 'resource'
    ? [{ name: url, startTime: 100, transferSize: 123, encodedBodySize: 100 }] : [];
  const request = { tabId: 1, requestId: 'r', url, type: 'fetch', method: 'GET', timeStamp: stamp };
  for (const before of w.webRequest.onBeforeRequest.listeners) before(request);
  for (const done of w.webRequest.onCompleted.listeners) done({ ...request, timeStamp: stamp + 10, statusCode: 200 });
  const outcome = await capture;
  assert.equal(outcome.ok, true, JSON.stringify(outcome.error));
  assert.equal(outcome.data.entries[0].transferSize, 123);
  assert.equal(outcome.data.entries[0].encodedBodySize, 100);
  assert.equal(outcome.data.entries[0].url, 'https://shop.example.com/api/x');
  assert.ok(!JSON.stringify(w.sent).includes('secret'), 'unredacted URL never crosses the socket');
  const injection = w.scriptCalls.find((call) => call.func === 'resourceSizes');
  assert.equal(injection.args[0][0].url, url);
  assert.deepEqual(injection.target, { tabId: 1, documentIds: ['doc-1'] });
});
