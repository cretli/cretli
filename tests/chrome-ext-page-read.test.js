import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import * as domains from '../extensions/cretli-chrome/domains.js';
import * as lifecycle from '../extensions/cretli-chrome/lifecycle.js';
import * as messaging from '../extensions/cretli-chrome/messaging.js';
import * as updates from '../extensions/cretli-chrome/updates.js';
import { fetchDocument } from '../extensions/cretli-chrome/fetch-document.js';
import { AGENT_TABS_STORAGE_KEY, createAgentTabRegistry } from '../extensions/cretli-chrome/agent-tabs.js';

const pageReadSource = fs.readFileSync(new URL('../extensions/cretli-chrome/page-read.js', import.meta.url), 'utf8');
const contentScriptSource = fs.readFileSync(new URL('../extensions/cretli-chrome/content-script.js', import.meta.url), 'utf8');
const workerSource = fs.readFileSync(new URL('../extensions/cretli-chrome/service-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\n/gm, '');
const REF_RE = /^e[0-9a-f]{8}-[1-9]\d*$/;

// Minimal fake DOM supporting attributes, styles, computed styles, rects, simple CSS selectors, and events.
function createFakeDom({ url = 'https://shop.example.com/invoices', title = 'Invoices', innerWidth = 1280, innerHeight = 800 } = {}) {
  const listeners = new Map();
  let currentUrl = url;

  class FakeText {
    constructor(text) {
      this.nodeType = 3;
      this.nodeValue = String(text);
      this.textContent = String(text);
      this.parentElement = null;
    }
  }

  class FakeElement {
    constructor(tag, { attrs = {}, style = {}, computedStyle = null, rect = null, value = undefined, hidden = false, disabled = false, contentEditable = false } = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this._attrs = { ...attrs };
      this.style = { ...style };
      this._computedStyle = computedStyle;
      this._rect = rect;
      this.childNodes = [];
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.hidden = hidden;
      this.disabled = disabled;
      this.isContentEditable = contentEditable;
      this.focused = false;
      this.clicks = 0;
      this.scrolledIntoView = false;
      this.events = [];
      if (value !== undefined) this.value = value;
      if (attrs.id) this.id = attrs.id;
      if (attrs.type) this.type = attrs.type;
      if (attrs.href) this.href = attrs.href;
    }

    append(...nodes) {
      for (const node of nodes) {
        const child = typeof node === 'string' ? new FakeText(node) : node;
        child.parentElement = this;
        this.childNodes.push(child);
        if (child.nodeType === 1) this.children.push(child);
      }
      return this;
    }

    remove() {
      if (!this.parentElement) return;
      this.parentElement.childNodes = this.parentElement.childNodes.filter((n) => n !== this);
      this.parentElement.children = this.parentElement.children.filter((n) => n !== this);
      this.parentElement = null;
      const markDisconnected = (el) => {
        el.isConnected = false;
        for (const c of el.children) markDisconnected(c);
      };
      markDisconnected(this);
    }

    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name) ? this._attrs[name] : null;
    }

    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this._attrs, name);
    }

    get textContent() {
      return this.childNodes.map((c) => c.textContent).join('');
    }

    getBoundingClientRect() {
      if (!this._rect) return { left: 0, top: 0, x: 0, y: 0, width: 100, height: 20, right: 100, bottom: 20 };
      const { x = 0, y = 0, w = 0, h = 0 } = this._rect;
      return { left: x, top: y, x, y, width: w, height: h, right: x + w, bottom: y + h };
    }

    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }

    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }

    matches(selector) {
      return selector.split(',').some((part) => matchSimple(this, part.trim()));
    }

    querySelectorAll(selector) {
      if (!selector || selector.includes('[[[')) throw new Error('SyntaxError');
      const out = [];
      const walk = (el) => {
        for (const child of el.children) {
          if (child.matches(selector)) out.push(child);
          walk(child);
        }
      };
      walk(this);
      return out;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    focus() { this.focused = true; }
    scrollIntoView() { this.scrolledIntoView = true; }
    click() { this.clicks += 1; }
    dispatchEvent(event) { this.events.push(event.type); return true; }
  }

  function matchSimple(el, sel) {
    if (!sel) return false;
    if (sel.startsWith('#')) return el.id === sel.slice(1);
    if (sel.startsWith('.')) {
      const classes = String(el.getAttribute('class') || '').split(/\s+/);
      return classes.includes(sel.slice(1));
    }
    const attrOnly = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(sel);
    if (attrOnly) {
      const [, attr, expected] = attrOnly;
      return expected === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === expected;
    }
    const tagAttr = /^([a-z0-9]+)\[([^=\]]+)(?:="([^"]*)")?\]$/i.exec(sel);
    if (tagAttr) {
      const [, tag, attr, expected] = tagAttr;
      if (el.tagName !== tag.toUpperCase()) return false;
      return expected === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === expected;
    }
    const tagClass = /^([a-z0-9]+)\.([a-z0-9_-]+)$/i.exec(sel);
    if (tagClass) {
      const [, tag, cls] = tagClass;
      return el.tagName === tag.toUpperCase() && String(el.getAttribute('class') || '').split(/\s+/).includes(cls);
    }
    return el.tagName === sel.toUpperCase();
  }

  const documentElement = new FakeElement('html', { rect: { x: 0, y: 0, w: innerWidth, h: innerHeight } });
  const body = new FakeElement('body', { rect: { x: 0, y: 0, w: innerWidth, h: innerHeight } });
  documentElement.append(body);

  const document = {
    documentElement,
    body,
    title,
    get URL() { return currentUrl; },
    contains: (node) => documentElement.contains(node),
    querySelectorAll: (sel) => documentElement.querySelectorAll(sel),
    querySelector: (sel) => documentElement.querySelector(sel),
    getElementById: (id) => documentElement.querySelector(`#${id}`),
  };

  const location = {
    get href() { return currentUrl; },
    set href(next) { currentUrl = String(next); },
  };

  const sandbox = {
    document,
    location,
    innerWidth,
    innerHeight,
    Event,
    TextEncoder,
    crypto: globalThis.crypto,
    getComputedStyle: (el) => ({
      display: el._computedStyle?.display ?? el.style?.display ?? 'block',
      visibility: el._computedStyle?.visibility ?? el.style?.visibility ?? 'visible',
    }),
    addEventListener: (name, fn) => {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(fn);
    },
    dispatchGlobalEvent: (name) => {
      for (const fn of listeners.get(name) || []) fn();
    },
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;

  vm.runInNewContext(pageReadSource, sandbox);
  vm.runInNewContext(contentScriptSource, sandbox);

  const h = (tag, opts, ...children) => {
    const el = new FakeElement(tag, opts);
    el.append(...children);
    return el;
  };

  const ext = {
    pageRead: (opts) => structuredClone(sandbox.__cretliExt.pageRead(opts)),
    listElements: (opts) => structuredClone(sandbox.__cretliExt.listElements(opts)),
    fill: (opts) => structuredClone(sandbox.__cretliExt.fill(opts)),
    click: (opts) => structuredClone(sandbox.__cretliExt.click(opts)),
  };

  return {
    h,
    body,
    document,
    location,
    ext,
    dispatchGlobalEvent: sandbox.dispatchGlobalEvent,
  };
}

