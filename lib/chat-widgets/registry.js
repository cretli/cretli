/** Built-in chat widget type and props validation. */

import { validDesktopRegion } from './types/desktop.js';
import { isValidSettingsWidgetProps } from './types/settings.js';
import { ARCHIVE_WIDGET_REASON_MAX_LENGTH } from './types/archive.js';

import { HARNESS_UNLOCK_ID } from './types/harness-unlock.js';
import { validateExternalActionProps } from './types/external-action.js';

export const MAX_WIDGET_PROPS_BYTES = 4096;

/** Display modes of the todo widget (card, list, tree); an option, never a data snapshot. */
export const TODO_WIDGET_MODES = Object.freeze(['card', 'list', 'tree']);

/** One todo widget shows at most this many todos (list mode); a reference list, not a dump. */
export const MAX_TODO_WIDGET_IDS = 20;

/**
 * Kinds of the `consent` widget. Each one is a reference to a pending prompt of one server consent
 * registry (`widget_trust` arrives with its registry in a later stage).
 */
export const CONSENT_WIDGET_KINDS = Object.freeze(['port_expose', 'browser_nav', 'chrome_ext_domain', 'chrome_ext_policy', 'chrome_ext_upload', 'admin_run', 'terminal_run', 'device_run', 'android_test_run', 'android_device_access', 'android_device_remove', 'android_device_adopt', 'android_avd_assign', 'widget_trust', 'play_release', 'desktop_agent']);

/** `secret_request` names: a file name under data/secrets/, never a path. */
export const SECRET_WIDGET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** Value checks a `secret_request` may ask for; never a free regular expression. */
export const SECRET_WIDGET_VALIDATE_KINDS = Object.freeze(['single_line', 'any', 'url']);

/** @type {Map<string, { keys: string[], validate: (props: Record<string, any>) => boolean, serverOnly?: boolean }>} */
const validators = new Map(/** @type {Array<[string, { keys: string[], validate: (props: Record<string, any>) => boolean, serverOnly?: boolean }]>} */ ([
  ['todo', { keys: ['todo_ids', 'mode'], validate: (props) => Array.isArray(props.todo_ids) && props.todo_ids.length >= 1 && props.todo_ids.length <= MAX_TODO_WIDGET_IDS && props.todo_ids.every(isNonEmptyString) && (props.mode === undefined || TODO_WIDGET_MODES.includes(props.mode)) }],
  ['app', { keys: ['app_id', 'view'], validate: (props) => isNonEmptyString(props.app_id) && (props.view === undefined || ['status', 'embed'].includes(props.view)) }],
  ['decision', { keys: ['decision_id'], validate: (props) => isNonEmptyString(props.decision_id) }],
  ['browser_handoff', { keys: ['browserSessionId', 'browserTabId', 'tabId'], validate: p =>
    p.tabId !== undefined ? Number.isSafeInteger(p.tabId) && p.tabId > 0 && Object.keys(p).length === 1
      : [p.browserSessionId, p.browserTabId].every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)) }],
  ['desktop', { keys: ['title', 'region'], validate: (props) => isNonEmptyString(props.title) && props.title.length <= 200 && (props.region === undefined || validDesktopRegion(props.region)) }],
  ['android', { keys: ['serial'], validate: (props) => typeof props.serial === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(props.serial) }],
  ['usage', { keys: ['chat_id'], validate: (props) => props.chat_id === undefined || isNonEmptyString(props.chat_id) }],
  ['settings', { keys: ['section', 'tab', 'packageName', 'mode', 'buildFolder'], validate: (props) => isValidSettingsWidgetProps(props) }],
  ['chat', { keys: ['chat_id'], validate: (props) => typeof props.chat_id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(props.chat_id) }],
  ['archive', {
    keys: ['chat_id', 'reason', 'auto_archive'],
    validate: (props) => (props.chat_id === undefined || isNonEmptyString(props.chat_id))
      && (props.reason === undefined || (typeof props.reason === 'string' && props.reason.trim().length <= ARCHIVE_WIDGET_REASON_MAX_LENGTH))
      && (props.auto_archive === undefined || typeof props.auto_archive === 'boolean'),
  }],
  ['harness_unlock', { keys: ['harness'], validate: (props) => typeof props.harness === 'string' && HARNESS_UNLOCK_ID.test(props.harness) }],
  // Server-only: created when an MCP tool call yields a `ui://` View (lib/chat-widgets/types/mcp-app.js).
  // Props are references only; the HTML, tool input and result stay server-side.
  ['mcp-app', {
    serverOnly: true,
    keys: ['server_id', 'resource_uri', 'call_id'],
    validate: (props) => isNonEmptyString(props.server_id) && props.server_id.length <= 128
      && isNonEmptyString(props.resource_uri) && props.resource_uri.startsWith('ui://') && props.resource_uri.length <= 2048
      && isNonEmptyString(props.call_id) && props.call_id.length <= 256,
  }],
  // Server-only: created by a consent registry while a tool call waits, never by `widget_show`, so a
  // model can neither create nor forge a consent card. Props are references only, no domain data.
  ['consent', { serverOnly: true, keys: ['kind', 'consent_id'], validate: (props) => CONSENT_WIDGET_KINDS.includes(props.kind) && isNonEmptyString(props.consent_id) && props.consent_id.length <= 128 }],
  ['external_action', {
    serverOnly: true,
    keys: ['server_id', 'server_name', 'source_tool', 'action_id', 'title', 'summary', 'url', 'origin', 'cta_label', 'status_tool', 'status_args'],
    validate: validateExternalActionProps,
  }],
  // Server-only: created by the `secret_request` tool. Props name the target file and the prompt;
  // the secret value, its submit token and the target path are never props.
  ['secret_request', {
    serverOnly: true,
    keys: ['name', 'label', 'validate'],
    validate: (props) => typeof props.name === 'string' && SECRET_WIDGET_NAME.test(props.name)
      && isNonEmptyString(props.label) && props.label.length <= 200
      && (props.validate === undefined || SECRET_WIDGET_VALIDATE_KINDS.includes(props.validate)),
  }],
]));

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

/**
 * User widget package types (`custom:<id>`, lib/chat-widgets/custom/). Their props are free-form
 * data for the package (checked against its `propsSchema` by `widget_show`); here only shape and
 * size apply, like every other type.
 */
export const CUSTOM_CHAT_WIDGET_TYPE_RE = /^custom:[a-z0-9][a-z0-9-]{0,62}$/;

export function validateChatWidget(type, props) {
  const custom = typeof type === 'string' && CUSTOM_CHAT_WIDGET_TYPE_RE.test(type);
  if (typeof type !== 'string' || (!validators.has(type) && !custom)) {
    return { ok: false, code: 'unknown_widget_type' };
  }
  if (!isPlainObject(props)) return { ok: false, code: 'invalid_widget_props' };
  let bytes;
  try { bytes = Buffer.byteLength(JSON.stringify(props), 'utf8'); } catch { return { ok: false, code: 'invalid_widget_props' }; }
  if (bytes > MAX_WIDGET_PROPS_BYTES) return { ok: false, code: 'widget_props_too_large' };
  if (custom) return { ok: true, props: structuredClone(props) };
  const schema = validators.get(type);
  if (Object.keys(props).some((key) => !schema.keys.includes(key)) || !schema.validate(props)) {
    return { ok: false, code: 'invalid_widget_props' };
  }
  return { ok: true, props: structuredClone(props) };
}
