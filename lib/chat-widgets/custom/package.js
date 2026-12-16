/**
 * Custom chat widget packages (docs/chat-widgets.md, "Custom widgets").
 *
 * A package is a directory `.cretli/widgets/<id>/` of a workspace or `<dataDir>/widgets/<id>/`
 * (global, per user) with a `widget.json` manifest and its files. The directory is untrusted
 * content (a repository can ship it), so reading it is strict:
 * - every entry is checked with `lstat`: a symlink anywhere, a special file, a hidden name or a
 *   name outside the safe charset fails validation (nothing is followed or skipped silently);
 * - the package root and the `.cretli/widgets` directories must resolve to themselves (no symlink
 *   that moves the package outside its workspace);
 * - file count, per-file size, total size and depth are capped;
 * - the package hash is SHA-256 over ALL files: sorted relative path + length + content, so any
 *   change of any file (also one only referenced by `index.html`) is a new hash.
 *
 * The manifest is validated without touching anything else: id charset, entry inside the package,
 * `permissions.tools` only names of the builtin Cretli catalog that widgets may use, CSP domains
 * through the leaf-7 normalizer (anything it would drop is an error), default no network.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeDeclaredCsp } from '../sandbox-proxy.js';

export const CUSTOM_WIDGET_TYPE_PREFIX = 'custom:';
export const CUSTOM_WIDGET_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const CUSTOM_WIDGET_TYPE_RE = /^custom:[a-z0-9][a-z0-9-]{0,62}$/;
export const WIDGET_MANIFEST_FILE = 'widget.json';
export const WORKSPACE_WIDGETS_DIR = path.join('.cretli', 'widgets');
export const GLOBAL_WIDGETS_DIR = 'widgets';

/** Package limits (also documented in docs/chat-widgets.md). */
export const CUSTOM_WIDGET_LIMITS = Object.freeze({
  maxFiles: 64,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 2 * 1024 * 1024,
  maxDepth: 6,
  maxPathChars: 256,
  maxManifestBytes: 64 * 1024,
  maxTools: 32,
  maxPackagesPerScope: 100,
});

const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const ENTRY_EXT_RE = /\.html?$/i;
const MANIFEST_KEYS = Object.freeze(['id', 'title', 'description', 'version', 'entry', 'propsSchema', 'permissions', 'height']);
const PERMISSION_KEYS = Object.freeze(['tools', 'csp']);
const CSP_KEYS = Object.freeze(['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains']);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;
const PROPS_SCHEMA_TYPES = Object.freeze(['string', 'number', 'integer', 'boolean', 'array', 'object']);
const HASH_PREFIX = 'cretli-widget-package-v1\n';

/**
 * Builtin tools a widget may never name, even with consent: they ask the human for secrets, act on
 * the server process or delete chats. Operator-only tools are refused by the catalog check.
 */
export const WIDGET_FORBIDDEN_TOOLS = Object.freeze(['secret_request', 'server_restart', 'chat_delete', 'widget_show']);

/**
 * @typedef {{ code: string, message: string, path?: string }} PackageIssue
 * @typedef {{ path: string, bytes: Buffer }} PackageFile
 * @typedef {{
 *   id: string, title: string, description: string, version: string, entry: string,
 *   propsSchema: Record<string, any> | null, tools: string[], csp: ReturnType<typeof normalizeDeclaredCsp>,
 *   height: number | null,
 * }} WidgetManifest
 * @typedef {{
 *   ok: boolean, id: string, scope: 'workspace' | 'global', dir: string, subject: string,
 *   errors: PackageIssue[], manifest: WidgetManifest | null, files: PackageFile[], hash: string,
 *   totalBytes: number, entryBytes: number,
 * }} WidgetPackage
 * @typedef {{ name: string, readOnly: boolean } | null} ToolInfo
 * @typedef {(name: string) => ToolInfo} ToolLookup
 */