test('AC1: text mode preserves headings, lists, tables, pagination, selector, and viewport_only', () => {
  const dom = createFakeDom({ title: 'March Billing' });
  const { h } = dom;

  const main = h('main', { attrs: { id: 'main' }, rect: { x: 0, y: 0, w: 1000, h: 700 } },
    h('h1', { rect: { x: 10, y: 10, w: 400, h: 40 } }, 'Invoices Overview'),
    h('p', { rect: { x: 10, y: 60, w: 500, h: 24 } }, 'Summary for March 2026.'),
    h('h2', { rect: { x: 10, y: 100, w: 300, h: 30 } }, 'Actions'),
    h('ul', { rect: { x: 10, y: 140, w: 400, h: 80 } },
      h('li', { rect: { x: 10, y: 140, w: 400, h: 20 } }, 'Review balances',
        h('ul', { rect: { x: 30, y: 160, w: 350, h: 20 } },
          h('li', { rect: { x: 30, y: 160, w: 350, h: 20 } }, 'Check VAT'),
        ),
      ),
      h('li', { rect: { x: 10, y: 185, w: 400, h: 20 } }, 'Export CSV'),
    ),
    h('ol', { rect: { x: 10, y: 230, w: 400, h: 50 } },
      h('li', { rect: { x: 10, y: 230, w: 400, h: 20 } }, 'First step'),
      h('li', { rect: { x: 10, y: 255, w: 400, h: 20 } }, 'Second step'),
    ),
    h('table', { attrs: { id: 'inv-table' }, rect: { x: 10, y: 300, w: 600, h: 120 } },
      h('thead', { rect: { x: 10, y: 300, w: 600, h: 30 } },
        h('tr', { rect: { x: 10, y: 300, w: 600, h: 30 } },
          h('th', { rect: { x: 10, y: 300, w: 200, h: 30 } }, 'Date'),
          h('th', { rect: { x: 210, y: 300, w: 200, h: 30 } }, 'Amount'),
        ),
      ),
      h('tbody', { rect: { x: 10, y: 330, w: 600, h: 90 } },
        h('tr', { rect: { x: 10, y: 330, w: 600, h: 30 } },
          h('td', { rect: { x: 10, y: 330, w: 200, h: 30 } }, '2026-03-01'),
          h('td', { rect: { x: 210, y: 330, w: 200, h: 30 } }, '120 PLN'),
        ),
      ),
    ),
    h('section', { attrs: { id: 'below-fold' }, rect: { x: 10, y: 1200, w: 600, h: 200 } },
      h('p', { rect: { x: 10, y: 1210, w: 600, h: 30 } }, 'Below the fold footer note'),
    ),
  );
  dom.body.append(main);

  const full = dom.ext.pageRead({ mode: 'text' });
  assert.equal(full.mode, 'text');
  assert.equal(full.title, 'March Billing');
  assert.equal(full.offset, 0);
  assert.equal(full.next_offset, null);
  assert.equal(full.truncated, false);
  assert.ok(full.text.includes('# Invoices Overview'));
  assert.ok(full.text.includes('## Actions'));
  assert.ok(full.text.includes('- Review balances\n  - Check VAT\n- Export CSV'));
  assert.ok(full.text.includes('1. First step\n2. Second step'));
  assert.ok(full.text.includes('| Date | Amount |\n| --- | --- |\n| 2026-03-01 | 120 PLN |'));
  assert.ok(full.text.includes('Below the fold footer note'));

  // Pagination: reconstruct the exact full text across pages.
  let offset = 0;
  let joined = '';
  let pages = 0;
  while (true) {
    const chunk = dom.ext.pageRead({ mode: 'text', offset, max_chars: 45 });
    assert.equal(chunk.offset, offset);
    assert.equal(chunk.total_chars, full.total_chars);
    assert.ok(chunk.text.length <= 45);
    joined += chunk.text;
    pages += 1;
    if (!chunk.truncated) {
      assert.equal(chunk.next_offset, null);
      break;
    }
    assert.equal(chunk.next_offset, offset + chunk.text.length);
    offset = chunk.next_offset;
  }
  assert.ok(pages > 2);
  assert.equal(joined, full.text);

  // Selector narrows to the table only.
  const onlyTable = dom.ext.pageRead({ mode: 'text', selector: '#inv-table' });
  assert.equal(onlyTable.text, '| Date | Amount |\n| --- | --- |\n| 2026-03-01 | 120 PLN |');

  // Invalid or missing selector returns E_SELECTOR.
  assert.deepEqual(dom.ext.pageRead({ mode: 'text', selector: '#missing' }), { error: 'E_SELECTOR' });
  assert.deepEqual(dom.ext.pageRead({ mode: 'text', selector: '[[[' }), { error: 'E_SELECTOR' });

  // viewport_only excludes the section at y=1200 (viewport height is 800).
  const vpOnly = dom.ext.pageRead({ mode: 'text', viewport_only: true });
  assert.ok(vpOnly.text.includes('# Invoices Overview'));
  assert.ok(!vpOnly.text.includes('Below the fold footer note'));
});

