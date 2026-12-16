/**
 * Fake page for the blob download capture tests: one shared DOM seen by a MAIN
 * world and an ISOLATED world (two vm contexts), with event dispatch that
 * mirrors the parts Chrome uses (capture/target/bubble phases, isTrusted,
 * stopImmediatePropagation, anchor activation behaviour and UserActivation).
 *
 * The "browser download manager" is a plain array: an anchor activation that is
 * not cancelled lands there, exactly where Chrome would start a download.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';

const contentScriptSource = fs.readFileSync(new URL('../../extensions/cretli-chrome/content-script.js', import.meta.url), 'utf8');

export function createBlobPage({
  origin = 'https://shop.example.com',
  hasBeenActive = false,
  documentId = 'doc-1',
  sendMessage = async () => ({ ok: true }),
} = {}) {
  const TRUSTED = Symbol('trusted');
  const listenerMap = new WeakMap();
  const browserDownloads = [];
  const navigations = [];
  const pageErrors = [];
  const activation = { isActive: false, hasBeenActive };
  const blobRegistry = new Map();

  class Event {
    constructor(type, init = {}) {
      this.type = String(type);
      this.bubbles = init.bubbles === true;
      this.cancelable = init.cancelable === true;
      this.defaultPrevented = false;
      this.target = null;
      this.currentTarget = null;
      this.stopped = false;
      this.stoppedImmediate = false;
      this.path = [];
      this.relatedTarget = init.relatedTarget ?? null;
      this[TRUSTED] = false;
    }
    get isTrusted() { return this[TRUSTED] === true; }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
    stopPropagation() { this.stopped = true; }
    stopImmediatePropagation() { this.stopped = true; this.stoppedImmediate = true; }
    composedPath() { return [...this.path]; }
  }
  class MouseEvent extends Event {}
  class KeyboardEvent extends Event {}
  class CustomEvent extends Event {
    constructor(type, init = {}) { super(type, init); this.detail = init.detail ?? null; }
  }
  class MessageEvent extends Event {
    constructor(type, init = {}) { super(type, init); this.data = init.data; this.source = init.source ?? null; this.origin = init.origin ?? ''; }
  }

  function listenersOf(node) {
    let list = listenerMap.get(node);
    if (!list) { list = []; listenerMap.set(node, list); }
    return list;
  }

  function invoke(node, event, capture) {
    event.currentTarget = node;
    for (const entry of [...listenersOf(node)]) {
      if (event.stoppedImmediate) return;
      if (entry.type !== event.type || entry.capture !== capture || !listenersOf(node).includes(entry)) continue;
      try { entry.fn.call(node, event); } catch (error) { pageErrors.push(error); }
    }
  }

  function activate(event) {
    if (event.type !== 'click' || event.defaultPrevented) return;
    const anchor = event.path.find((node) => node instanceof HTMLAnchorElement);
    if (!anchor) return;
    if (anchor.hasAttribute('download')) browserDownloads.push({ href: anchor.href, download: anchor.download, trusted: event.isTrusted });
    else navigations.push(anchor.href);
  }

  /** The browser's internal dispatch: never goes through a (possibly wrapped) JS dispatchEvent. */
  function nativeDispatch(target, event) {
    event.target = target;
    const path = [];
    for (let node = target; node; node = node.parentNode) path.push(node);
    if (path[path.length - 1] === document) path.push(window);
    event.path = path;
    for (let i = path.length - 1; i >= 0 && !event.stopped; i -= 1) invoke(path[i], event, true);
    if (!event.stopped) invoke(target, event, false);
    if (event.bubbles) for (let i = 1; i < path.length && !event.stopped; i += 1) invoke(path[i], event, false);
    activate(event);
    return !event.defaultPrevented;
  }

  class EventTarget {
    addEventListener(type, fn, options) {
      if (typeof fn !== 'function') return;
      const capture = typeof options === 'boolean' ? options : options?.capture === true;
      const list = listenersOf(this);
      if (!list.some((e) => e.type === type && e.fn === fn && e.capture === capture)) list.push({ type, fn, capture });
    }
    removeEventListener(type, fn, options) {
      const capture = typeof options === 'boolean' ? options : options?.capture === true;
      const list = listenersOf(this);
      const index = list.findIndex((e) => e.type === type && e.fn === fn && e.capture === capture);
      if (index >= 0) list.splice(index, 1);
    }
    dispatchEvent(event) { return nativeDispatch(this, event); }
  }

  class Node extends EventTarget {
    constructor() { super(); this.parentNode = null; this.childNodes = []; this.nodeType = 1; }
    appendChild(child) {
      child.remove?.();
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    append(...children) { for (const child of children) this.appendChild(child); }
    remove() {
      if (!this.parentNode) return;
      const siblings = this.parentNode.childNodes;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentNode = null;
    }
    get isConnected() {
      let node = this;
      while (node.parentNode) node = node.parentNode;
      return node === document;
    }
    get parentElement() { return this.parentNode instanceof Element ? this.parentNode : null; }
    get children() { return this.childNodes.filter((child) => child instanceof Element); }
    contains(other) {
      for (let node = other; node; node = node.parentNode) if (node === this) return true;
      return false;
    }
    descendants() {
      const out = [];
      for (const child of this.childNodes) out.push(child, ...child.descendants());
      return out;
    }
    querySelectorAll(selector) {
      const all = this.descendants();
      if (selector.startsWith('#')) return all.filter((node) => node.getAttribute?.('id') === selector.slice(1));
      return all.filter((node) => node.tagName === selector.toUpperCase());
    }
  }

  class Element extends Node {
    constructor(tagName) { super(); this.tagName = tagName.toUpperCase(); this.attrs = new Map(); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
    setAttribute(name, value) { this.attrs.set(name, String(value)); }
    hasAttribute(name) { return this.attrs.has(name); }
    removeAttribute(name) { this.attrs.delete(name); }
    get id() { return this.getAttribute('id') || ''; }
    set id(value) { this.setAttribute('id', value); }
  }

  class HTMLElement extends Element {
    click() { nativeDispatch(this, new MouseEvent('click', { bubbles: true, cancelable: true })); }
    scrollIntoView() {}
  }
  class HTMLButtonElement extends HTMLElement {}
  class HTMLIFrameElement extends HTMLElement {}
  class HTMLAnchorElement extends HTMLElement {
    get href() { return this.getAttribute('href') || ''; }
    set href(value) { this.setAttribute('href', value); }
    get download() { return this.getAttribute('download') ?? ''; }
    set download(value) { this.setAttribute('download', value); }
  }

  class Document extends Node {
    constructor() { super(); this.nodeType = 9; this.body = null; this.URL = `${origin}/invoices`; }
    createElement(tag) {
      const name = String(tag).toLowerCase();
      if (name === 'a') return new HTMLAnchorElement(name);
      if (name === 'button') return new HTMLButtonElement(name);
      if (name === 'iframe') return new HTMLIFrameElement(name);
      return new HTMLElement(name);
    }
  }

  class Window extends EventTarget {
    postMessage(data, _targetOrigin, transfer = []) {
      const cloned = structuredClone(data, { transfer });
      setImmediate(() => nativeDispatch(window, new MessageEvent('message', { data: cloned, source: window, origin })));
    }
  }

  class UserActivation {}
  Object.defineProperty(UserActivation.prototype, 'isActive', { get() { return activation.isActive; }, configurable: true });
  Object.defineProperty(UserActivation.prototype, 'hasBeenActive', { get() { return activation.hasBeenActive; }, configurable: true });

  class FakeURL {
    static createObjectURL(blob) {
      const url = `blob:${origin}/${crypto.randomUUID()}`;
      blobRegistry.set(url, blob);
      return url;
    }
    static revokeObjectURL(url) { blobRegistry.delete(url); }
  }

  const window = new Window();
  const document = new Document();
  document.parentNode = null;
  const html = document.createElement('html');
  document.appendChild(html);
  document.body = document.createElement('body');
  html.appendChild(document.body);
  const userActivation = new UserActivation();
  const timers = new Set();
  const setTimer = (fn, ms) => {
    const handle = setTimeout(() => { timers.delete(handle); fn(); }, ms);
    timers.add(handle);
    return handle;
  };
  const clearTimer = (handle) => { timers.delete(handle); clearTimeout(handle); };
  const dom = {
    window, document, navigator: { userActivation }, UserActivation, URL: FakeURL, Blob,
    EventTarget, Node, Element, HTMLElement, HTMLAnchorElement, HTMLButtonElement, HTMLIFrameElement,
    Event, MouseEvent, KeyboardEvent, CustomEvent, MessageEvent, setTimeout: setTimer, clearTimeout: clearTimer, console,
    crypto: globalThis.crypto,
  };
  const main = vm.createContext({ ...dom });
  let runtimeSend = sendMessage;
  // The ISOLATED world sees the same activation state through its own wrapper: page
  // patches of the MAIN-world UserActivation.prototype never reach it.
  const isolatedActivation = Object.freeze({
    get isActive() { return activation.isActive; },
    get hasBeenActive() { return activation.hasBeenActive; },
  });
  const isolatedNavigator = { userActivation: isolatedActivation };
  const fetched = [];
  const fetchBlob = async (url) => {
    fetched.push(String(url));
    const blob = blobRegistry.get(String(url));
    if (!blob) throw new TypeError('Failed to fetch');
    return { ok: true, blob: async () => blob };
  };
  const isolated = vm.createContext({
    window, document, location: { href: `${origin}/invoices`, origin }, CustomEvent, Event, MouseEvent,
    navigator: isolatedNavigator, fetch: fetchBlob, URL,
    setTimeout: setTimer, clearTimeout: clearTimer, btoa, atob, crypto: globalThis.crypto, console,
    chrome: { runtime: { sendMessage: (message) => runtimeSend(JSON.parse(JSON.stringify(message))) } },
  });

  const call = (ctx, fn, args) => vm.runInContext(`(${fn.toString()})(...${JSON.stringify(args)})`, ctx);

  function trusted(target, type, EventClass = MouseEvent) {
    const event = new EventClass(type, { bubbles: true, cancelable: true });
    event[TRUSTED] = true;
    return nativeDispatch(target, event);
  }

  return {
    window, document, main, isolated, activation, isolatedNavigator, fetched, browserDownloads, navigations, pageErrors, blobRegistry, documentId,
    listenerCount: (node, type) => listenersOf(node).filter((e) => !type || e.type === type).length,
    listenerTypes: (node) => listenersOf(node).map((e) => e.type),
    pendingTimers: () => timers.size,
    setSendMessage(fn) { runtimeSend = fn; },
    loadContentScript() { vm.runInContext(contentScriptSource, isolated); },
    /** Runs page code in the MAIN world (functions are serialised like chrome.scripting does). */
    runMain(fn, ...args) { return call(main, fn, args); },
    runIsolated(fn, ...args) { return call(isolated, fn, args); },
    /** A real user click: Chrome sets the activation flags before any listener runs. */
    userClick(target) {
      activation.isActive = true;
      activation.hasBeenActive = true;
      trusted(target, 'pointerdown');
      trusted(target, 'mousedown');
      return trusted(target, 'click');
    },
    userKey(target = document.body) {
      activation.isActive = true;
      activation.hasBeenActive = true;
      return trusted(target, 'keydown', KeyboardEvent);
    },
    /** A trusted event without activation side effects (e.g. pointermove-like taint checks). */
    trustedEvent(target, type) { return trusted(target, type); },
    consumeActivation() { activation.isActive = false; },
    clearTimers() { for (const handle of timers) clearTimeout(handle); timers.clear(); },
    /** chrome.scripting.executeScript for this page's main frame. */
    async executeScript({ world, func, args = [], files }) {
      if (files) {
        if (files.includes('content-script.js')) this.loadContentScript();
        return [{ result: null, documentId, frameId: 0 }];
      }
      const ctx = world === 'MAIN' ? main : isolated;
      const result = await call(ctx, func, args);
      return [{ result: result === undefined ? null : JSON.parse(JSON.stringify(result)), documentId, frameId: 0 }];
    },
  };
}
