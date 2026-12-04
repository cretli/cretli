/** Built-in chat widget type and props validation. */

import { isValidSettingsWidgetProps } from './types/settings.js';
import { ARCHIVE_WIDGET_REASON_MAX_LENGTH } from './types/archive.js';

export const MAX_WIDGET_PROPS_BYTES = 4096;

/** Display modes of the todo widget (card, list, tree); an option, never a data snapshot. */
export const TODO_WIDGET_MODES = Object.freeze(['card', 'list', 'tree']);

/** One todo widget shows at most this many todos (list mode); a reference list, not a dump. */
export const MAX_TODO_WIDGET_IDS = 20;

/**
 * Kinds of the `consent` widget. Each one is a reference to a pending prompt of one server consent
 * registry (`widget_trust` arrives with its registry in a later stage).
 */
export const CONSENT_WIDGET_KINDS = Object.freeze(['port_expose', 'browser_nav', 'device_run', 'widget_trust']);

const validators = new Map([
  ['todo', { keys: ['todo_ids', 'mode'], validate: (props) => Array.isArray(props.todo_ids) && props.todo_ids.length >= 1 && props.todo_ids.length <= MAX_TODO_WIDGET_IDS && props.todo_ids.every(isNonEmptyString) && (props.mode === undefined || TODO_WIDGET_MODES.includes(props.mode)) }],
  ['app', { keys: ['app_id', 'view'], validate: (props) => isNonEmptyString(props.app_id) && (props.view === undefined || ['status', 'embed'].includes(props.view)) }],
  ['decision', { keys: ['decision_id'], validate: (props) => isNonEmptyString(props.decision_id) }],
  ['usage', { keys: ['chat_id'], validate: (props) => props.chat_id === undefined || isNonEmptyString(props.chat_id) }],
  ['settings', { keys: ['section', 'tab'], validate: (props) => isValidSettingsWidgetProps(props) }],
  ['archive', {
    keys: ['chat_id', 'reason', 'auto_archive'],
    validate: (props) => (props.chat_id === undefined || isNonEmptyString(props.chat_id))
      && (props.reason === undefined || (typeof props.reason === 'string' && props.reason.trim().length <= ARCHIVE_WIDGET_REASON_MAX_LENGTH))
      && (props.auto_archive === undefined || typeof props.auto_archive === 'boolean'),
  }],
  ['mcp-app', { keys: ['resource_uri'], validate: (props) => isNonEmptyString(props.resource_uri) }],
  // Server-only: created by a consent registry while a tool call waits, never by `widget_show`, so a
  // model can neither create nor forge a consent card. Props are references only, no domain data.
  ['consent', { serverOnly: true, keys: ['kind', 'consent_id'], validate: (props) => CONSENT_WIDGET_KINDS.includes(props.kind) && isNonEmptyString(props.consent_id) && props.consent_id.length <= 128 }],
]);

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

export function listChatWidgetTypes() {
  return [...validators.keys()];
}

/**
 * Types only the server creates (`createdBy: 'server'`); `widget_show` refuses them.
 * @param {unknown} type
 */
export function isServerOnlyChatWidgetType(type) {
  return typeof type === 'string' && validators.get(type)?.serverOnly === true;
}

export function validateChatWidget(type, props) {
  if (typeof type !== 'string' || !validators.has(type)) {
    return { ok: false, code: 'unknown_widget_type' };
  }
  if (!isPlainObject(props)) return { ok: false, code: 'invalid_widget_props' };
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(props), 'utf8'); } catch { return { ok: false, code: 'invalid_widget_props' }; }
  if (bytes > MAX_WIDGET_PROPS_BYTES) return { ok: false, code: 'widget_props_too_large' };
  const schema = validators.get(type);
  if (Object.keys(props).some((key) => !schema.keys.includes(key)) || !schema.validate(props)) {
    return { ok: false, code: 'invalid_widget_props' };
  }
  return { ok: true, props: structuredClone(props) };
}