test('AC1: wireframe returns landmarks with rounded positions, short text <= 120 chars, node limit, and interactive refs', () => {
  const dom = createFakeDom({ innerWidth: 1200, innerHeight: 700 });
  const { h } = dom;
  const longParagraph = 'A'.repeat(250);

  dom.body.append(
    h('header', { rect: { x: 0.4, y: 0.2, w: 1199.6, h: 64.4 } },
      h('nav', { attrs: { 'aria-label': 'Primary' }, rect: { x: 10.6, y: 12.1, w: 400.2, h: 40.9 } },
        h('a', { attrs: { href: 'https://shop.example.com/home' }, rect: { x: 15.2, y: 16.8, w: 80.3, h: 24.4 } }, 'Home'),
      ),
    ),
    h('main', { rect: { x: 0, y: 70, w: 900, h: 500 } },
      h('section', { attrs: { 'aria-label': 'Details' }, rect: { x: 20, y: 80, w: 860, h: 200 } },
        h('p', { rect: { x: 20, y: 90, w: 800, h: 40 } }, longParagraph),
        h('form', { attrs: { 'aria-label': 'Filter form' }, rect: { x: 20, y: 140, w: 500, h: 100 } },
          h('label', { attrs: { for: 'query' }, rect: { x: 20, y: 140, w: 100, h: 20 } }, 'Search'),
          h('input', { attrs: { id: 'query', type: 'text', name: 'q', placeholder: 'Invoice #...' }, value: 'NEVER_SHOWN', rect: { x: 130.4, y: 140.6, w: 200.2, h: 30.8 } }),
          h('button', { attrs: { type: 'submit' }, rect: { x: 340, y: 140, w: 90, h: 30 } }, 'Apply'),
        ),
      ),
    ),
    h('aside', { rect: { x: 920, y: 70, w: 260, h: 500 } }, 'Sidebar tips'),
    h('footer', { rect: { x: 0, y: 900, w: 1200, h: 100 } }, 'Copyright 2026'),
  );

  const wf = dom.ext.pageRead({ mode: 'wireframe' });
  assert.equal(wf.mode, 'wireframe');
  assert.deepEqual(wf.viewport, { w: 1200, h: 700 });
  assert.equal(wf.truncated, false);
  assert.deepEqual(wf.nodes.map((n) => n.tag), ['header', 'main', 'aside', 'footer']);

  const [header, main] = wf.nodes;
  assert.deepEqual({ x: header.x, y: header.y, w: header.w, h: header.h }, { x: 0, y: 0, w: 1200, h: 64 });
  assert.equal(header.ref, undefined, 'landmarks do not get interactive refs');

  const nav = header.children[0];
  assert.equal(nav.tag, 'nav');
  assert.equal(nav.label, 'Primary');
  const link = nav.children[0];
  assert.equal(link.tag, 'a');
  assert.equal(link.text, 'Home');
  assert.match(link.ref, REF_RE);

  const section = main.children[0];
  assert.equal(section.tag, 'section');
  assert.equal(section.label, 'Details');
  assert.equal(section.text.length, 120, 'node text is capped at 120 chars');

  const form = section.children[0];
  assert.equal(form.tag, 'form');
  const [inputNode, btnNode] = form.children;
  assert.equal(inputNode.tag, 'input');
  assert.equal(inputNode.label, 'Search');
  assert.equal(inputNode.placeholder, 'Invoice #...');
  assert.equal(inputNode.text, undefined);
  assert.match(inputNode.ref, REF_RE);
  assert.deepEqual({ x: inputNode.x, y: inputNode.y, w: inputNode.w, h: inputNode.h }, { x: 130, y: 141, w: 200, h: 31 });

  assert.equal(btnNode.tag, 'button');
  assert.equal(btnNode.text, 'Apply');
  assert.match(btnNode.ref, REF_RE);
  assert.notEqual(inputNode.ref, btnNode.ref);

  // Node limit enforces cap and marks truncated.
  const limited = dom.ext.pageRead({ mode: 'wireframe', max_nodes: 3 });
  assert.equal(limited.node_count, 3);
  assert.equal(limited.truncated, true);

  // viewport_only omits the off-screen footer at y=900.
  const vpWf = dom.ext.pageRead({ mode: 'wireframe', viewport_only: true });
  assert.deepEqual(vpWf.nodes.map((n) => n.tag), ['header', 'main', 'aside']);
});

test('AC2: password fields, input/textarea/select values, hidden elements, scripts, and styles never appear', () => {
  const dom = createFakeDom();
  const { h } = dom;

  dom.body.append(
    h('main', { rect: { x: 0, y: 0, w: 1000, h: 600 } },
      h('h1', { rect: { x: 0, y: 0, w: 200, h: 30 } }, 'Visible Heading'),
      h('script', {}, 'const SCRIPT_SECRET = "leaked";'),
      h('style', {}, '.STYLE_SECRET { color: red; }'),
      h('div', { style: { display: 'none' } }, 'DISPLAY_NONE_SECRET'),
      h('div', { style: { visibility: 'hidden' } }, 'VISIBILITY_HIDDEN_SECRET'),
      h('div', { computedStyle: { display: 'none' } }, 'COMPUTED_NONE_SECRET'),
      h('div', { attrs: { 'aria-hidden': 'true' } }, 'ARIA_HIDDEN_SECRET'),
      h('div', { hidden: true, attrs: { id: 'hidden-box' } }, 'HIDDEN_ATTR_SECRET'),
      h('form', { rect: { x: 0, y: 40, w: 500, h: 300 } },
        h('input', { attrs: { type: 'password', name: 'pw', placeholder: 'Password' }, value: 'PASS_VALUE_SECRET', rect: { x: 0, y: 50, w: 200, h: 30 } }),
        h('input', { attrs: { type: 'hidden', name: 'csrf' }, value: 'CSRF_HIDDEN_SECRET', rect: { x: 0, y: 0, w: 0, h: 0 } }),
        h('input', { attrs: { type: 'text', name: 'email', 'aria-label': 'Email' }, value: 'INPUT_VALUE_SECRET', rect: { x: 0, y: 90, w: 200, h: 30 } }),
        h('label', { rect: { x: 0, y: 130, w: 300, h: 60 } },
          'Notes',
          h('textarea', { attrs: { name: 'notes' }, value: 'TEXTAREA_VALUE_SECRET', rect: { x: 0, y: 150, w: 300, h: 40 } }, 'TEXTAREA_BODY_SECRET'),
        ),
        h('select', { attrs: { name: 'plan', 'aria-label': 'Plan' }, value: 'pro', rect: { x: 0, y: 200, w: 200, h: 30 } },
          h('option', { attrs: { value: 'pro' } }, 'SELECT_OPTION_SECRET'),
        ),
        h('div', { contentEditable: true, attrs: { role: 'textbox', 'aria-label': 'Bio' }, rect: { x: 0, y: 240, w: 200, h: 30 } }, 'CONTENTEDITABLE_SECRET'),
      ),
    ),
  );

  const forbidden = [
    'SCRIPT_SECRET',
    'STYLE_SECRET',
    'DISPLAY_NONE_SECRET',
    'VISIBILITY_HIDDEN_SECRET',
    'COMPUTED_NONE_SECRET',
    'ARIA_HIDDEN_SECRET',
    'HIDDEN_ATTR_SECRET',
    'PASS_VALUE_SECRET',
    'CSRF_HIDDEN_SECRET',
    'INPUT_VALUE_SECRET',
    'TEXTAREA_VALUE_SECRET',
    'TEXTAREA_BODY_SECRET',
    'SELECT_OPTION_SECRET',
    'CONTENTEDITABLE_SECRET',
  ];

  const textRes = dom.ext.pageRead({ mode: 'text' });
  const wfRes = dom.ext.pageRead({ mode: 'wireframe' });
  const elemsRes = dom.ext.listElements({});
  const hiddenSelected = dom.ext.pageRead({ mode: 'text', selector: '#hidden-box' });

  const combined = JSON.stringify({ textRes, wfRes, elemsRes, hiddenSelected });
  for (const secret of forbidden) {
    assert.ok(!combined.includes(secret), `leaked secret: ${secret}`);
  }
  assert.ok(textRes.text.includes('# Visible Heading'));
  assert.equal(hiddenSelected.text, '');

  // Password and hidden inputs must not be emitted in wireframe or listElements.
  const wfJson = JSON.stringify(wfRes);
  assert.ok(!wfJson.includes('"password"'));
  assert.ok(!wfJson.includes('"csrf"'));
  assert.ok(wfJson.includes('"Email"'));
  assert.ok(wfJson.includes('"Notes"'));
  assert.ok(wfJson.includes('"Plan"'));
});

