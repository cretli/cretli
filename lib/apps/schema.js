/**
 * Workspace application registry: `.cretli/apps.json` schema, loading and saving.
 *
 * Loading never throws. A missing file is an empty registry; a broken or invalid
 * file yields `{ ok: false, errors }` so the API can answer with a readable message
 * instead of crashing the server.
 */

import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { writeJsonAtomic } from '../persist/atomic-write.js';

export const APPS_FILE_SEGMENTS = Object.freeze(['.cretli', 'apps.json']);
export const APP_ROLES = Object.freeze(['http', 'api', 'db', 'other']);
export const APP_EXPOSURES = Object.freeze(['local', 'lan']);
export const APPS_SCHEMA_VERSION = 1;

/** Same rule as isSafeHealthPath in monitor.js; duplicated to keep the schema free of runtime deps. */
// eslint-disable-next-line no-control-regex
const HEALTH_PATH_RE = /^\/(?!\/)[^\s\\#\u0000-\u001f\u007f]*$/;

/** @param {unknown} v */
function isValidBind(v) {
  if (typeof v !== 'string') return false;
  const b = v.trim().replace(/^\[|\]$/g, '');
  return b === 'localhost' || b === '*' || isIP(b) !== 0;
}

const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const MAX_APPS = 200;
const MAX_PORTS = 50;

/** @param {unknown} v @returns {v is Record<string, any>} */
function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/** @param {unknown} v */
function nonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

/**
 * @param {unknown} raw
 * @param {string} where
 * @param {string[]} errors
 */
function validateStart(raw, where, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${where}.start must be an object with "taskLabel" or "command"`);
    return null;
  }
  const hasLabel = raw.taskLabel !== undefined;
  const hasCommand = raw.command !== undefined;
  // Something else runs this app (a system nginx, a VS Code task): Cretli only watches its ports.
  if (raw.external !== undefined) {
    if (raw.external !== true || hasLabel || hasCommand) {
      errors.push(`${where}.start.external must be true and cannot be combined with "taskLabel" or "command"`);
      return null;
    }
    return { external: true };
  }
  if (hasLabel === hasCommand) {
    errors.push(`${where}.start needs exactly one of "taskLabel" or "command"`);
    return null;
  }
  if (hasLabel) {
    if (!nonEmptyString(raw.taskLabel)) {
      errors.push(`${where}.start.taskLabel must be a non-empty string`);
      return null;
    }
    return { taskLabel: raw.taskLabel.trim() };
  }
  if (!nonEmptyString(raw.command)) {
    errors.push(`${where}.start.command must be a non-empty string`);
    return null;
  }
  const start = { command: raw.command.trim() };
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== 'string')) {
      errors.push(`${where}.start.args must be an array of strings`);
      return null;
    }
    start.args = [...raw.args];
  }
  if (raw.cwd !== undefined) {
    if (!nonEmptyString(raw.cwd)) {
      errors.push(`${where}.start.cwd must be a non-empty string`);
      return null;
    }
    const cwd = raw.cwd.trim();
    // Lexical check; the launch re-checks the real path so symlinks cannot escape either.
    const normalized = path.normalize(cwd);
    // An absolute path is allowed so an app can run from a sibling Git worktree;
    // the launch confines it to the workspace or a worktree of its repository.
    if (/^[A-Za-z]:/.test(cwd) || (!path.isAbsolute(cwd) && (normalized === '..' || normalized.startsWith(`..${path.sep}`)))) {
      errors.push(`${where}.start.cwd must stay inside the workspace folder or be an absolute path to one of its Git worktrees`);
      return null;
    }
    start.cwd = cwd;
  }
  if (raw.env !== undefined) {
    if (!isPlainObject(raw.env) || Object.values(raw.env).some((x) => typeof x !== 'string')) {
      errors.push(`${where}.start.env must be an object of string values`);
      return null;
    }
    start.env = { ...raw.env };
  }
  return start;
}

/**
 * @param {unknown} raw
 * @param {string} where
 * @param {string[]} errors
 */
function validatePorts(raw, where, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where}.ports must be an array`);
    return null;
  }
  if (raw.length > MAX_PORTS) {
    errors.push(`${where}.ports has more than ${MAX_PORTS} entries`);
    return null;
  }
  const out = [];
  const seen = new Set();
  let ok = true;
  raw.forEach((p, i) => {
    const w = `${where}.ports[${i}]`;
    if (!isPlainObject(p)) { errors.push(`${w} must be an object`); ok = false; return; }
    if (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535) {
      errors.push(`${w}.port must be an integer between 1 and 65535`); ok = false; return;
    }
    if (seen.has(p.port)) { errors.push(`${w}.port ${p.port} is listed twice`); ok = false; return; }
    seen.add(p.port);
    if (p.bind !== undefined && !isValidBind(p.bind)) {
      errors.push(`${w}.bind must be an IP address, "localhost" or "*"`); ok = false; return;
    }
    const role = p.role === undefined ? 'other' : p.role;
    if (!APP_ROLES.includes(role)) {
      errors.push(`${w}.role must be one of ${APP_ROLES.join(', ')}`); ok = false; return;
    }
    if (p.healthPath !== undefined && !HEALTH_PATH_RE.test(p.healthPath)) {
      errors.push(`${w}.healthPath must be a path starting with a single "/" and no whitespace, backslash or "#"`); ok = false; return;
    }
    if (p.expectCommand !== undefined && (!nonEmptyString(p.expectCommand) || p.expectCommand.trim().length > 64 || /[\s/\\]/.test(p.expectCommand.trim()))) {
      errors.push(`${w}.expectCommand must be a process name of at most 64 characters, without spaces or slashes`); ok = false; return;
    }
    const entry = { port: p.port, bind: p.bind ? p.bind.trim().replace(/^\[|\]$/g, '') : '127.0.0.1', role };
    if (p.healthPath !== undefined) entry.healthPath = p.healthPath;
    if (p.expectCommand !== undefined) entry.expectCommand = p.expectCommand.trim();
    out.push(entry);
  });
  return ok ? out : null;
}

