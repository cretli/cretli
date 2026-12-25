/**
 * GUI Use wire contract, schemaVersion 1. Platform independent: no DOM, ADB or
 * OS dependency. Validators are strict (unknown keys are rejected) so that an
 * adapter cannot leak field values or native handles through extra properties.
 *
 * Snapshot: { schemaVersion, target, window, view, elements, capabilities,
 *             truncated, text? }
 * Element:  { id, role, label, state, actions, parentId?, bounds? }
 * Action:   { schemaVersion, type: 'click'|'fill', ref, text? }
 * Result:   { schemaVersion, status, code?, retryAfterMs?, effect? }
 * Effect:   { met, waitedMs, heldBefore?, changes?, fullRead?, view? }
 * Changes:  { added, changed, removed, truncated }; added and changed may carry
 *           a ref in `id`, changed lists the changed `fields`.
 */

import { guiError, isGuiErrorCode, isRetryAfterMs } from './errors.js';

export const GUI_SCHEMA_VERSION = 1;

/** Every capability is declared explicitly; a missing one is not "unknown". */
export const GUI_CAPABILITIES = Object.freeze(['read', 'elements', 'click', 'fill', 'bounds', 'relations', 'multiWindow']);
export const GUI_ACTIONS = Object.freeze(['click', 'fill']);
export const GUI_RESULT_STATUSES = Object.freeze(['dispatched', 'confirmed', 'unknown']);
export const GUI_STATE_FLAGS = Object.freeze(['enabled', 'visible', 'focused', 'selected', 'checked', 'expanded', 'editable', 'password', 'required']);
export const GUI_UNITS = Object.freeze(['px', 'dp', 'pt', 'css-px']);
/** Origin of bounds: the whole (virtual) screen, a window, a viewport or a document. */
export const GUI_COORDINATE_SPACES = Object.freeze(['screen', 'window', 'viewport', 'document']);

/** Why a full view was returned instead of changes. */
export const GUI_FULL_READ_REASONS = Object.freeze(['no-base', 'expired', 'partial', 'window-changed', 'generation-changed', 'access-changed']);

export const GUI_LIMITS = Object.freeze({ id: 256, role: 64, label: 512, elements: 2000, text: 200_000, fillText: 2000 });

const PLATFORM_RE = /^[a-z][a-z0-9-]{1,31}$/;

const fail = (detail) => guiError('invalid-contract', { detail });
const isPlain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function object(value, name, keys) {
  if (!isPlain(value)) throw fail(`${name} must be an object`);
  // Only the key is echoed, never the value.
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw fail(`${name} has unknown key ${key}`);
  return value;
}

function string(value, name, max, { empty = false } = {}) {
  if (typeof value !== 'string' || value.length > max || (!empty && !value)) throw fail(`${name} must be a string of at most ${max} characters`);
  return value;
}

function bool(value, name) {
  if (typeof value !== 'boolean') throw fail(`${name} must be a boolean`);
  return value;
}

/** Rejects any other schema version before looking at the rest of the payload. */
export function assertSchemaVersion(value) {
  if (!isPlain(value) || value.schemaVersion !== GUI_SCHEMA_VERSION) throw guiError('unsupported-schema-version');
}

export function validateCapabilities(value) {
  object(value, 'capabilities', GUI_CAPABILITIES);
  for (const name of GUI_CAPABILITIES) bool(value[name], `capabilities.${name}`);
  return value;
}

export function validateTarget(value) {
  object(value, 'target', ['platform', 'id', 'generation']);
  if (typeof value.platform !== 'string' || !PLATFORM_RE.test(value.platform)) throw fail('target.platform is invalid');
  string(value.id, 'target.id', GUI_LIMITS.id);
  if (!Number.isSafeInteger(value.generation) || value.generation < 0) throw fail('target.generation must be a non-negative integer');
  return value;
}

export function validateWindow(value) {
  object(value, 'window', ['id']);
  string(value.id, 'window.id', GUI_LIMITS.id);
  return value;
}

/** `view.target` and `view.window` repeat the IDs the view was read from. */
export function validateView(value) {
  object(value, 'view', ['id', 'target', 'window', 'partial']);
  for (const key of ['id', 'target', 'window']) string(value[key], `view.${key}`, GUI_LIMITS.id);
  bool(value.partial, 'view.partial');
  return value;
}

/** Negative origins are valid (monitors left of or above the primary one). */
export function validateBounds(value) {
  object(value, 'bounds', ['x', 'y', 'width', 'height', 'unit', 'coordinateSpace', 'scale']);
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isFinite(value[key])) throw fail(`bounds.${key} must be a finite number`);
  }
  if (value.width < 0 || value.height < 0) throw fail('bounds size must not be negative');
  if (!GUI_UNITS.includes(value.unit)) throw fail('bounds.unit is invalid');
  if (!GUI_COORDINATE_SPACES.includes(value.coordinateSpace)) throw fail('bounds.coordinateSpace is invalid');
  if (value.scale !== undefined && !(Number.isFinite(value.scale) && value.scale > 0)) throw fail('bounds.scale must be positive');
  return value;
}

export function validateElement(value) {
  object(value, 'element', ['id', 'role', 'label', 'state', 'actions', 'parentId', 'bounds']);
  string(value.id, 'element.id', GUI_LIMITS.id);
  string(value.role, 'element.role', GUI_LIMITS.role);
  string(value.label, 'element.label', GUI_LIMITS.label, { empty: true });
  object(value.state, 'element.state', GUI_STATE_FLAGS);
  for (const [key, flag] of Object.entries(value.state)) bool(flag, `element.state.${key}`);
  if (!Array.isArray(value.actions) || new Set(value.actions).size !== value.actions.length
    || !value.actions.every((action) => GUI_ACTIONS.includes(action))) throw fail('element.actions is invalid');
  if (value.parentId !== undefined) string(value.parentId, 'element.parentId', GUI_LIMITS.id);
  if (value.bounds !== undefined) validateBounds(value.bounds);
  return value;
}