test('AC3: click, fill, and listElements work with refs; navigation yields E_STALE_REF; ref+selector errors', () => {
  const dom = createFakeDom();
  const { h } = dom;

  const input = h('input', { attrs: { id: 'title', type: 'text', name: 'title' }, value: '', rect: { x: 10, y: 10, w: 200, h: 30 } });
  const button = h('button', { attrs: { id: 'save', type: 'button' }, rect: { x: 10, y: 50, w: 100, h: 30 } }, 'Save');
  const form = h('form', { attrs: { id: 'f' }, rect: { x: 0, y: 0, w: 400, h: 120 } }, input, button);
  dom.body.append(form);

  const wf = dom.ext.pageRead({ mode: 'wireframe' });
  const formNode = wf.nodes[0];
  const [inputNode, buttonNode] = formNode.children;
  assert.match(inputNode.ref, REF_RE);
  assert.match(buttonNode.ref, REF_RE);

  // fill with ref hits the exact input element and dispatches input + change.
  const fillRes = dom.ext.fill({ ref: inputNode.ref, value: 'New Title' });
  assert.deepEqual(fillRes, { filled: true, verified: true, length: 9, ref: inputNode.ref });
  assert.equal(input.value, 'New Title');
  assert.equal(input.focused, true);
  assert.deepEqual(input.events, ['input', 'change']);

  // click with ref hits the exact button element.
  const clickRes = dom.ext.click({ ref: buttonNode.ref });
  assert.deepEqual(clickRes, { clicked: true, ref: buttonNode.ref });
  assert.equal(button.clicks, 1);
  assert.equal(button.scrolledIntoView, true);

  // listElements with ref resolves the element.
  const elemRes = dom.ext.listElements({ ref: inputNode.ref });
  assert.equal(elemRes.elements.length, 1);
  assert.equal(elemRes.elements[0].ref, inputNode.ref);
  assert.equal(elemRes.elements[0].name, 'title');

  // ref + selector together -> validation error (E_SELECTOR).
  assert.deepEqual(dom.ext.fill({ ref: inputNode.ref, selector: '#title', value: 'x' }), { error: 'E_SELECTOR' });
  assert.deepEqual(dom.ext.click({ ref: buttonNode.ref, selector: '#save' }), { error: 'E_SELECTOR' });
  assert.deepEqual(dom.ext.listElements({ ref: inputNode.ref, selector: '#title' }), { error: 'E_SELECTOR' });
  // Neither ref nor selector on fill/click -> error.
  assert.deepEqual(dom.ext.fill({ value: 'x' }), { error: 'E_SELECTOR' });
  assert.deepEqual(dom.ext.click({}), { error: 'E_SELECTOR' });

  // Unknown ref -> E_STALE_REF.
  assert.deepEqual(dom.ext.click({ ref: 'e00000000-9999' }), { error: 'E_STALE_REF' });
  assert.deepEqual(dom.ext.fill({ ref: 'e1', value: 'x' }), { error: 'E_STALE_REF' });
  assert.deepEqual(dom.ext.fill({ ref: 'bad-ref', value: 'x' }), { error: 'E_STALE_REF' });

  // Detached element -> E_STALE_REF.
  button.remove();
  assert.deepEqual(dom.ext.click({ ref: buttonNode.ref }), { error: 'E_STALE_REF' });

  // Simulated navigation via URL change invalidates all existing refs.
  dom.location.href = 'https://shop.example.com/other-page';
  assert.deepEqual(dom.ext.fill({ ref: inputNode.ref, value: 'after-nav' }), { error: 'E_STALE_REF' });
  assert.deepEqual(dom.ext.listElements({ ref: inputNode.ref }), { error: 'E_STALE_REF' });

  // Re-reading after navigation issues fresh refs; pagehide clears them again.
  const wf2 = dom.ext.pageRead({ mode: 'wireframe' });
  const freshRef = wf2.nodes[0].children[0].ref;
  assert.deepEqual(dom.ext.fill({ ref: freshRef, value: 'fresh' }), { filled: true, verified: true, length: 5, ref: freshRef });
  dom.dispatchGlobalEvent('pagehide');
  assert.deepEqual(dom.ext.fill({ ref: freshRef, value: 'stale' }), { error: 'E_STALE_REF' });

  // Simulated full-document navigation (fresh content script realm) also returns E_STALE_REF.
  const domAfterNav = createFakeDom({ url: 'https://shop.example.com/invoices' });
  assert.deepEqual(domAfterNav.ext.click({ ref: freshRef }), { error: 'E_STALE_REF' });
});

