/**
 * Chrome adapter of the GUI Use contract (schemaVersion 1), built on the existing
 * extension commands: `page_read`, `list_elements`, `fill` and `click`. It only
 * maps already sanitized bridge results and keeps the opaque ref bindings; all
 * access policy stays with the old tools and the bridge.
 *
 * The native ref `e<8 hex>-<n>` is scoped to one main-frame document and URL, so
 * its hex part serves as the target generation: a navigation changes it.
 */

import crypto from 'node:crypto';
import {
  DEFAULT_MAX_REFS,
  GUI_LIMITS,
  GUI_SCHEMA_VERSION,
  createGuiRefRegistry,
  guiError,
  validateSnapshot,
  viewEntries,
} from '../gui-use/index.js';

const PLATFORM = 'chrome';
const NATIVE_REF_RE = /^e([0-9a-f]{8})-[1-9]\d*$/;

/** Input types whose content `fill` can replace with a string. */
const FILLABLE_INPUT_TYPES = new Set([
  '', 'text', 'email', 'search', 'url', 'tel', 'number', 'date', 'datetime-local', 'month', 'week', 'time',
]);
const INPUT_ROLES = Object.freeze({
  checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', image: 'button',
  file: 'button', range: 'slider', number: 'spinbutton', search: 'searchbox',
});
const TAG_ROLES = Object.freeze({
  a: 'link', button: 'button', summary: 'button', textarea: 'textbox', select: 'combobox',
  h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
});

const nativeRefOf = (node) => (typeof node?.ref === 'string' && NATIVE_REF_RE.test(node.ref) ? node.ref : '');

/** Generation of the document the native refs belong to, or `fallback` without refs. */
function generationOf(nodes, fallback = 0) {
  for (const node of nodes) {
    const match = NATIVE_REF_RE.exec(nativeRefOf(node));
    if (match) return parseInt(match[1], 16);
  }
  return fallback;
}

function roleOf(node) {
  const tag = String(node.tag || '').toLowerCase();
  const explicit = String(node.role || '').trim().toLowerCase();
  const type = String(node.type || '').toLowerCase();
  const implicit = tag === 'input' ? (INPUT_ROLES[type] || 'textbox') : (TAG_ROLES[tag] || tag);
  return (explicit || implicit || 'generic').slice(0, GUI_LIMITS.role);
}

function isFillable(node) {
  const tag = String(node.tag || '').toLowerCase();
  if (tag === 'textarea' || tag === 'select') return true;
  if (tag === 'input') return FILLABLE_INPUT_TYPES.has(String(node.type || '').toLowerCase());
  // Contenteditable widgets announce themselves only through their role.
  const role = String(node.role || '').toLowerCase();
  return role === 'textbox' || role === 'searchbox';
}

/**
 * One bridge node as a contract element (without id and parent). Field values
 * are never part of the bridge payload, so none can reach the label.
 */
function toElement(node) {
  const hasRef = Boolean(nativeRefOf(node));
  const fillable = hasRef && isFillable(node);
  return {
    role: roleOf(node),
    label: String(node.label || node.text || node.placeholder || node.name || '').slice(0, GUI_LIMITS.label),
    state: { enabled: node.disabled !== true, visible: true, ...(fillable ? { editable: true } : {}) },
    actions: hasRef ? ['click', ...(fillable ? ['fill'] : [])] : [],
  };
}

/** @returns {Array<{ node: any, parent: number }>} depth-first, `parent` is an index or -1 */
function flattenWireframe(nodes, parent = -1, out = []) {
  for (const node of nodes) {
    out.push({ node, parent });
    if (Array.isArray(node.children)) flattenWireframe(node.children, out.length - 1, out);
  }
  return out;
}

const toBounds = (node) => ({
  x: node.x, y: node.y, width: Math.max(0, node.w), height: Math.max(0, node.h),
  unit: 'css-px', coordinateSpace: 'viewport',
});

const flatten = (source, data) => (source === 'wireframe'
  ? flattenWireframe(Array.isArray(data.nodes) ? data.nodes : [])
  : (Array.isArray(data.elements) ? data.elements : []).map((node) => ({ node, parent: -1 })));

/** Rows of a loading table are missing and a stalled page may be stale: neither proves that something is gone. */
const incomplete = (data) => data.truncated === true || data.tables_pending === true || data.rendering_stalled === true;

/**
 * A read as entries of a view diff, in the order `publish` numbers the elements.
 * The native ref identifies an element within one document.
 */
function view(source, data, limit) {
  const flat = flatten(source, data);
  const elements = flat.map(({ node }) => {
    const { role, label, state } = toElement(node);
    return { key: nativeRefOf(node) || `no-ref:${role}:${label}`, role, label, state, name: String(node.name || '').slice(0, GUI_LIMITS.label) };
  });
  return {
    entries: viewEntries(elements),
    partial: source === 'elems' ? elements.length >= (limit || 0) : incomplete(data),
    generation: generationOf(flat.map((row) => row.node)),
  };
}

