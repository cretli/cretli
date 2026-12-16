/**
 * Workspace scope policy of builtin tools reachable from widgets (custom packages and app embeds).
 *
 * A widget runs inside ONE chat of ONE workspace; every tool call is pinned to it by the server:
 * the workspace comes from the chat record (tool-runner.js), never from the arguments.
 *
 * Deny by default: only tools listed in `WIDGET_TOOL_POLICY` can be named in a manifest or called.
 * Each entry says how its scope-widening parameters are handled:
 * - `pin`: the parameter is overwritten with the chat's value when absent and the call is REFUSED
 *   (`tool_scope_violation`) when it is present and differs;
 * - `forbid`: the parameter must not be sent at all;
 * - `forbidDeep`: the key must not appear anywhere in the arguments (nested patches included);
 * - `reviewed`: a parameter that names something but is resolved INSIDE the chat's workspace by
 *   the handler (the reason is recorded); it is not widened by the widget.
 * `findScopeParameters` scans a tool schema for such names, and tests/chat-widget-custom-scope.test.js
 * asserts that every one of them, for every allowed tool, is covered by an entry here, so a new
 * parameter added to an allowed tool's schema fails the build until it is classified.
 *
 * Results are part of the scope too: every allowed read tool was checked for host-wide or
 * cross-workspace data in what it RETURNS (tests/chat-widget-custom-scope.test.js, result-side test).
 * Removed for that reason although their input is scoped: `app_status` (its result carries the
 * host's orphan scan: every listening port with pid, command and kill hint, and `refresh` rescans)
 * and `watcher_status` (the view carries server-wide start-gate and agent state, not only this
 * workspace's rows). `model_list` / `harness_list` return the user's global catalogs and settings
 * favourites, not workspace data, and stay. Accepted as-is: a widget may read the absolute path of
 * its OWN workspace (also in `chat_list`) and `reviewed` parameters rely on the handler's own
 * workspace containment.
 *
 * Tools of the catalog that are not listed cannot be scoped safely (they take host ids, ports,
 * devices, global ids of other workspaces, arbitrary paths or run processes) and are not available
 * to widgets: see docs/chat-widgets.md, "Tools from widgets".
 */

import path from 'node:path';
import { samePath } from '../../same-path.js';

/**
 * @typedef {{ from: 'workspaceFolder' } | { value: string }} PinSource
 * @typedef {{
 *   pin?: Record<string, PinSource>,
 *   forbid?: string[],
 *   forbidDeep?: string[],
 *   reviewed?: Record<string, string>,
 * }} WidgetToolScopePolicy
 */

/** @type {Readonly<Record<string, WidgetToolScopePolicy>>} */
export const WIDGET_TOOL_POLICY = Object.freeze({
  todo_list: {},
  todo_show: {},
  todo_next_ready: {},
  todo_create: {
    forbidDeep: ['attachments_add', 'orchestrator_chat_id'],
    reviewed: {
      parent_id: 'todo ids are resolved inside the chat workspace store',
      source_todo_id: 'todo ids are resolved inside the chat workspace store',
    },
  },
  todo_update: {
    forbidDeep: ['attachments_add', 'attachments_remove', 'orchestrator_chat_id'],
    reviewed: {
      parent_id: 'todo ids are resolved inside the chat workspace store',
      source_todo_id: 'todo ids are resolved inside the chat workspace store',
    },
  },
  doc_list: {},
  doc_search: {},
  doc_read: { reviewed: { path: 'a note path resolved inside the chat workspace notes root (docs-files.js inside())' } },
  doc_backlinks: { reviewed: { path: 'note path inside the workspace notes root', target: 'note target inside the workspace notes root' } },
  app_list: {},
  model_list: {},
  harness_list: {},
  wmem_list: { pin: { workspace_folder: { from: 'workspaceFolder' } } },
  wmem_add: { pin: { workspace_folder: { from: 'workspaceFolder' } } },
  wmem_delete: { pin: { workspace_folder: { from: 'workspaceFolder' } } },
  chat_list: { pin: { scope: { value: 'workspace' } }, forbid: ['workspace'] },
});

