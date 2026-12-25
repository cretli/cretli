/**
 * Turns a parsed `uiautomator` hierarchy of one app into GUI v1 elements.
 *
 * This is the privacy boundary of `android_read` and `android_find`: the values
 * of input fields and everything inside a password node are dropped here, before
 * the result is stored, logged or serialized. Nothing downstream sees raw
 * attributes.
 */

import crypto from 'node:crypto';
import { GUI_LIMITS } from '../gui-use/contract.js';
import { guiError } from '../gui-use/errors.js';

/** Android reports the accessibility class, so subclasses of EditText keep it. */
const INPUT_CLASS = /(?:EditText|AutoCompleteTextView)$/;
const ROLES = /** @type {Array<[RegExp, string]>} */ ([
  [INPUT_CLASS, 'textbox'], [/CheckBox$/, 'checkbox'], [/Switch(?:Compat)?$/, 'switch'], [/ToggleButton$/, 'switch'],
  [/RadioButton$/, 'radio'], [/(?:Button|ImageButton)$/, 'button'], [/ImageView$/, 'image'], [/TextView$/, 'text'],
  [/(?:RecyclerView|ListView|GridView)$/, 'list'], [/ScrollView$/, 'scrollview'], [/SeekBar$/, 'slider'],
  [/Spinner$/, 'combobox'], [/WebView$/, 'webview'],
]);
/** A mirrored copy of a value this long is removed even inside a longer text. */
const MIN_CONTAINED_VALUE = 4;
const LIST_CLASS = /(?:RecyclerView|ListView|GridView)$/;
const BOUNDS = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/;

const clean = (value) => String(value || '').replace(/[\p{Cc}\s]+/gu, ' ').trim();
const fold = (value) => clean(value).toLowerCase();
const is = (node, name) => node.attrs[name] === 'true';
const isInput = (node) => INPUT_CLASS.test(node.attrs.class || '');
const isSensitive = (node) => isInput(node) || is(node, 'password');
const idName = (resourceId) => String(resourceId || '').split('/').pop() || '';

/** Every node must belong to the bound app; one foreign node rejects the whole view. */
function assertSinglePackage(nodes, pkg) {
  for (const node of nodes) {
    if (node.attrs.package !== pkg) throw guiError('unsupported-window', { detail: 'the view contains content of another or unknown package' });
    assertSinglePackage(node.children, pkg);
  }
}

/**
 * Length and digest of an input's value; length 0 means proven empty. The only
 * proofs are no text and no description, or a text equal to the hint attribute.
 * Any other text counts as a value, also when it may be an unreported hint.
 */
function fieldValue(attrs, fillable) {
  const text = String(attrs.text || ''), description = String(attrs['content-desc'] || '');
  const value = text || description;
  const empty = !fillable || !value || (Boolean(text) && text === attrs.hint);
  return { valueLength: empty ? 0 : value.length, valueDigest: empty ? '' : crypto.createHash('sha256').update(value).digest('hex') };
}

/** The form in which a typed value is remembered for redaction. */
export const hiddenValue = (text) => fold(text);

/** Values the user typed, so copies of them elsewhere in the view are removed too. */
function collectValues(nodes, values = new Set(), inPassword = false) {
  for (const node of nodes) {
    const password = inPassword || is(node, 'password');
    if (password || isInput(node)) {
      const text = fold(node.attrs.text);
      // An empty field may report its hint as text; a hint is not a value.
      if (text && text !== fold(node.attrs.hint)) values.add(text);
      // Some web inputs carry the value in the description instead.
      if (!text || password) {
        const desc = fold(node.attrs['content-desc']);
        if (desc) values.add(desc);
      }
    }
    collectValues(node.children, values, password);
  }
  return values;
}

/** Removes the given typed values, and copies of them, from labels. */
export function redactor(values) {
  const list = [...values];
  return (raw) => {
    const label = clean(raw);
    const folded = label.toLowerCase();
    if (!label || list.some((value) => folded === value || (value.length >= MIN_CONTAINED_VALUE && folded.includes(value)))) return '';
    return label.slice(0, GUI_LIMITS.label);
  };
}