/** Bounds of the optional `widget` declaration (chat embed through the Cretli app proxy). */
export const APP_WIDGET_HEIGHT_MIN = 80;
export const APP_WIDGET_HEIGHT_MAX = 2000;
export const APP_WIDGET_TITLE_MAX = 120;
const APP_WIDGET_KEYS = Object.freeze(['port', 'path', 'title', 'height', 'permissions']);
const MAX_WIDGET_TOOLS = 50;
const WIDGET_TOOL_RE = /^[A-Za-z0-9._:/-]{1,128}$/;

/**
 * Validates the optional `widget` field. Its port must be one of the app's own `http` ports;
 * `permissions` is only validated and kept (the bridge refuses every `tools/call` until the shared
 * tool gate enables it).
 *
 * @param {unknown} raw
 * @param {Record<string, any>[] | null} ports validated ports of the same app (null when invalid)
 * @param {string} where
 * @param {string[]} errors
 * @returns {Record<string, any> | null}
 */
function validateWidget(raw, ports, where, errors) {
  const w = `${where}.widget`;
  if (!isPlainObject(raw)) {
    errors.push(`${w} must be an object with a "port"`);
    return null;
  }
  const before = errors.length;
  const unknown = Object.keys(raw).filter((key) => !APP_WIDGET_KEYS.includes(key));
  if (unknown.length) errors.push(`${w} has unknown fields: ${unknown.join(', ')}`);
  if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
    errors.push(`${w}.port must be an integer between 1 and 65535`);
  } else if (ports) {
    const declared = ports.find((p) => p.port === raw.port);
    if (!declared) errors.push(`${w}.port ${raw.port} is not one of this app's ports`);
    else if (declared.role !== 'http') errors.push(`${w}.port ${raw.port} must have role "http" (it has "${declared.role}")`);
  }
  if (raw.path !== undefined && (typeof raw.path !== 'string' || raw.path.length > 512 || !HEALTH_PATH_RE.test(raw.path)
    || raw.path.split(/[/?]/).some((segment) => segment === '..' || segment === '.'))) {
    errors.push(`${w}.path must be a path starting with a single "/" and no whitespace, backslash, "#" or dot segments`);
  }
  if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.trim() === '' || raw.title.length > APP_WIDGET_TITLE_MAX)) {
    errors.push(`${w}.title must be a non-empty string of at most ${APP_WIDGET_TITLE_MAX} characters`);
  }
  if (raw.height !== undefined && (!Number.isInteger(raw.height) || raw.height < APP_WIDGET_HEIGHT_MIN || raw.height > APP_WIDGET_HEIGHT_MAX)) {
    errors.push(`${w}.height must be an integer between ${APP_WIDGET_HEIGHT_MIN} and ${APP_WIDGET_HEIGHT_MAX}`);
  }
  /** @type {{ tools: string[] } | undefined} */
  let permissions;
  if (raw.permissions !== undefined) {
    const perm = raw.permissions;
    const tools = isPlainObject(perm) ? (perm.tools === undefined ? [] : perm.tools) : null;
    if (!isPlainObject(perm) || Object.keys(perm).some((key) => key !== 'tools')
      || !Array.isArray(tools) || tools.length > MAX_WIDGET_TOOLS
      || tools.some((name) => typeof name !== 'string' || !WIDGET_TOOL_RE.test(name))) {
      errors.push(`${w}.permissions must be { "tools": [tool names] } with at most ${MAX_WIDGET_TOOLS} names`);
    } else {
      permissions = { tools: [...new Set(/** @type {string[]} */ (tools))] };
    }
  }
  if (errors.length > before) return null;
  const widget = { port: raw.port, path: raw.path === undefined ? '/' : raw.path };
  if (raw.title !== undefined) widget.title = raw.title.trim();
  if (raw.height !== undefined) widget.height = raw.height;
  if (permissions) widget.permissions = permissions;
  return widget;
}