/** @param {string} code @param {string} message @param {string} [where] @returns {PackageIssue} */
const issue = (code, message, where) => ({ code, message, ...(where ? { path: where } : {}) });

/** @param {unknown} value */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

/**
 * Package id of a `custom:<id>` widget type, or ''.
 * @param {unknown} type
 */
export function customWidgetIdOf(type) {
  return typeof type === 'string' && CUSTOM_WIDGET_TYPE_RE.test(type) ? type.slice(CUSTOM_WIDGET_TYPE_PREFIX.length) : '';
}

/**
 * Hash of a file list: SHA-256 over a version prefix and, per file in path order, the relative
 * path, its byte length and the content (length-framed, so no two lists hash alike).
 * @param {PackageFile[]} files
 */
export function hashPackageFiles(files) {
  const hash = createHash('sha256');
  hash.update(HASH_PREFIX);
  for (const file of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${file.path}\0${file.bytes.length}\0`);
    hash.update(file.bytes);
  }
  return hash.digest('hex');
}

/**
 * Whether a relative package path is acceptable: `/`-separated safe segments, no dot segment.
 * @param {unknown} rel
 */
export function isSafePackagePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > CUSTOM_WIDGET_LIMITS.maxPathChars) return false;
  const segments = rel.split('/');
  if (segments.length > CUSTOM_WIDGET_LIMITS.maxDepth) return false;
  return segments.every((segment) => SEGMENT_RE.test(segment) && segment !== '.' && segment !== '..');
}

/**
 * Reads one regular file without ever blocking or exceeding `limit` bytes (plus one probe byte).
 * The path is untrusted (a repository can ship it) and may be swapped between the caller's
 * `lstat` and this open, so:
 * - it is opened `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` (a FIFO or device cannot hang the open or
 *   the read, a symlink is not followed; constants missing on a platform are skipped);
 * - the OPEN descriptor is `fstat`ed and must be a regular file (and the expected inode when given);
 * - reading is a bounded loop of at most `limit + 1` bytes, so a file that grows after the
 *   `fstat` never allocates beyond the cap;
 * - the descriptor is `fstat`ed again after reading and the size must still equal what was read.
 *
 * @param {string} full absolute path
 * @param {number} limit maximum accepted size in bytes
 * @param {{ expectIno?: number, afterFstat?: () => void }} [options] `afterFstat` is a test hook
 * @returns {Buffer}
 */
export function readRegularFileBounded(full, limit, options = {}) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(full, flags);
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) throw new Error('not_regular_file');
    if (opened.size > limit) throw new Error('file_too_large');
    if (options.expectIno !== undefined && opened.ino !== options.expectIno) throw new Error('changed');
    if (typeof options.afterFstat === 'function') options.afterFstat();
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const cap = limit + 1;
    while (total < cap) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, cap - total));
      const n = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
      total += n;
    }
    if (total > limit) throw new Error('file_too_large');
    const after = fs.fstatSync(fd);
    if (!after.isFile() || after.size !== total || opened.size !== total) throw new Error('changed');
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Reads every file of a package directory with `lstat` checks and limits.
 * @param {string} root absolute package directory (already checked not to be a symlink)
 * @returns {{ files: PackageFile[], errors: PackageIssue[], totalBytes: number }}
 */
export function readPackageFiles(root) {
  /** @type {PackageFile[]} */
  const files = [];
  /** @type {PackageIssue[]} */
  const errors = [];
  let totalBytes = 0;
  /** @param {string} dir @param {string} prefix @param {number} depth */
  const walk = (dir, prefix, depth) => {
    if (errors.length) return;
    let names;
    try { names = fs.readdirSync(dir); } catch { errors.push(issue('package_unreadable', 'A package directory cannot be read', prefix || '.')); return; }
    // A directory swapped for a symlink after its lstat would resolve elsewhere: refuse it.
    let real = '';
    try { real = fs.realpathSync(dir); } catch { real = ''; }
    if (real !== dir) { errors.push(issue('symlink_not_allowed', 'A package directory resolves outside the package', prefix || '.')); return; }
    names.sort();
    for (const name of names) {
      if (errors.length) return;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (!SEGMENT_RE.test(name)) { errors.push(issue('invalid_file_name', 'File names may only use letters, digits, ".", "_" and "-" and must not start with "." or "-"', rel)); return; }
      if (rel.length > CUSTOM_WIDGET_LIMITS.maxPathChars) { errors.push(issue('path_too_long', `Paths are limited to ${CUSTOM_WIDGET_LIMITS.maxPathChars} characters`, rel)); return; }
      const full = path.join(dir, name);
      let stat;
      try { stat = fs.lstatSync(full); } catch { errors.push(issue('package_unreadable', 'A package file cannot be read', rel)); return; }
      if (stat.isSymbolicLink()) { errors.push(issue('symlink_not_allowed', 'Symlinks are not allowed in a widget package', rel)); return; }
      if (stat.isDirectory()) {
        if (depth + 1 >= CUSTOM_WIDGET_LIMITS.maxDepth) { errors.push(issue('package_too_deep', `Directories may nest at most ${CUSTOM_WIDGET_LIMITS.maxDepth - 1} levels`, rel)); return; }
        walk(full, rel, depth + 1);
        continue;
      }
      if (!stat.isFile()) { errors.push(issue('special_file_not_allowed', 'Only regular files are allowed in a widget package', rel)); return; }
      if (stat.nlink > 1) { errors.push(issue('hardlink_not_allowed', 'Hard-linked files are not allowed in a widget package', rel)); return; }
      if (files.length + 1 > CUSTOM_WIDGET_LIMITS.maxFiles) { errors.push(issue('too_many_files', `A widget package holds at most ${CUSTOM_WIDGET_LIMITS.maxFiles} files`, rel)); return; }
      if (stat.size > CUSTOM_WIDGET_LIMITS.maxFileBytes) { errors.push(issue('file_too_large', `Files are limited to ${CUSTOM_WIDGET_LIMITS.maxFileBytes} bytes`, rel)); return; }
      if (totalBytes + stat.size > CUSTOM_WIDGET_LIMITS.maxTotalBytes) { errors.push(issue('package_too_large', `A widget package is limited to ${CUSTOM_WIDGET_LIMITS.maxTotalBytes} bytes`, rel)); return; }
      let bytes;
      try {
        bytes = readRegularFileBounded(full, CUSTOM_WIDGET_LIMITS.maxFileBytes, { expectIno: stat.ino });
      } catch {
        errors.push(issue('package_unreadable', 'A package file cannot be read', rel));
        return;
      }
      if (bytes.length > CUSTOM_WIDGET_LIMITS.maxFileBytes || totalBytes + bytes.length > CUSTOM_WIDGET_LIMITS.maxTotalBytes) {
        errors.push(issue('package_too_large', `A widget package is limited to ${CUSTOM_WIDGET_LIMITS.maxTotalBytes} bytes`, rel));
        return;
      }
      totalBytes += bytes.length;
      files.push({ path: rel, bytes });
    }
  };
  walk(root, '', 0);
  return { files: errors.length ? [] : files, errors, totalBytes };
}

/**
 * Validates a small JSON-Schema subset used for widget props (`propsSchema`).
 * @param {unknown} schema
 * @returns {string} '' when valid, else an error message
 */
export function validatePropsSchemaShape(schema) {
  if (!isPlainObject(schema)) return 'propsSchema must be an object';
  const record = /** @type {Record<string, any>} */ (schema);
  if (record.type !== undefined && record.type !== 'object') return 'propsSchema.type must be "object"';
  if (record.properties !== undefined) {
    if (!isPlainObject(record.properties)) return 'propsSchema.properties must be an object';
    for (const [key, value] of Object.entries(record.properties)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key)) return `propsSchema property name "${key.slice(0, 64)}" is not allowed`;
      if (!isPlainObject(value)) return `propsSchema.properties.${key} must be an object`;
      if (value.type !== undefined && !PROPS_SCHEMA_TYPES.includes(value.type)) return `propsSchema.properties.${key}.type must be one of ${PROPS_SCHEMA_TYPES.join(', ')}`;
      if (value.enum !== undefined && (!Array.isArray(value.enum) || value.enum.length > 64)) return `propsSchema.properties.${key}.enum must be a list`;
      if (value.maxLength !== undefined && !(Number.isInteger(value.maxLength) && value.maxLength >= 0)) return `propsSchema.properties.${key}.maxLength must be a non-negative integer`;
    }
  }
  if (record.required !== undefined && (!Array.isArray(record.required) || record.required.some((name) => typeof name !== 'string'))) return 'propsSchema.required must be a list of names';
  if (record.additionalProperties !== undefined && typeof record.additionalProperties !== 'boolean') return 'propsSchema.additionalProperties must be a boolean';
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(schema), 'utf8'); } catch { return 'propsSchema must be JSON'; }
  if (bytes > 8192) return 'propsSchema is limited to 8192 bytes';
  return '';
}

/**
 * Checks widget props against a manifest's `propsSchema` subset.
 * @param {Record<string, any> | null} schema
 * @param {unknown} props
 * @returns {string} '' when valid, else an error message
 */
export function checkPropsAgainstSchema(schema, props) {
  if (!isPlainObject(props)) return 'props must be an object';
  if (!schema) return '';
  const record = /** @type {Record<string, any>} */ (props);
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  for (const name of Array.isArray(schema.required) ? schema.required : []) {
    if (!Object.hasOwn(record, name)) return `props.${name} is required`;
  }
  for (const [key, value] of Object.entries(record)) {
    const rule = properties[key];
    if (!rule) {
      if (schema.additionalProperties === false) return `props.${key} is not declared in propsSchema`;
      continue;
    }
    const type = rule.type;
    const actual = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
    if (type === 'integer' ? !Number.isInteger(value) : type && type !== actual) return `props.${key} must be ${type}`;
    if (Array.isArray(rule.enum) && !rule.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) return `props.${key} is not one of the allowed values`;
    if (typeof value === 'string' && Number.isInteger(rule.maxLength) && value.length > rule.maxLength) return `props.${key} is too long`;
  }
  return '';
}

/**
 * Parses and validates `widget.json` against the package's file list.
 * @param {Buffer | undefined} raw
 * @param {{ id: string, files: PackageFile[], lookupTool: ToolLookup }} input
 * @returns {{ manifest: WidgetManifest | null, errors: PackageIssue[] }}
 */
export function validateManifest(raw, { id, files, lookupTool }) {
  /** @type {PackageIssue[]} */
  const errors = [];
  if (!raw) return { manifest: null, errors: [issue('manifest_missing', `${WIDGET_MANIFEST_FILE} is missing`, WIDGET_MANIFEST_FILE)] };
  if (raw.length > CUSTOM_WIDGET_LIMITS.maxManifestBytes) return { manifest: null, errors: [issue('manifest_too_large', `${WIDGET_MANIFEST_FILE} is limited to ${CUSTOM_WIDGET_LIMITS.maxManifestBytes} bytes`, WIDGET_MANIFEST_FILE)] };
  let parsed;
  try { parsed = JSON.parse(raw.toString('utf8')); } catch { return { manifest: null, errors: [issue('manifest_invalid_json', `${WIDGET_MANIFEST_FILE} is not valid JSON`, WIDGET_MANIFEST_FILE)] }; }
  if (!isPlainObject(parsed)) return { manifest: null, errors: [issue('manifest_not_object', `${WIDGET_MANIFEST_FILE} must be a JSON object`, WIDGET_MANIFEST_FILE)] };
  const record = /** @type {Record<string, any>} */ (parsed);
  const unknown = Object.keys(record).filter((key) => !MANIFEST_KEYS.includes(key));
  if (unknown.length) errors.push(issue('manifest_unknown_field', `Unknown fields: ${unknown.slice(0, 8).join(', ')}`));
  if (record.id !== id) errors.push(issue('manifest_id_mismatch', `"id" must equal the directory name "${id}"`));
  const title = typeof record.title === 'string' ? record.title.trim() : '';
  if (!title || title.length > 80) errors.push(issue('manifest_title_invalid', '"title" must be a string of 1-80 characters'));
  const description = record.description === undefined ? '' : typeof record.description === 'string' ? record.description.trim() : null;
  if (description === null || description.length > 500) errors.push(issue('manifest_description_invalid', '"description" must be a string of at most 500 characters'));
  const version = record.version === undefined ? '' : typeof record.version === 'string' && record.version.length <= 32 ? record.version : null;
  if (version === null) errors.push(issue('manifest_version_invalid', '"version" must be a string of at most 32 characters'));
  const entry = record.entry === undefined ? 'index.html' : record.entry;
  if (typeof entry !== 'string' || !isSafePackagePath(entry) || !ENTRY_EXT_RE.test(entry)) {
    errors.push(issue('manifest_entry_invalid', '"entry" must be a relative .html path inside the package'));
  } else if (!files.some((file) => file.path === entry)) {
    errors.push(issue('entry_missing', `The entry file "${entry}" does not exist in the package`, entry));
  }
  /** @type {Record<string, any> | null} */
  let propsSchema = null;
  if (record.propsSchema !== undefined) {
    const problem = validatePropsSchemaShape(record.propsSchema);
    if (problem) errors.push(issue('manifest_props_schema_invalid', problem));
    else propsSchema = record.propsSchema;
  }
  let height = null;
  if (record.height !== undefined) {
    if (!Number.isInteger(record.height) || record.height < 48 || record.height > 2400) errors.push(issue('manifest_height_invalid', '"height" must be an integer between 48 and 2400'));
    else height = record.height;
  }
  /** @type {string[]} */
  const tools = [];
  let csp = normalizeDeclaredCsp(null);
  if (record.permissions !== undefined) {
    const permissions = record.permissions;
    if (!isPlainObject(permissions)) {
      errors.push(issue('manifest_permissions_invalid', '"permissions" must be an object'));
    } else {
      const extra = Object.keys(permissions).filter((key) => !PERMISSION_KEYS.includes(key));
      if (extra.length) errors.push(issue('manifest_permissions_invalid', `Unknown permission fields: ${extra.slice(0, 8).join(', ')}`));
      if (permissions.tools !== undefined) {
        if (!Array.isArray(permissions.tools) || permissions.tools.length > CUSTOM_WIDGET_LIMITS.maxTools) {
          errors.push(issue('manifest_tools_invalid', `"permissions.tools" must be a list of at most ${CUSTOM_WIDGET_LIMITS.maxTools} tool names`));
        } else {
          for (const name of permissions.tools) {
            const label = typeof name === 'string' ? name.slice(0, 64) : String(typeof name);
            if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) { errors.push(issue('tool_name_invalid', `Invalid tool name "${label}"`)); continue; }
            if (WIDGET_FORBIDDEN_TOOLS.includes(name)) { errors.push(issue('tool_forbidden', `The tool "${name}" is never available to widgets`)); continue; }
            if (!lookupTool(name)) { errors.push(issue('tool_not_in_catalog', `The tool "${name}" is not a builtin Cretli tool that widgets may use (see "Tools from widgets" in docs/chat-widgets.md)`)); continue; }
            if (!tools.includes(name)) tools.push(name);
          }
        }
      }
      if (permissions.csp !== undefined) {
        if (!isPlainObject(permissions.csp)) {
          errors.push(issue('manifest_csp_invalid', '"permissions.csp" must be an object'));
        } else {
          const cspExtra = Object.keys(permissions.csp).filter((key) => !CSP_KEYS.includes(key));
          if (cspExtra.length) errors.push(issue('manifest_csp_invalid', `Unknown CSP fields: ${cspExtra.slice(0, 8).join(', ')}`));
          const normalized = normalizeDeclaredCsp(permissions.csp);
          for (const key of CSP_KEYS) {
            const list = permissions.csp[key];
            if (list === undefined) continue;
            if (!Array.isArray(list)) { errors.push(issue('manifest_csp_invalid', `"permissions.csp.${key}" must be a list`)); continue; }
            const kept = /** @type {Record<string, string[]>} */ (/** @type {unknown} */ (normalized))[key];
            for (const value of list) {
              const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
              if (!text || !kept.includes(text)) errors.push(issue('csp_domain_invalid', `CSP source "${String(value).slice(0, 120)}" is not allowed (plain https/wss origins only, never Cretli, localhost or private addresses)`));
            }
          }
          csp = normalized;
        }
      }
    }
  }
  if (errors.length) return { manifest: null, errors };
  return {
    manifest: { id, title, description: /** @type {string} */ (description), version: /** @type {string} */ (version), entry: /** @type {string} */ (entry), propsSchema, tools, csp, height },
    errors,
  };
}

/**
 * The directory of a package when it resolves to itself: the root and each directory between the
 * base and the package are real directories, not symlinks, and realpath does not leave the base.
 * @param {string} base absolute base (a workspace folder or the data dir)
 * @param {string[]} segments relative segments from base to the package directory
 * @returns {{ ok: true, dir: string } | { ok: false, error: PackageIssue }}
 */
export function resolvePackageDir(base, segments) {
  let realBase;
  try { realBase = fs.realpathSync(base); } catch { return { ok: false, error: issue('package_not_found', 'The widget package does not exist') }; }
  let current = realBase;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try { stat = fs.lstatSync(current); } catch { return { ok: false, error: issue('package_not_found', 'The widget package does not exist') }; }
    if (stat.isSymbolicLink()) return { ok: false, error: issue('symlink_not_allowed', 'The widget directory must not be a symlink') };
    if (!stat.isDirectory()) return { ok: false, error: issue('package_not_found', 'The widget package does not exist') };
  }
  let real;
  try { real = fs.realpathSync(current); } catch { return { ok: false, error: issue('package_not_found', 'The widget package does not exist') }; }
  if (real !== current) return { ok: false, error: issue('package_outside_scope', 'The widget package resolves outside its directory') };
  return { ok: true, dir: current };
}

/**
 * Consent subject of a package: its scope and id, plus the workspace for workspace packages.
 * @param {'workspace' | 'global'} scope
 * @param {string} id
 * @param {string} [workspaceDir] real workspace directory
 */
export function packageSubject(scope, id, workspaceDir = '') {
  return scope === 'global' ? `global ${id}` : `workspace ${workspaceDir} ${id}`;
}

/**
 * Consent subject of a package shown in a workspace. A global package reads and changes the data
 * of the workspace it is shown in, so its consent is bound to that workspace too (a grant in
 * workspace A never applies in workspace B). The enable toggle keeps the plain `packageSubject`.
 * @param {{ scope: 'workspace' | 'global', subject: string }} pkg
 * @param {string} workspaceDir real directory of the workspace the widget is shown in
 */
export function packageConsentSubject(pkg, workspaceDir) {
  return pkg.scope === 'global' ? `${pkg.subject} workspace ${workspaceDir}` : pkg.subject;
}

/**
 * Loads and validates one package.
 * @param {{ scope: 'workspace' | 'global', base: string, id: string, lookupTool: ToolLookup }} input
 *   `base`: the workspace folder (scope workspace) or the data dir (scope global)
 * @returns {WidgetPackage}
 */
export function loadWidgetPackage({ scope, base, id, lookupTool }) {
  /** @type {WidgetPackage} */
  const result = { ok: false, id, scope, dir: '', subject: '', errors: [], manifest: null, files: [], hash: '', totalBytes: 0, entryBytes: 0 };
  if (!CUSTOM_WIDGET_ID_RE.test(String(id || ''))) {
    result.errors.push(issue('invalid_widget_id', 'Widget ids use lowercase letters, digits and "-" (1-63 characters)'));
    return result;
  }
  const segments = scope === 'global' ? [GLOBAL_WIDGETS_DIR, id] : ['.cretli', 'widgets', id];
  const resolved = resolvePackageDir(base, segments);
  if (resolved.ok === false) {
    result.errors.push(resolved.error);
    return result;
  }
  result.dir = resolved.dir;
  let realBase = '';
  try { realBase = fs.realpathSync(base); } catch { realBase = path.resolve(base); }
  result.subject = packageSubject(scope, id, realBase);
  const read = readPackageFiles(resolved.dir);
  if (read.errors.length) {
    result.errors.push(...read.errors);
    return result;
  }
  result.files = read.files;
  result.totalBytes = read.totalBytes;
  result.hash = hashPackageFiles(read.files);
  const manifestFile = read.files.find((file) => file.path === WIDGET_MANIFEST_FILE);
  const { manifest, errors } = validateManifest(manifestFile?.bytes, { id, files: read.files, lookupTool });
  result.errors.push(...errors);
  result.manifest = manifest;
  if (manifest) result.entryBytes = read.files.find((file) => file.path === manifest.entry)?.bytes.length || 0;
  result.ok = result.errors.length === 0 && Boolean(manifest);
  return result;
}

/**
 * Package ids present under a scope (names only; each one is validated when loaded).
 * @param {'workspace' | 'global'} scope
 * @param {string} base
 * @returns {string[]}
 */
export function listWidgetPackageIds(scope, base) {
  const segments = scope === 'global' ? [GLOBAL_WIDGETS_DIR] : ['.cretli', 'widgets'];
  const resolved = resolvePackageDir(base, segments);
  if (resolved.ok === false) return [];
  let names = [];
  try { names = fs.readdirSync(resolved.dir); } catch { return []; }
  return names.filter((name) => CUSTOM_WIDGET_ID_RE.test(name)).sort().slice(0, CUSTOM_WIDGET_LIMITS.maxPackagesPerScope);
}

/**
 * Validates a manifest read from a snapshot (same rules as on load).
 * @param {PackageFile[]} files
 * @param {string} id
 * @param {ToolLookup} lookupTool
 */
export function manifestFromFiles(files, id, lookupTool) {
  const manifestFile = files.find((file) => file.path === WIDGET_MANIFEST_FILE);
  return validateManifest(manifestFile?.bytes, { id, files, lookupTool });
}

/**
 * Plain summary of a package for MCP tools and Settings (never file contents).
 * @param {WidgetPackage} pkg
 */
export function describeWidgetPackage(pkg) {
  return {
    type: `${CUSTOM_WIDGET_TYPE_PREFIX}${pkg.id}`,
    id: pkg.id,
    scope: pkg.scope,
    valid: pkg.ok,
    hash: pkg.hash,
    title: pkg.manifest?.title || '',
    description: pkg.manifest?.description || '',
    version: pkg.manifest?.version || '',
    entry: pkg.manifest?.entry || '',
    tools: pkg.manifest?.tools || [],
    csp: pkg.manifest?.csp || null,
    height: pkg.manifest?.height ?? null,
    files: pkg.files.map((file) => ({ path: file.path, bytes: file.bytes.length })),
    totalBytes: pkg.totalBytes,
    errors: pkg.errors,
  };
}