/**
 * @param {{ roots: any[], cut: boolean }} tree from `parseUiTree`
 * @param {{ package: string }} options
 * @returns {{ items: Array<{ id: string, parentId?: string, depth: number, role: string, label: string,
 *   resourceName: string, state: Record<string, boolean>, actions: string[], bounds: Record<string, any>, key: string,
 *   where: string, twin: boolean, scrollable: boolean, valueLength: number, valueDigest: string }>,
 *   partial: boolean, hidden: Set<string> }}
 */
export function buildGuiItems(tree, { package: pkg }) {
  assertSinglePackage(tree.roots, pkg);
  const hidden = collectValues(tree.roots);
  const safe = redactor(hidden);

  /** Text and description of an ordinary node; inputs and passwords never give theirs. */
  const ownLabel = (node, inPassword) => {
    if (inPassword) return '';
    if (isInput(node)) return safe(node.attrs.hint);
    return safe(node.attrs['content-desc']) || safe(node.attrs.text) || safe(node.attrs.hint);
  };
  /** Compose and row layouts put the caption of a clickable parent into its children. */
  const captionOf = (node) => {
    const parts = [];
    const walk = (children) => {
      for (const child of children) {
        if (is(child, 'clickable') || isSensitive(child)) continue;
        const label = ownLabel(child, false);
        if (label) parts.push(label);
        walk(child.children);
      }
    };
    walk(node.children);
    return safe([...new Set(parts)].join(' '));
  };

  /**
   * The captions of one list row. A recycled row keeps its place and its button
   * labels, so only its content tells it apart from the one that was read.
   */
  const rowDigest = (row) => {
    const parts = [];
    const walk = (node) => {
      if (isSensitive(node)) return;
      parts.push(ownLabel(node, false));
      node.children.forEach(walk);
    };
    walk(row);
    return crypto.createHash('sha256').update(JSON.stringify(parts.filter(Boolean))).digest('base64url').slice(0, 16);
  };

  const items = [];
  const identities = new Map();
  let partial = tree.cut === true;
  const visit = (nodes, path, parentId, depth, inPassword, row = '', inList = false) => {
    nodes.forEach((node, index) => {
      const attrs = node.attrs;
      const password = inPassword || is(node, 'password');
      const editable = isInput(node);
      const clickable = is(node, 'clickable');
      const where = `${path}${index}`;
      const rowHere = inList ? rowDigest(node) : row;
      // A web page that exposes no accessibility nodes cannot be read through this.
      if (/WebView$/.test(attrs.class || '') && !node.children.length) partial = true;
      let ownParent = parentId, ownDepth = depth;
      const match = BOUNDS.exec(attrs.bounds || '');
      const [x1, y1, x2, y2] = match ? match.slice(1).map(Number) : [0, 0, 0, 0];
      const resourceName = safe(idName(attrs['resource-id']));
      let label = ownLabel(node, password && !is(node, 'password'));
      if (is(node, 'password')) label = safe(attrs.hint);
      if (!label && (clickable || editable) && !password) label = captionOf(node);
      if (!label && (clickable || editable || password) && resourceName) label = `id:${resourceName}`.slice(0, GUI_LIMITS.label);
      const useful = label || clickable || editable || password || is(node, 'checkable') || is(node, 'scrollable');
      if (useful && x2 > x1 && y2 > y1) {
        const found = ROLES.find(([pattern]) => pattern.test(attrs.class || ''));
        const id = `n${items.length}`;
        items.push({
          id,
          ...(parentId !== undefined ? { parentId } : {}),
          depth,
          role: found ? found[1] : clickable ? 'button' : 'group',
          label,
          resourceName,
          state: {
            enabled: is(node, 'enabled'),
            visible: true,
            focused: is(node, 'focused'),
            selected: is(node, 'selected'),
            ...(is(node, 'checkable') ? { checked: is(node, 'checked') } : {}),
            editable,
            password: is(node, 'password'),
          },
          actions: [...(clickable ? ['click'] : []), ...(editable && !password ? ['fill'] : [])],
          bounds: { x: x1, y: y1, width: x2 - x1, height: y2 - y1, unit: 'px', coordinateSpace: 'screen' },
          // Identity without the position, so that a look-alike anywhere makes a ref ambiguous.
          // A recycled list row is told apart by its content.
          key: `${attrs.class || ''}|${resourceName}|${rowHere}`,
          // Position in the tree, checked separately; never published.
          where,
          twin: false,
          scrollable: is(node, 'scrollable'),
          // Only for `android_fill`; neither is ever published.
          ...fieldValue(attrs, editable && !password),
        });
        // Two elements a reader cannot tell apart are ambiguous.
        const identity = JSON.stringify([items.at(-1).role, label, items.at(-1).key]);
        identities.set(identity, [...(identities.get(identity) || []), items.at(-1)]);
        ownParent = id;
        ownDepth = depth + 1;
      }
      visit(node.children, `${where}.`, ownParent, ownDepth, password, rowHere, is(node, 'scrollable') || LIST_CLASS.test(attrs.class || ''));
    });
  };
  visit(tree.roots, '', undefined, 0, false);
  for (const same of identities.values()) if (same.length > 1) for (const item of same) item.twin = true;
  if (!items.length) partial = true;
  // `hidden` stays in memory: it redacts an older view before it is compared.
  return { items, partial, hidden };
}