test('service-worker dispatches page_read on read-only hosts without interact and propagates E_STALE_REF', async () => {
  const sent = [];
  const injectedFiles = [];
  const renderSteps = [];
  let stalledProbes = 0;
  let socket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    constructor() { socket = this; }
    send(payload) { sent.push(JSON.parse(payload)); }
    close() { this.readyState = 3; }
  }

  let nextExecResult = { mode: 'text', url: 'https://shop.example.com/', title: 'Shop', text: '# Hello', offset: 0, next_offset: null, total_chars: 7, truncated: false };
  const chrome = {
    storage: {
      local: { get: async () => ({ installId: 'inst', token: 'tok' }), set: async () => {}, remove: async () => {} },
      session: {
        get: async () => ({ [AGENT_TABS_STORAGE_KEY]: { version: 1, entries: [{ tabId: 5, openerTabId: null, createdAt: 1 }] } }),
        set: async () => {}, remove: async () => {},
      },
    },
    permissions: { contains: async () => true, getAll: async () => ({ origins: ['https://shop.example.com/*'] }) },
    tabs: {
      get: async () => ({ id: 5, windowId: 1, active: true, url: 'https://shop.example.com/', title: 'Shop', status: 'complete' }),
      onUpdated: { addListener() {}, removeListener() {} },
    },
    scripting: {
      executeScript: async (opts) => {
        if (opts.func?.name === 'readDocumentUrl') return [{ result: 'https://shop.example.com/', documentId: 'doc-1' }];
        assert.deepEqual([...opts.target.documentIds], ['doc-1']);
        if (opts.files) {
          injectedFiles.push(opts.files);
          return [{ result: null, documentId: 'doc-1' }];
        }
        if (opts.func?.name === 'probeFrames') {
          if (stalledProbes > 0) {
            stalledProbes--;
            return [{ result: false, documentId: 'doc-1' }];
          }
          const frames = [];
          const probe = vm.runInNewContext('(' + opts.func.toString() + ')', {
            document: { visibilityState: 'hidden' }, requestAnimationFrame: fn => frames.push(fn),
            setTimeout, clearTimeout,
          });
          const pending = probe(...(opts.args || []));
          while (frames.length) {
            renderSteps.push('frame');
            frames.shift()();
          }
          return [{ result: await pending, documentId: 'doc-1' }];
        }
        return [{ result: nextExecResult, documentId: 'doc-1' }];
      },
    },
    runtime: {
      getManifest: () => ({ version: '0.2.8' }),
      onMessage: { addListener() {} },
      sendMessage: async () => {},
      onStartup: { addListener() {} },
      onInstalled: { addListener() {} },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };

  vm.runInNewContext(workerSource, {
    ...domains, ...lifecycle, ...updates, ...messaging, fetchDocument, createAgentTabRegistry, chrome, WebSocket: Socket,
    createAdvancedController: () => ({
      cancelAll: async () => {}, canKeepRendering: async () => true, isKeptRendering: () => renderSteps.length > 0,
      keepRendering: async (_, recover) => { renderSteps.push(recover ? 'recover' : 'resume'); return true; },
    }),
    createGlowController: () => ({ touch: async () => {}, clear: async () => {} }), GLOW_COLOR: '', paintGlow() {},
    AbortController, DOMException, URL, setTimeout: () => 0, clearTimeout() {},
  });
  await new Promise((r) => setImmediate(r));
  await socket.onmessage({ data: JSON.stringify({ type: 'authed', allowed: ['shop.example.com'], interact: [] }) });

  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'shot-no-gesture', name: 'capture_tab', args: { tabId: 5 } }) });
  await new Promise((r) => setImmediate(r));
  const noGesture = sent.find((m) => m.type === 'result' && m.id === 'shot-no-gesture');
  assert.equal(noGesture.error.code, 'E_CAPTURE_NEEDS_GESTURE');

  // page_read succeeds even though interact is empty.
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'read-1', name: 'page_read', args: { tabId: 5, mode: 'text' } }) });
  await new Promise((r) => setImmediate(r));
  const readReply = sent.find((m) => m.type === 'result' && m.id === 'read-1');
  assert.equal(readReply.ok, true);
  assert.equal(readReply.data.text, '# Hello');
  assert.deepEqual(renderSteps, ['resume', 'frame', 'frame']);
  assert.deepEqual([...injectedFiles[0]], ['page-read.js', 'content-script.js']);

  // A retained debugger can lose frames when the display sleeps.
  stalledProbes = 1;
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'wake', name: 'page_read', args: { tabId: 5 } }) });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(renderSteps.slice(-4), ['resume', 'recover', 'frame', 'frame']);
  assert.equal(sent.find(m => m.id === 'wake').data.rendering_stalled, undefined);
  stalledProbes = 2;
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'sleep', name: 'page_read', args: { tabId: 5 } }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.find(m => m.id === 'sleep').data.rendering_stalled, true);
  // click with ref on read-only host fails with E_INTERACT_NOT_ALLOWED.
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'click-ro', name: 'click', args: { tabId: 5, ref: 'e12345678-1' } }) });
  await new Promise((r) => setImmediate(r));
  const roReply = sent.find((m) => m.type === 'result' && m.id === 'click-ro');
  assert.equal(roReply.ok, false);
  assert.equal(roReply.error.code, 'E_INTERACT_NOT_ALLOWED');

  // Enable interact and simulate E_STALE_REF from content script.
  await socket.onmessage({ data: JSON.stringify({ type: 'domains', allowed: ['shop.example.com'], interact: ['shop.example.com'] }) });
  stalledProbes = 2;
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'sleep-click', name: 'click', args: { tabId: 5, selector: 'button' } }) });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.find(m => m.id === 'sleep-click').error.reason, 'rendering_stalled');
  nextExecResult = { error: 'E_STALE_REF' };
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'click-stale', name: 'click', args: { tabId: 5, ref: 'e12345678-1' } }) });
  await new Promise((r) => setImmediate(r));
  const staleReply = sent.find((m) => m.type === 'result' && m.id === 'click-stale');
  assert.equal(staleReply.ok, false);
  assert.equal(staleReply.error.code, 'E_STALE_REF');

  // R1-F4: oversized result fails fast with E_LIMIT instead of sending a >1 MiB frame.
  nextExecResult = { mode: 'wireframe', huge: 'z'.repeat(1024 * 1024 + 2048) };
  await socket.onmessage({ data: JSON.stringify({ type: 'cmd', id: 'read-huge', name: 'page_read', args: { tabId: 5, mode: 'wireframe' } }) });
  await new Promise((r) => setImmediate(r));
  const hugeReply = sent.find((m) => m.type === 'result' && m.id === 'read-huge');
  assert.equal(hugeReply.ok, false);
  assert.equal(hugeReply.error.code, 'E_LIMIT');
});

