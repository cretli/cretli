import { ensureChatWidget } from './ensureChatWidget.js';
/**
 * Replaces `cretli-widget id=<id>` / `cretli-ref todo=<id>` marker lines in rendered markdown with
 * `<cr-chat-widget>` hosts. Only basic DOM methods are used (childNodes, insertBefore, removeChild,
 * replaceChild, setAttribute) so the logic can be unit tested in node without a DOM library.
 */

const WIDGET_MARKER = /^cretli-widget\s+id=([A-Za-z0-9-]{1,128})$/i;
const TODO_MARKER = /^cretli-ref\s+todo=([A-Za-z0-9-]{1,128})$/i;
const TEXT_NODE = 3;
const ELEMENT_NODE = 1;
/** Elements that accept block content, so a widget may replace a marker text node directly. */
const FLOW_CONTAINERS = new Set(['LI', 'DIV', 'TD', 'TH', 'BLOCKQUOTE', 'SECTION', 'DD']);

/**
 * @param {string} text one text node value
 * @returns {{ widgetId: string } | { todoId: string } | null}
 */
export function parseChatWidgetMarker(text) {
  const value = String(text || '').trim();
  const widget = WIDGET_MARKER.exec(value);
  if (widget) return { widgetId: widget[1] };
  const todo = TODO_MARKER.exec(value);
  if (todo) return { todoId: todo[1] };
  return null;
}

function collectTextNodes(node, out) {
  for (const child of Array.from(node.childNodes || [])) {
    if (child.nodeType === TEXT_NODE) out.push(child);
    else if (child.nodeType === ELEMENT_NODE && !isCodeElement(child)) collectTextNodes(child, out);
  }
  return out;
}

// Markers inside code blocks are shown verbatim, never turned into widgets.
function isCodeElement(node) {
  const tag = String(node.tagName || '').toUpperCase();
  return tag === 'CODE' || tag === 'PRE';
}

/** Whitespace-only text and `<br>` are separators, not content. */
function isSeparator(node) {
  if (node.nodeType === TEXT_NODE) return !String(node.nodeValue || '').trim();
  return node.nodeType === ELEMENT_NODE && String(node.tagName || '').toUpperCase() === 'BR';
}

function trimSeparators(nodes) {
  let start = 0;
  let end = nodes.length;
  while (start < end && isSeparator(nodes[start])) start += 1;
  while (end > start && isSeparator(nodes[end - 1])) end -= 1;
  return nodes.slice(start, end);
}

/**
 * A widget is a block element and must not sit inside `<p>`. With markdown `breaks: true`
 * "text\nmarker" renders as one paragraph, so the paragraph is split around the marker:
 * content before stays in a `<p>`, then the widget, then the content after in a new `<p>`.
 * The `<br>` that only separated the marker line is dropped; a marker-only paragraph becomes
 * just the widget.
 */
function placeInParagraph(paragraph, markerNode, host) {
  const container = paragraph.parentNode;
  const doc = paragraph.ownerDocument;
  const children = Array.from(paragraph.childNodes);
  const index = children.indexOf(markerNode);
  const before = trimSeparators(children.slice(0, index));
  const after = trimSeparators(children.slice(index + 1));
  for (const part of [before, null, after]) {
    if (part === null) {
      container.insertBefore(host, paragraph);
      continue;
    }
    if (!part.length) continue;
    const piece = doc.createElement('p');
    for (const node of part) piece.appendChild(node);
    container.insertBefore(piece, paragraph);
  }
  container.removeChild(paragraph);
}

/**
 * @param {any} root rendered markdown host
 * @param {string | undefined} chatId
 * @returns {number} number of widget hosts inserted
 */
export function replaceChatWidgetMarkers(root, chatId) {
  const doc = root?.ownerDocument;
  if (!doc) return 0;
  let inserted = 0;
  for (const node of collectTextNodes(root, [])) {
    const marker = parseChatWidgetMarker(node.nodeValue);
    const parent = node.parentNode;
    if (!marker || !parent) continue;
    const isParagraph = String(parent.tagName || '').toUpperCase() === 'P' && Boolean(parent.parentNode);
    // Inside inline formatting (e.g. **…marker…**) a block widget would end up nested in the
    // paragraph; such a marker stays plain text.
    if (!isParagraph && parent !== root && !FLOW_CONTAINERS.has(String(parent.tagName || '').toUpperCase())) continue;
    const host = doc.createElement('cr-chat-widget');
    ensureChatWidget(host);
    if ('widgetId' in marker) host.setAttribute('data-widget-id', marker.widgetId);
    else host.setAttribute('data-todo-id', marker.todoId);
    host.setAttribute('data-chat-id', String(chatId || ''));
    if (isParagraph) placeInParagraph(parent, node, host);
    else parent.replaceChild(host, node);
    inserted += 1;
  }
  return inserted;
}