/** One line per labelled element, indented by hierarchy. */
export const textLine = (item) => `${'  '.repeat(Math.min(item.depth, 12))}${item.role}: ${item.label}${item.state.editable || item.state.password ? ' (value hidden)' : ''}`;

/** Keeps document order until a limit is reached; a cut result is reported. */
export function limitItems(items, { maxNodes, maxChars }) {
  const out = [];
  let chars = 0;
  for (const item of items) {
    if (out.length >= Math.min(maxNodes, GUI_LIMITS.elements) || chars + item.label.length > maxChars) return { items: out, truncated: true };
    chars += item.label.length;
    out.push(item);
  }
  return { items: out, truncated: false };
}

/**
 * Matches sanitized labels and resource names only, so a query cannot probe a
 * hidden value. Each hit brings its nearest clickable ancestor along.
 */
export function findItems(items, query, limit) {
  const wanted = fold(query);
  const hits = items.filter((item) => item.label.toLowerCase().includes(wanted) || item.resourceName.toLowerCase().includes(wanted));
  const byId = new Map(items.map((item) => [item.id, item]));
  const picked = new Set();
  const matches = hits.slice(0, limit);
  for (const hit of matches) {
    picked.add(hit.id);
    if (hit.actions.includes('click')) continue;
    for (let parent = byId.get(hit.parentId); parent; parent = byId.get(parent.parentId)) {
      if (parent.actions.includes('click')) { picked.add(parent.id); break; }
    }
  }
  return {
    // Parents that are not part of the answer are skipped over.
    items: items.filter((item) => picked.has(item.id)).map(({ parentId, ...item }) => {
      let parent = parentId;
      while (parent !== undefined && !picked.has(parent)) parent = byId.get(parent)?.parentId;
      return parent === undefined ? item : { ...item, parentId: parent };
    }),
    matches: matches.map((item) => item.id),
    truncated: hits.length > matches.length,
  };
}

/**
 * Items as entries of a view diff. Android gives no lasting element id, so an
 * element counts as the same one only at the same place in the tree and on
 * screen; a replacement elsewhere is one removed and one added.
 */
export const diffElements = (items) => items.map(({ key, where, bounds, role, label, state, resourceName }) => ({
  key: `${key}@${where}@${bounds.x},${bounds.y}`, role, label, state, name: resourceName,
}));