/** Elements of a fresh re-read in the shape `registry.resolve` compares against. */
function toCandidates(source, data) {
  return flatten(source, data).map(({ node }, index) => ({
    ...toElement(node),
    key: nativeRefOf(node) || `no-ref:${index}`,
  }));
}

/**
 * @param {{ registry?: ReturnType<typeof createGuiRefRegistry>, maxRefs?: number }} [options]
 */
export function createChromeGuiAdapter({ registry = createGuiRefRegistry(), maxRefs = DEFAULT_MAX_REFS } = {}) {
  /** Opaque ref -> what is needed to re-read and forward it. The registry stays the authority. */
  const bindings = new Map();

  const scopeFor = (owner, tabId, generation, viewId) => ({
    chatId: owner.chatId,
    workspace: owner.workspace,
    context: `doc:${generation}`,
    target: { platform: PLATFORM, id: `tab:${tabId}`, generation },
    windowId: `tab:${tabId}:main`,
    viewId,
  });

  /**
   * Builds the public snapshot of one read and binds its refs.
   * @param {{ chatId: string, workspace: string }} owner
   * @param {{ tabId: number, source: 'text'|'wireframe'|'elems', data: any, limit?: number, maxNodes?: number, only?: number[] }} input
   * `only` publishes just these elements (a partial view) with their refs.
   */
  function publish(owner, { tabId, source, data, limit, maxNodes, only }) {
    const isText = source === 'text';
    const flat = isText ? [] : flatten(source, data);
    const generation = generationOf(flat.map((row) => row.node));
    const viewId = `view:${crypto.randomBytes(9).toString('base64url')}`;
    const scope = scopeFor(owner, tabId, generation, viewId);
    const rows = only ? only.map((index) => ({ ...flat[index], index, parent: -1 })) : flat.map((row, index) => ({ ...row, index }));
    const elements = rows.map(({ node, parent, index }) => ({
      id: `n${index}`,
      ...toElement(node),
      ...(parent >= 0 ? { parentId: `n${parent}` } : {}),
      ...(source === 'wireframe' ? { bounds: toBounds(node) } : {}),
    }));
    // The element listing has no truncation flag: a full page may hide more.
    const truncated = Boolean(only) || (source === 'elems' ? elements.length >= (limit || 0) : data.truncated === true);
    const offers = (action) => elements.some((element) => element.actions.includes(action));
    const capabilities = {
      read: source !== 'elems',
      elements: !isText,
      click: offers('click'),
      fill: offers('fill'),
      bounds: source === 'wireframe',
      relations: source === 'wireframe',
      multiWindow: false,
    };
    const snapshot = {
      schemaVersion: GUI_SCHEMA_VERSION,
      target: scope.target,
      window: { id: scope.windowId },
      view: { id: viewId, target: scope.target.id, window: scope.windowId, partial: truncated || incomplete(data) },
      elements,
      capabilities,
      truncated,
      ...(isText ? { text: String(data.text || '') } : {}),
    };
    // A text read carries no refs, so it must not supersede the refs of an element read.
    if (isText) return validateSnapshot(snapshot);
    const keys = new Map(rows.map(({ node, index }) => [`n${index}`, nativeRefOf(node) || `no-ref:${index}`]));
    const published = registry.publish(scope, snapshot, keys);
    published.elements.forEach((element, index) => {
      bindings.set(element.id, {
        chatId: owner.chatId, workspace: owner.workspace, tabId, viewId, source, maxNodes,
        generation, capabilities, nativeRef: nativeRefOf(rows[index].node),
      });
    });
    while (bindings.size > maxRefs) bindings.delete(bindings.keys().next().value);
    return published;
  }

  /**
   * Everything that can be refused without touching the browser.
   * @param {{ chatId: string, workspace: string }} owner
   * @param {{ tabId: number, ref: string, action: 'click'|'fill' }} input
   */
  function lookup(owner, { tabId, ref, action }) {
    // Native refs and unknown strings are simply not bound here.
    const binding = bindings.get(ref);
    if (!binding) throw guiError('unknown-ref');
    if (binding.chatId !== owner.chatId || binding.workspace !== owner.workspace || binding.tabId !== tabId) {
      throw guiError('foreign-scope');
    }
    if (!binding.capabilities[action]) throw guiError('capability-unavailable', { detail: action });
    if (!binding.nativeRef) throw guiError('action-unavailable');
    return binding;
  }

  /**
   * Checks the ref against a fresh read of the same source and returns the
   * native ref to forward. Throws without side effects.
   */
  function resolve(owner, { ref, action, binding, data }) {
    const nodes = flatten(binding.source, data).map((row) => row.node);
    const generation = generationOf(nodes, binding.generation);
    const element = registry.resolve(ref, {
      scope: scopeFor(owner, binding.tabId, generation, binding.viewId),
      action,
      elements: toCandidates(binding.source, data),
    });
    return element.key;
  }

  return { publish, lookup, resolve, view };
}