/**
 * Validates one app definition.
 *
 * @param {unknown} raw
 * @param {string} where  error prefix, e.g. `apps[0]`
 * @param {string[]} errors  appended to
 * @returns {Record<string, any> | null}
 */
export function validateApp(raw, where, errors) {
  if (!isPlainObject(raw)) {
    errors.push(`${where} must be an object`);
    return null;
  }
  const before = errors.length;
  if (!nonEmptyString(raw.id) || !ID_RE.test(raw.id.trim())) {
    errors.push(`${where}.id must be 1-64 characters: letters, digits, ".", "_" or "-"`);
  }
  if (!nonEmptyString(raw.name)) errors.push(`${where}.name must be a non-empty string`);
  const start = validateStart(raw.start, where, errors);
  const ports = validatePorts(raw.ports, where, errors);
  if (start?.external && ports && !ports.length) {
    errors.push(`${where}.ports needs at least one port for an external app; its ports are all Cretli can observe`);
  }
  const exposure = raw.exposure === undefined ? 'local' : raw.exposure;
  if (!APP_EXPOSURES.includes(exposure)) {
    errors.push(`${where}.exposure must be one of ${APP_EXPOSURES.join(', ')}`);
  }
  if (raw.autoStart !== undefined && typeof raw.autoStart !== 'boolean') {
    errors.push(`${where}.autoStart must be a boolean`);
  }
  if (raw.notes !== undefined && typeof raw.notes !== 'string') {
    errors.push(`${where}.notes must be a string`);
  }
  const widget = raw.widget === undefined ? undefined : validateWidget(raw.widget, ports, where, errors);
  if (errors.length > before) return null;
  const app = { id: raw.id.trim(), name: raw.name.trim(), start, ports, exposure };
  if (raw.autoStart !== undefined) app.autoStart = raw.autoStart;
  if (raw.notes !== undefined) app.notes = raw.notes;
  if (widget) app.widget = widget;
  return app;
}

/**
 * Validates the whole document (`{ version?, apps: [...] }`).
 *
 * @param {unknown} doc
 * @returns {{ ok: boolean, apps?: Record<string, any>[], errors?: string[] }}
 */
export function validateAppsDocument(doc) {
  if (!isPlainObject(doc)) return { ok: false, errors: ['apps.json must be a JSON object with an "apps" array'] };
  if (!Array.isArray(doc.apps)) return { ok: false, errors: ['"apps" must be an array'] };
  if (doc.apps.length > MAX_APPS) return { ok: false, errors: [`"apps" has more than ${MAX_APPS} entries`] };
  const errors = [];
  const apps = [];
  const ids = new Set();
  const ports = new Map();
  doc.apps.forEach((raw, i) => {
    const app = validateApp(raw, `apps[${i}]`, errors);
    if (!app) return;
    if (ids.has(app.id)) { errors.push(`apps[${i}].id "${app.id}" is used twice`); return; }
    ids.add(app.id);
    for (const p of app.ports) {
      const other = ports.get(p.port);
      if (other) errors.push(`apps[${i}] port ${p.port} is already declared by app "${other}"`);
      else ports.set(p.port, app.id);
    }
    apps.push(app);
  });
  return errors.length ? { ok: false, errors } : { ok: true, apps };
}

/** @param {string} workspaceDir */
export function appsFilePath(workspaceDir) {
  return path.join(path.resolve(workspaceDir), ...APPS_FILE_SEGMENTS);
}

/**
 * Reads and validates `.cretli/apps.json`. Never throws.
 *
 * @param {string} workspaceDir
 * @returns {{ ok: boolean, exists: boolean, apps?: Record<string, any>[], errors?: string[] }}
 */
export function loadAppsFile(workspaceDir) {
  const file = appsFilePath(workspaceDir);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, exists: false, apps: [] };
    return { ok: false, exists: true, errors: [`apps.json could not be read: ${err?.code || 'read error'}`] };
  }
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { ok: false, exists: true, errors: [`apps.json is not valid JSON: ${err.message}`] };
  }
  const result = /** @type {any} */ (validateAppsDocument(doc));
  return result.ok ? { ok: true, exists: true, apps: result.apps } : { ok: false, exists: true, errors: result.errors };
}

/**
 * Validates and writes the registry. A definition-only write: nothing is started.
 *
 * @param {string} workspaceDir
 * @param {unknown} apps
 * @returns {{ ok: boolean, apps?: Record<string, any>[], errors?: string[] }}
 */
export function saveAppsFile(workspaceDir, apps) {
  const result = /** @type {any} */ (validateAppsDocument({ apps }));
  if (!result.ok) return result;
  try {
    writeJsonAtomic(appsFilePath(workspaceDir), { version: APPS_SCHEMA_VERSION, apps: result.apps });
  } catch (err) {
    return { ok: false, errors: [`apps.json could not be written: ${err?.code || err?.message || 'write error'}`] };
  }
  return { ok: true, apps: result.apps };
}
