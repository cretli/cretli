import assert from 'node:assert/strict';
import { parseChatWidgetMarker, replaceChatWidgetMarkers } from '../app_front/features/chat/widgets/widgetMarkers.js';

/**
 * Minimal DOM (no jsdom in this suite): just the node API replaceChatWidgetMarkers uses.
 * Trees mirror what markdown-it renders with `breaks: true`, e.g. "Opis\nmarker" becomes
 * <p>Opis<br>\nmarker</p>.
 */
class FakeNode {
  constructor(doc, nodeType, tagName = '', nodeValue = '') {
    this.ownerDocument = doc;
    this.nodeType = nodeType;
    this.tagName = tagName.toUpperCase();
    this.nodeValue = nodeValue;
    this.childNodes = [];
    this.parentNode = null;
    this.attributes = {};
  }

  setAttribute(name, value) { this.attributes[name] = String(value); }

  detach() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.childNodes;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentNode = null;
  }

  appendChild(child) {
    child.detach();
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  insertBefore(child, ref) {
    child.detach();
    const index = this.childNodes.indexOf(ref);
    assert.ok(index >= 0, 'insertBefore reference must be a child');
    child.parentNode = this;
    this.childNodes.splice(index, 0, child);
    return child;
  }

  removeChild(child) {
    assert.equal(child.parentNode, this);
    child.detach();
    return child;
  }

  replaceChild(next, old) {
    this.insertBefore(next, old);
    return this.removeChild(old);
  }
}

const doc = {
  createElement: (tag) => new FakeNode(doc, 1, tag),
};
const text = (value) => new FakeNode(doc, 3, '', value);
function el(tag, ...children) {
  const node = new FakeNode(doc, 1, tag);
  for (const child of children) node.appendChild(typeof child === 'string' ? text(child) : child);
  return node;
}
const br = () => el('br');

/** Serializes to a compact form: elements as <tag attr>, text verbatim. */
function html(node) {
  if (node.nodeType === 3) return node.nodeValue;
  const tag = node.tagName.toLowerCase();
  const attrs = Object.entries(node.attributes).map(([key, value]) => ` ${key}="${value}"`).join('');
  return `<${tag}${attrs}>${node.childNodes.map(html).join('')}</${tag}>`;
}
const inner = (root) => root.childNodes.map(html).join('');
const widget = (id) => `<cr-chat-widget data-widget-id="${id}" data-chat-id="chat-1"></cr-chat-widget>`;

// Parser
assert.deepEqual(parseChatWidgetMarker('  cretli-widget id=abc-1 \n'), { widgetId: 'abc-1' });
assert.deepEqual(parseChatWidgetMarker('cretli-ref todo=todo-123'), { todoId: 'todo-123' });
assert.equal(parseChatWidgetMarker('see cretli-widget id=abc'), null);
assert.equal(parseChatWidgetMarker('cretli-widget id=abc extra'), null);

// A marker-only paragraph becomes just the widget (block layout preserved).
{
  const root = el('div', el('p', 'cretli-widget id=abc'));
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 1);
  assert.equal(inner(root), widget('abc'));
}

// Text before the marker in the same paragraph is kept; the separating <br> is dropped.
{
  const root = el('div', el('p', 'Opis', br(), '\ncretli-widget id=abc'));
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 1);
  assert.equal(inner(root), `<p>Opis</p>${widget('abc')}`);
}

// Text after the marker is kept too.
{
  const root = el('div', el('p', 'cretli-widget id=abc', br(), '\nPo'));
  replaceChatWidgetMarkers(root, 'chat-1');
  // The leading newline of the text node is collapsed whitespace in HTML.
  assert.equal(inner(root), `${widget('abc')}<p>\nPo</p>`);
}

// Two markers in one paragraph both render, surrounding content and inline markup survive,
// and the widget is never nested inside <p>.
{
  const root = el('div',
    el('p', 'Opis ', el('strong', 'ważny'), br(), '\ncretli-widget id=abc', br(), '\ncretli-widget id=def', br(), '\nPo', br(), '\nkoniec'),
    el('p', 'Inny akapit'));
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 2);
  assert.equal(
    inner(root),
    `<p>Opis <strong>ważny</strong></p>${widget('abc')}${widget('def')}<p>\nPo<br></br>\nkoniec</p><p>Inny akapit</p>`,
  );
}

// Todo reference marker outside a paragraph (e.g. list item) replaces just the text node.
{
  const root = el('div', el('ul', el('li', 'cretli-ref todo=todo-9')));
  replaceChatWidgetMarkers(root, 'chat-1');
  assert.equal(inner(root), '<ul><li><cr-chat-widget data-todo-id="todo-9" data-chat-id="chat-1"></cr-chat-widget></li></ul>');
}

// Inline formatting spanning the marker line ("**intro\nmarker\nend**") would nest the block
// widget inside <p>; such a marker stays text and nothing is lost.
{
  const root = el('div', el('p', el('strong', 'intro', br(), '\ncretli-widget id=abc', br(), '\nend')));
  const before = inner(root);
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 0);
  assert.equal(inner(root), before);
  const emphasised = el('div', el('p', 'x', el('em', 'cretli-ref todo=todo-1')));
  assert.equal(replaceChatWidgetMarkers(emphasised, 'chat-1'), 0);
}

// A marker that is a direct child of the rendered root is replaced in place.
{
  const root = el('div', 'cretli-widget id=abc');
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 1);
  assert.equal(inner(root), widget('abc'));
}

// Markers in code are documentation, not widgets.
{
  const root = el('div', el('pre', el('code', 'cretli-widget id=abc')), el('p', el('code', 'cretli-widget id=def')));
  assert.equal(replaceChatWidgetMarkers(root, 'chat-1'), 0);
}

console.log('chat-widgets-markers: ok');