test('R1-F1: hidden ancestors on aria-labelledby, label[for], and nested lists never leak text', () => {
  const dom = createFakeDom();
  const { h } = dom;

  dom.body.append(
    h('main', { rect: { x: 0, y: 0, w: 1000, h: 600 } },
      // aria-labelledby targets inside aria-hidden, display:none, visibility:collapse, and hidden ancestors
      h('div', { attrs: { 'aria-hidden': 'true' } },
        h('span', { attrs: { id: 'aria-hidden-lbl' } }, 'ARIA_ANCESTOR_SECRET'),
      ),
      h('div', { style: { display: 'none' } },
        h('span', { attrs: { id: 'display-none-lbl' } }, 'DISPLAY_NONE_ANCESTOR_SECRET'),
      ),
      h('div', { style: { visibility: 'collapse' } },
        h('span', { attrs: { id: 'vis-collapse-lbl' } }, 'VIS_COLLAPSE_ANCESTOR_SECRET'),
      ),
      h('div', { hidden: true },
        h('span', { attrs: { id: 'hidden-attr-lbl' } }, 'HIDDEN_ATTR_ANCESTOR_SECRET'),
      ),
      h('span', { attrs: { id: 'visible-lbl' }, rect: { x: 0, y: 0, w: 100, h: 20 } }, 'Visible Label'),
      h('button', { attrs: { 'aria-labelledby': 'aria-hidden-lbl' }, rect: { x: 10, y: 10, w: 80, h: 30 } }, 'Btn1'),
      h('button', { attrs: { 'aria-labelledby': 'display-none-lbl visible-lbl' }, rect: { x: 10, y: 50, w: 80, h: 30 } }, 'Btn2'),
      h('button', { attrs: { 'aria-labelledby': 'vis-collapse-lbl' }, rect: { x: 10, y: 90, w: 80, h: 30 } }, 'Btn3'),
      h('button', { attrs: { 'aria-labelledby': 'hidden-attr-lbl' }, rect: { x: 10, y: 130, w: 80, h: 30 } }, 'Btn4'),

      // label[for] inside hidden ancestors
      h('div', { style: { display: 'none' } },
        h('label', { attrs: { for: 'inp-disp' } }, 'LABEL_DISPLAY_NONE_ANCESTOR_SECRET'),
      ),
      h('input', { attrs: { id: 'inp-disp', type: 'text', name: 'd' }, rect: { x: 10, y: 170, w: 120, h: 30 } }),
      h('div', { attrs: { 'aria-hidden': 'true' } },
        h('label', { attrs: { for: 'inp-aria' } }, 'LABEL_ARIA_HIDDEN_ANCESTOR_SECRET'),
      ),
      h('input', { attrs: { id: 'inp-aria', type: 'text', name: 'a' }, rect: { x: 10, y: 210, w: 120, h: 30 } }),
      h('div', { hidden: true },
        h('label', { attrs: { for: 'inp-hid' } }, 'LABEL_HIDDEN_ATTR_ANCESTOR_SECRET'),
      ),
      h('input', { attrs: { id: 'inp-hid', type: 'text', name: 'h' }, rect: { x: 10, y: 250, w: 120, h: 30 } }),

      // Nested lists whose root has hidden / display:none / aria-hidden / visibility:hidden
      h('ul', { rect: { x: 10, y: 300, w: 400, h: 120 } },
        h('li', { rect: { x: 10, y: 300, w: 400, h: 20 } }, 'Visible item 1',
          h('ul', { hidden: true },
            h('li', {}, 'NESTED_HIDDEN_ATTR_SECRET'),
          ),
        ),
        h('li', { rect: { x: 10, y: 330, w: 400, h: 20 } }, 'Visible item 2',
          h('ul', { style: { display: 'none' } },
            h('li', {}, 'NESTED_DISPLAY_NONE_SECRET'),
          ),
        ),
        h('li', { rect: { x: 10, y: 360, w: 400, h: 20 } }, 'Visible item 3',
          h('ol', { attrs: { 'aria-hidden': 'true' } },
            h('li', {}, 'NESTED_ARIA_HIDDEN_SECRET'),
          ),
        ),
        h('li', { rect: { x: 10, y: 390, w: 400, h: 20 } }, 'Visible item 4',
          h('ul', { computedStyle: { visibility: 'hidden' } },
            h('li', {}, 'NESTED_VIS_HIDDEN_SECRET'),
          ),
        ),
      ),
    ),
  );

  const textRes = dom.ext.pageRead({ mode: 'text' });
  const wfRes = dom.ext.pageRead({ mode: 'wireframe' });
  const elemsRes = dom.ext.listElements({});
  const combined = JSON.stringify({ textRes, wfRes, elemsRes });

  for (const secret of [
    'ARIA_ANCESTOR_SECRET',
    'DISPLAY_NONE_ANCESTOR_SECRET',
    'VIS_COLLAPSE_ANCESTOR_SECRET',
    'HIDDEN_ATTR_ANCESTOR_SECRET',
    'LABEL_DISPLAY_NONE_ANCESTOR_SECRET',
    'LABEL_ARIA_HIDDEN_ANCESTOR_SECRET',
    'LABEL_HIDDEN_ATTR_ANCESTOR_SECRET',
    'NESTED_HIDDEN_ATTR_SECRET',
    'NESTED_DISPLAY_NONE_SECRET',
    'NESTED_ARIA_HIDDEN_SECRET',
    'NESTED_VIS_HIDDEN_SECRET',
  ]) {
    assert.ok(!combined.includes(secret), `leaked hidden-ancestor secret: ${secret}`);
  }

  assert.ok(textRes.text.includes('- Visible item 1'));
  assert.ok(textRes.text.includes('- Visible item 2'));
  assert.ok(textRes.text.includes('- Visible item 3'));
  assert.ok(textRes.text.includes('- Visible item 4'));
  // Visible portion of combined aria-labelledby is still preserved.
  const btn2 = wfRes.nodes[0].children.find((n) => n.text === 'Btn2');
  assert.equal(btn2.label, 'Visible Label');
});