/** Parameter names (any depth) that can select a workspace, folder, chat, path or host. */
export const SCOPE_PARAM_RE = /workspace|folder|cwd|repo|scope|chat|path|dir|file|parent|orchestrator|attachment|host|serial|source|target/i;

/** Deepest nesting `forbidDeep` scans; anything deeper is refused. */
export const MAX_SCAN_DEPTH = 12;

/** @param {string} name */
export const isWidgetToolAllowed = (name) => Object.hasOwn(WIDGET_TOOL_POLICY, name);

/**
 * Names in a JSON schema that match `SCOPE_PARAM_RE` (dotted path for nested ones, `[]` for items).
 * @param {any} schema
 * @param {string} [at]
 * @returns {string[]}
 */
export function findScopeParameters(schema, at = '') {
  /** @type {string[]} */
  const found = [];
  if (!schema || typeof schema !== 'object') return found;
  for (const [key, value] of Object.entries(schema.properties || {})) {
    if (SCOPE_PARAM_RE.test(key)) found.push(`${at}${key}`);
    found.push(...findScopeParameters(value, `${at}${key}.`));
  }
  if (schema.items) found.push(...findScopeParameters(schema.items, `${at}[].`));
  for (const keyword of ['anyOf', 'oneOf', 'allOf']) {
    for (const part of Array.isArray(schema[keyword]) ? schema[keyword] : []) found.push(...findScopeParameters(part, at));
  }
  return found;
}

/**
 * @param {unknown} value
 * @param {Set<string>} keys
 * @param {number} depth
 * @returns {string}
 */
function findDeepKey(value, keys, depth = 0) {
  if (!value || typeof value !== 'object') return '';
  // Fail closed: arguments nested deeper than the scan depth are refused, never waved through.
  if (depth > MAX_SCAN_DEPTH) return '(nesting too deep)';
  if (Array.isArray(value)) {
    for (const entry of value) {
      const hit = findDeepKey(entry, keys, depth + 1);
      if (hit) return hit;
    }
    return '';
  }
  for (const [key, entry] of Object.entries(value)) {
    if (keys.has(key)) return key;
    const hit = findDeepKey(entry, keys, depth + 1);
    if (hit) return hit;
  }
  return '';
}

/**
 * Applies the scope policy of `name` to the widget's arguments.
 * @param {{ name: string, args: Record<string, unknown>, context: { workspaceFolder: string } }} input
 * @returns {{ ok: true, args: Record<string, unknown> } | { ok: false, code: 'tool_scope_violation' | 'tool_not_found', param?: string }}
 */
export function scopeWidgetToolArguments({ name, args, context }) {
  if (!isWidgetToolAllowed(name)) return { ok: false, code: 'tool_not_found' };
  const policy = WIDGET_TOOL_POLICY[name];
  const next = { ...args };
  for (const param of policy.forbid || []) {
    if (Object.hasOwn(next, param) && next[param] !== undefined) return { ok: false, code: 'tool_scope_violation', param };
  }
  const deep = findDeepKey(args, new Set(policy.forbidDeep || []));
  if (deep) return { ok: false, code: 'tool_scope_violation', param: deep };
  for (const [param, source] of Object.entries(policy.pin || {})) {
    const pinned = 'from' in source ? context.workspaceFolder : source.value;
    const given = next[param];
    if (given !== undefined && given !== null && given !== '') {
      const same = 'from' in source
        ? typeof given === 'string' && samePath(path.resolve(given), pinned)
        : given === pinned;
      if (!same) return { ok: false, code: 'tool_scope_violation', param };
    }
    next[param] = pinned;
  }
  return { ok: true, args: next };
}