function validateRelations(elements, partial) {
  const parents = new Map(elements.map((element) => [element.id, element.parentId]));
  if (parents.size !== elements.length) throw fail('element ids must be unique');
  for (const element of elements) {
    const seen = new Set([element.id]);
    let parent = element.parentId;
    while (parent !== undefined) {
      // A partial view may cut off ancestors.
      if (!parents.has(parent)) {
        if (partial) break;
        throw fail('element.parentId has no element');
      }
      if (seen.has(parent)) throw fail('element parent cycle');
      seen.add(parent);
      parent = parents.get(parent);
    }
  }
}

/**
 * Validates one read result, including consistency between declared
 * capabilities and the data: text, elements, bounds, relations and actions may
 * only appear when the adapter declares them.
 */
export function validateSnapshot(value) {
  assertSchemaVersion(value);
  object(value, 'snapshot', ['schemaVersion', 'target', 'window', 'view', 'elements', 'capabilities', 'truncated', 'text']);
  validateTarget(value.target);
  validateWindow(value.window);
  validateView(value.view);
  if (value.view.target !== value.target.id || value.view.window !== value.window.id) throw fail('view does not belong to this target and window');
  const capabilities = validateCapabilities(value.capabilities);
  if (!capabilities.read && !capabilities.elements) throw guiError('capability-unavailable', { detail: 'read' });
  bool(value.truncated, 'snapshot.truncated');
  if (value.text !== undefined) {
    if (!capabilities.read) throw fail('text without the read capability');
    string(value.text, 'snapshot.text', GUI_LIMITS.text, { empty: true });
  }
  if (!Array.isArray(value.elements) || value.elements.length > GUI_LIMITS.elements) throw fail('snapshot.elements is invalid');
  if (value.elements.length && !capabilities.elements) throw fail('elements without the elements capability');
  for (const element of value.elements) {
    validateElement(element);
    if (element.bounds !== undefined && !capabilities.bounds) throw fail('bounds without the bounds capability');
    if (element.parentId !== undefined && !capabilities.relations) throw fail('parentId without the relations capability');
    for (const action of element.actions) if (!capabilities[action]) throw fail(`action ${action} without its capability`);
  }
  validateRelations(value.elements, value.view.partial || value.truncated);
  return value;
}

export function validateAction(value) {
  assertSchemaVersion(value);
  object(value, 'action', ['schemaVersion', 'type', 'ref', 'text']);
  if (!GUI_ACTIONS.includes(value.type)) throw fail('action.type is invalid');
  string(value.ref, 'action.ref', GUI_LIMITS.id);
  if (value.type === 'fill') string(value.text, 'action.text', GUI_LIMITS.fillText, { empty: true });
  else if (value.text !== undefined) throw fail('action.text is only valid for fill');
  return value;
}

function validateStateFlags(value, name) {
  object(value, name, GUI_STATE_FLAGS);
  for (const [key, flag] of Object.entries(value)) bool(flag, `${name}.${key}`);
}

export function validateChanges(value) {
  object(value, 'changes', ['added', 'changed', 'removed', 'truncated']);
  bool(value.truncated, 'changes.truncated');
  for (const group of ['added', 'changed', 'removed']) {
    if (!Array.isArray(value[group]) || value[group].length > GUI_LIMITS.elements) throw fail(`changes.${group} is invalid`);
    const keys = ['role', 'label', 'state', ...(group === 'removed' ? [] : ['id']), ...(group === 'changed' ? ['fields'] : [])];
    for (const element of value[group]) {
      object(element, `changes.${group}`, keys);
      string(element.role, 'element.role', GUI_LIMITS.role);
      string(element.label, 'element.label', GUI_LIMITS.label, { empty: true });
      validateStateFlags(element.state, 'element.state');
      if (element.id !== undefined) string(element.id, 'element.id', GUI_LIMITS.id);
      if (group === 'changed' && !(Array.isArray(element.fields) && element.fields.every((field) => ['role', 'label', 'state'].includes(field)))) {
        throw fail('changes.changed.fields is invalid');
      }
    }
  }
  return value;
}

function validateEffect(value) {
  object(value, 'effect', ['met', 'waitedMs', 'heldBefore', 'changes', 'fullRead', 'view']);
  bool(value.met, 'effect.met');
  if (!Number.isSafeInteger(value.waitedMs) || value.waitedMs < 0) throw fail('effect.waitedMs is invalid');
  if (value.heldBefore !== undefined) bool(value.heldBefore, 'effect.heldBefore');
  if (value.changes !== undefined) validateChanges(value.changes);
  if (value.fullRead !== undefined && !GUI_FULL_READ_REASONS.includes(value.fullRead)) throw fail('effect.fullRead is invalid');
  if (value.view !== undefined) validateSnapshot(value.view);
}

/** A result reports what happened to dispatched input; it never echoes text. */
export function validateResult(value) {
  assertSchemaVersion(value);
  object(value, 'result', ['schemaVersion', 'status', 'code', 'retryAfterMs', 'effect']);
  if (!GUI_RESULT_STATUSES.includes(value.status)) throw fail('result.status is invalid');
  if (value.code !== undefined && !isGuiErrorCode(value.code)) throw fail('result.code is invalid');
  if (value.retryAfterMs !== undefined && !isRetryAfterMs(value.retryAfterMs)) throw fail('result.retryAfterMs is invalid');
  if (value.effect !== undefined) validateEffect(value.effect);
  return value;
}