test('R1-F2: field and contenteditable descendants never leak via selector or aria-labelledby', () => {
  const dom = createFakeDom();
  const { h } = dom;

  dom.body.append(
    h('main', { rect: { x: 0, y: 0, w: 1000, h: 600 } },
      h('select', { attrs: { id: 'sel', 'aria-label': 'Tier' }, rect: { x: 10, y: 10, w: 200, h: 30 } },
        h('optgroup', { attrs: { id: 'og', label: 'Plans' }, rect: { x: 10, y: 10, w: 200, h: 30 } },
          h('option', { attrs: { id: 'opt-secret', selected: '' }, rect: { x: 10, y: 10, w: 200, h: 20 } }, 'OPTION_SECRET'),
        ),
      ),
      h('datalist', { attrs: { id: 'dl' }, rect: { x: 10, y: 50, w: 200, h: 20 } },
        h('option', { attrs: { id: 'dl-opt' }, rect: { x: 10, y: 50, w: 200, h: 20 } }, 'DATALIST_SECRET'),
      ),
      h('textarea', { attrs: { id: 'ta', 'aria-label': 'Memo' }, rect: { x: 10, y: 80, w: 200, h: 40 } },
        h('span', { attrs: { id: 'ta-child' }, rect: { x: 10, y: 80, w: 200, h: 20 } }, 'TEXTAREA_CHILD_SECRET'),
      ),
      h('div', { contentEditable: true, attrs: { id: 'ce', role: 'textbox', 'aria-label': 'Editor' }, rect: { x: 10, y: 140, w: 300, h: 60 } },
        h('p', { attrs: { id: 'ce-p' }, rect: { x: 10, y: 140, w: 300, h: 20 } },
          h('span', { attrs: { id: 'ce-child' }, rect: { x: 10, y: 140, w: 300, h: 20 } }, 'CONTENTEDITABLE_DESC_SECRET'),
        ),
        h('span', { attrs: { id: 'ce-btn', role: 'button' }, rect: { x: 10, y: 170, w: 100, h: 20 } }, 'CONTENTEDITABLE_ROLE_SECRET'),
      ),
      h('button', { attrs: { id: 'btn-opt', 'aria-labelledby': 'opt-secret' }, rect: { x: 10, y: 220, w: 100, h: 30 } }, 'Go1'),
      h('button', { attrs: { id: 'btn-dl', 'aria-labelledby': 'dl-opt' }, rect: { x: 10, y: 260, w: 100, h: 30 } }, 'Go2'),
      h('button', { attrs: { id: 'btn-ta', 'aria-labelledby': 'ta-child' }, rect: { x: 10, y: 300, w: 100, h: 30 } }, 'Go3'),
      h('button', { attrs: { id: 'btn-ce', 'aria-labelledby': 'ce-child' }, rect: { x: 10, y: 340, w: 100, h: 30 } }, 'Go4'),
      h('button', { attrs: { id: 'btn-ce-root', 'aria-labelledby': 'ce' }, rect: { x: 10, y: 380, w: 100, h: 30 } }, 'Go5'),
    ),
  );

  const outputs = [
    dom.ext.pageRead({ mode: 'text' }),
    dom.ext.pageRead({ mode: 'wireframe' }),
    dom.ext.listElements({}),
    dom.ext.pageRead({ mode: 'text', selector: '#opt-secret' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#opt-secret' }),
    dom.ext.pageRead({ mode: 'text', selector: '#og' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#og' }),
    dom.ext.pageRead({ mode: 'text', selector: '#dl' }),
    dom.ext.pageRead({ mode: 'text', selector: '#dl-opt' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#dl-opt' }),
    dom.ext.pageRead({ mode: 'text', selector: '#ta-child' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#ta-child' }),
    dom.ext.pageRead({ mode: 'text', selector: '#ce-child' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#ce-child' }),
    dom.ext.pageRead({ mode: 'wireframe', selector: '#ce-btn' }),
  ];

  const combined = JSON.stringify(outputs);
  for (const secret of [
    'OPTION_SECRET',
    'DATALIST_SECRET',
    'TEXTAREA_CHILD_SECRET',
    'CONTENTEDITABLE_DESC_SECRET',
    'CONTENTEDITABLE_ROLE_SECRET',
  ]) {
    assert.ok(!combined.includes(secret), `leaked field/contenteditable secret: ${secret}`);
  }
  assert.equal(dom.ext.pageRead({ mode: 'text', selector: '#opt-secret' }).text, '');
  assert.deepEqual(dom.ext.pageRead({ mode: 'wireframe', selector: '#opt-secret' }).nodes, []);
  assert.equal(dom.ext.pageRead({ mode: 'text', selector: '#ce-child' }).text, '');
  assert.deepEqual(dom.ext.pageRead({ mode: 'wireframe', selector: '#ce-child' }).nodes, []);
});

test('R1-F3: stale ref from document A yields E_STALE_REF in document B even after B is read', () => {
  // Document A
  const docA = createFakeDom({ url: 'https://shop.example.com/page-a' });
  const btnA = docA.h('button', { attrs: { id: 'buy' }, rect: { x: 10, y: 10, w: 100, h: 30 } }, 'Buy A');
  docA.body.append(docA.h('main', { rect: { x: 0, y: 0, w: 500, h: 300 } }, btnA));
  const wfA = docA.ext.pageRead({ mode: 'wireframe' });
  const refA = wfA.nodes[0].children[0].ref;
  assert.match(refA, REF_RE);

  // Full navigation to Document B (new realm) AND read B so B issues its own first ref.
  const docB = createFakeDom({ url: 'https://shop.example.com/page-b' });
  const btnB = docB.h('button', { attrs: { id: 'delete' }, rect: { x: 10, y: 10, w: 100, h: 30 } }, 'Delete B');
  const inpB = docB.h('input', { attrs: { id: 'confirm', type: 'text' }, value: '', rect: { x: 10, y: 50, w: 100, h: 30 } });
  docB.body.append(docB.h('main', { rect: { x: 0, y: 0, w: 500, h: 300 } }, btnB, inpB));
  const wfB = docB.ext.pageRead({ mode: 'wireframe' });
  const refB = wfB.nodes[0].children[0].ref;
  assert.match(refB, REF_RE);
  assert.notEqual(refA, refB, 'document B must mint a distinct generation prefix');

  // Using A's ref on B must fail with E_STALE_REF and never click/fill B's element.
  assert.deepEqual(docB.ext.click({ ref: refA }), { error: 'E_STALE_REF' });
  assert.deepEqual(docB.ext.fill({ ref: refA, value: 'oops' }), { error: 'E_STALE_REF' });
  assert.deepEqual(docB.ext.listElements({ ref: refA }), { error: 'E_STALE_REF' });
  assert.equal(btnB.clicks, 0);
  assert.equal(inpB.value, '');

  // Document B's own ref works normally.
  assert.deepEqual(docB.ext.click({ ref: refB }), { clicked: true, ref: refB });
  assert.equal(btnB.clicks, 1);

  // Same-realm SPA navigation followed by fresh read also rotates generation so prior ref stays stale.
  docB.location.href = 'https://shop.example.com/page-c';
  const wfC = docB.ext.pageRead({ mode: 'wireframe' });
  const refC = wfC.nodes[0].children[0].ref;
  assert.match(refC, REF_RE);
  assert.notEqual(refC, refB);
  assert.deepEqual(docB.ext.click({ ref: refB }), { error: 'E_STALE_REF' });
  assert.equal(btnB.clicks, 1);
});

test('R1-F4: hostile tag lengths and dense multibyte wireframes stay under the 1 MiB frame limit', () => {
  // Case 1: 500 interactive custom elements with ~2200-char tag names (previously >1 MiB).
  const dom1 = createFakeDom();
  const container1 = dom1.h('div', { rect: { x: 0, y: 0, w: 1200, h: 800 } });
  const hugeTag = `x-${'a'.repeat(2200)}`;
  for (let i = 0; i < 500; i += 1) {
    container1.append(
      dom1.h(hugeTag, {
        attrs: { role: 'button', name: 'n'.repeat(200), 'aria-label': `Btn ${i}` },
        rect: { x: 10, y: 10, w: 80, h: 24 },
      }, 'Go'),
    );
  }
  dom1.body.append(container1);

  const wf1 = dom1.ext.pageRead({ mode: 'wireframe', max_nodes: 500 });
  assert.equal(wf1.mode, 'wireframe');
  assert.equal(wf1.node_count, 500);
  for (const node of wf1.nodes) {
    assert.ok(node.tag.length <= 32, `tag length must be <= 32, got ${node.tag.length}`);
  }
  const bytes1 = Buffer.byteLength(JSON.stringify({ type: 'result', id: '00000000-0000-0000-0000-000000000000', ok: true, data: wf1 }), 'utf8');
  assert.ok(bytes1 < 1024 * 1024, `serialized frame must stay under 1 MiB, got ${bytes1}`);

  // Case 2: 500 nodes packed with 3-byte UTF-8 characters in every string field -> triggers byte-budget truncation.
  const dom2 = createFakeDom();
  const container2 = dom2.h('div', { rect: { x: 0, y: 0, w: 1200, h: 800 } });
  const cjkName = '漢'.repeat(100);
  const cjkLabel = '語'.repeat(120);
  const cjkPlaceholder = '文'.repeat(120);
  for (let i = 0; i < 500; i += 1) {
    container2.append(
      dom2.h('input', {
        attrs: { type: 'text', name: cjkName, 'aria-label': cjkLabel, placeholder: cjkPlaceholder },
        rect: { x: 10, y: 10, w: 200, h: 30 },
      }),
    );
  }
  dom2.body.append(container2);

  const wf2 = dom2.ext.pageRead({ mode: 'wireframe', max_nodes: 500 });
  assert.equal(wf2.mode, 'wireframe');
  assert.equal(wf2.truncated, true, 'oversized dense wireframe must truncate under byte budget');
  assert.ok(wf2.node_count > 0 && wf2.node_count < 500, `expected pruned node_count, got ${wf2.node_count}`);
  const bytes2 = Buffer.byteLength(JSON.stringify({ type: 'result', id: '00000000-0000-0000-0000-000000000000', ok: true, data: wf2 }), 'utf8');
  assert.ok(bytes2 < 1024 * 1024, `serialized dense frame must stay under 1 MiB, got ${bytes2}`);
});

test('deep component wrappers preserve dialog controls, country text and privacy', () => {
  const dom = createFakeDom();
  const { h } = dom;
  const save = h('button', { rect: { x: 10, y: 22, w: 60, h: 32 } }, 'Save');
  let panel = h('div', { attrs: { role: 'dialog' } },
    h('span', {}, 'Poland'), save,
    h('input', { attrs: { type: 'password' }, value: 'SECRET' }),
    h('div', { hidden: true }, 'HIDDEN'));
  for (let i = 0; i < 48; i++) panel = h('div', {}, panel);
  dom.body.append(panel);
  const wf = dom.ext.pageRead({ mode: 'wireframe' });
  const md = dom.ext.pageRead({ mode: 'text' });
  assert.match(md.text, /Poland/);
  assert.doesNotMatch(JSON.stringify([wf, md]), /SECRET|HIDDEN|password/);
  const button = wf.nodes.find(n => n.role === 'dialog')?.children?.find(n => n.tag === 'button');
  assert.match(button?.ref ?? '', REF_RE);
  dom.ext.click({ ref: button.ref });
  assert.equal(save.clicks, 1);
});

test('ARIA grids keep separate data rows, empty states and action refs without field values', () => {
  const dom = createFakeDom();
  const { h } = dom;
  const role = (role, ...children) => h('div', { attrs: { role } }, ...children);
  const rows = Array.from({ length: 10 }, (_, i) =>
    role('row', role('gridcell', String(i)), role('gridcell', 'Version ' + i),
      role('gridcell', h('input', { value: 'PRIVATE' }), h('span', { hidden: true }, 'PRIVATE'), 'Active')));
  dom.body.append(h('console-table', {}, role('grid', role('rowgroup', ...rows),
    role('row', role('cell', 'No results')),
    role('row', role('cell', 'Pro | Plus'), role('cell',
      h('button', { rect: { x: 5, y: 1, w: 60, h: 20 } }, 'Details'))))));
  const { text } = dom.ext.pageRead({ mode: 'text', selector: 'console-table' });
  assert.match(text, /\| 9 \| Version 9 \| Active \|/);
  assert.ok(text.includes('| Pro \\| Plus | Details |'));
  assert.ok(text.includes('No results'));
  const wf = dom.ext.pageRead({ mode: 'wireframe' });
  const grid = wf.nodes.find(node => node.role === 'grid');
  assert.equal(grid.children.length, 12);
  assert.match(grid.children[9].text, /Version 9/);
  assert.match(grid.children[11].children[0].ref, REF_RE);
  assert.ok(!(text + JSON.stringify(wf)).includes('PRIVATE'));
});
