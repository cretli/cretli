/**
 * Versioned project module manifest, safe path/symlink/worktree resolution,
 * and chat module context selection.
 *
 * A module is a named part of a project with a stable `moduleId` pointing to a
 * relative directory inside one of the project's repository folders, together
 * with its capabilities (android, web, firmware, ...) and run profiles.
 *
 * Identity is the pair `(workspaceId, moduleId)`: two projects/workspaces may
 * reuse the same `moduleId` without settings ever leaking across workspaces,
 * and one repository folder or directory may host multiple distinct modules.
 * Deployment environments (`local`/`staging`/`production`) remain separate on
 * `project.environments`.
 */

import fs from 'node:fs';
import { normalizeScenarios } from './scenarios.js';
import path from 'node:path';
import { findSecretLeaksInText } from '../secret-scan.js';
import { samePath } from '../same-path.js';

export const MODULE_MANIFEST_VERSION = 1;

export const MODULE_CAPABILITIES = Object.freeze([
  'android',
  'web',
  'firmware',
  'backend',
  'dotnet',
  'linux',
  'library',
  'other',
]);

export const RUN_PROFILE_KINDS = Object.freeze([
  'dev',
  'build',
  'test',
  'lint',
  'e2e',
  'run',
  'logs',
  'flash',
  'other',
]);

export const MODULE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_BREAK_RE = /[\r\n]/;
const EXTRA_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*-----/,
  /\b(?:password|passwd|secret)\s*=/i,
];

export const MODULE_LIMITS = Object.freeze({
  modules: 100,
  capabilities: 16,
  runProfiles: 32,
  evidence: 32,
  dismissedCandidates: 200,
  name: 200,
  label: 100,
  relativePath: 512,
  repoFolder: 1024,
  command: 512,
  target: 200,
  evidenceItem: 300,
  notes: 4000,
  key: 1024,
});

const MANIFEST_KEYS = new Set(['version', 'defaultModuleId', 'modules', 'dismissedCandidates', 'scenarios']);
const MODULE_KEYS = new Set(['id', 'name', 'repoFolder', 'relativePath', 'capabilities', 'runProfiles', 'languages', 'platforms', 'web', 'evidence', 'notes']);
const PROFILE_KEYS = new Set(['id', 'label', 'kind', 'command', 'target', 'executionTarget', 'operation', 'appId', 'taskLabel', 'firmwareProject']);
const WEB_KEYS = new Set(['frontendAppId', 'apiAppId', 'serviceAppIds', 'route', 'tasks']);
const WEB_TASK_KEYS = new Set(['build', 'lint', 'test', 'dev', 'e2e']);
const DISMISSED_KEYS = new Set(['key', 'repoFolder', 'relativePath', 'capability', 'dismissedAt']);

/**
 * Error factory callback so this module does not create a circular import with
 * `lib/projects/validate.js`.
 * @typedef {(code: string, status: number, field?: string) => Error} ErrorFactory
 */

/** @type {ErrorFactory} */
function defaultError(code, status, field = '') {
  const err = new Error(field ? `${code}: ${field}` : code);
  /** @type {any} */ (err).code = code;
  /** @type {any} */ (err).status = status;
  /** @type {any} */ (err).field = field;
  return err;
}

/** @param {string} text */
function hasSecret(text) {
  const value = String(text || '');
  if (!value) return false;
  if (findSecretLeaksInText(value).length > 0) return true;
  return EXTRA_SECRET_PATTERNS.some((re) => re.test(value));
}

/** @param {string} value */
function toPosix(value) {
  return String(value || '').replace(/\\/g, '/');
}

/**
 * @param {string} root
 * @param {string} candidate
 * @returns {boolean}
 */
export function isPathInsideRoot(root, candidate) {
  const resolvedRoot = path.resolve(root);
  const resolvedCandidate = path.resolve(candidate);
  if (resolvedCandidate === resolvedRoot) return true;
  const prefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
  return resolvedCandidate.startsWith(prefix);
}

/**
 * Normalize and validate a module's relative POSIX path inside its repo folder.
 * Rejects absolute paths, Windows drive paths, control characters, and any `..`
 * traversal segment. Empty or `.` normalizes to `.`.
 *
 * @param {unknown} raw
 * @param {string} [field]
 * @param {ErrorFactory} [makeError]
 * @returns {string}
 */
export function normalizeRelativeModulePath(raw, field = 'relativePath', makeError = defaultError) {
  if (raw === undefined || raw === null) return '.';
  if (typeof raw !== 'string') throw makeError('projectInvalid', 400, field);
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.') return '.';
  if (trimmed.length > MODULE_LIMITS.relativePath || CONTROL_RE.test(trimmed) || LINE_BREAK_RE.test(trimmed)) {
    throw makeError('projectInvalid', 400, field);
  }
  const posix = toPosix(trimmed);
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix) || path.isAbsolute(trimmed)) {
    throw makeError('modulePathOutsideRepo', 400, field);
  }
  const rawSegments = posix.split('/');
  const clean = [];
  for (const segment of rawSegments) {
    if (!segment || segment === '.') continue;
    if (segment === '..') throw makeError('modulePathOutsideRepo', 400, field);
    clean.push(segment);
  }
  return clean.length ? clean.join('/') : '.';
}

/**
 * Resolve a module directory safely inside `repoRoot` (or a worktree root),
 * rejecting lexical traversal AND symlink escapes (including symlinked parent
 * directories and dangling symlinks).
 *
 * @param {string} repoRoot
 * @param {string} relativePath
 * @param {{ mustExist?: boolean, field?: string, makeError?: ErrorFactory }} [options]
 * @returns {{ repoRoot: string, relativePath: string, resolvedPath: string, exists: boolean }}
 */
export function resolveSafeModulePath(repoRoot, relativePath, options = {}) {
  const makeError = options.makeError || defaultError;
  const field = options.field || 'relativePath';
  const rawRoot = String(repoRoot || '').trim();
  if (!rawRoot || !path.isAbsolute(rawRoot)) {
    throw makeError('projectInvalid', 400, 'repoFolder');
  }
  const normalizedRel = normalizeRelativeModulePath(relativePath, field, makeError);
  const absRoot = path.resolve(rawRoot);

  let effectiveRoot = absRoot;
  let rootExists = false;
  try {
    effectiveRoot = fs.realpathSync(absRoot);
    rootExists = true;
  } catch (err) {
    if (options.mustExist) throw makeError('modulePathMissing', 400, 'repoFolder');
    if (/** @type {any} */ (err)?.code !== 'ENOENT') {
      throw makeError('modulePathOutsideRepo', 400, 'repoFolder');
    }
  }

  const candidate = normalizedRel === '.' ? effectiveRoot : path.resolve(effectiveRoot, normalizedRel);
  if (!isPathInsideRoot(effectiveRoot, candidate)) {
    throw makeError('modulePathOutsideRepo', 400, field);
  }

  if (!rootExists) {
    return { repoRoot: effectiveRoot, relativePath: normalizedRel, resolvedPath: candidate, exists: false };
  }

  // Check every existing path component along the relative path so symlinks
  // pointing outside the repo (or dangling symlinks) are always rejected.
  let hasLstat = false;
  try {
    fs.lstatSync(candidate);
    hasLstat = true;
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') {
      throw makeError('modulePathOutsideRepo', 400, field);
    }
  }

  if (hasLstat) {
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch {
      // A dangling symlink cannot be proven safe; fail closed.
      throw makeError('modulePathOutsideRepo', 400, field);
    }
    if (!isPathInsideRoot(effectiveRoot, realTarget)) {
      throw makeError('modulePathOutsideRepo', 400, field);
    }
    return { repoRoot: effectiveRoot, relativePath: normalizedRel, resolvedPath: realTarget, exists: true };
  }

  if (options.mustExist) {
    throw makeError('modulePathMissing', 400, field);
  }

  // Target does not exist yet: verify the nearest existing ancestor stays inside `effectiveRoot`.
  let ancestor = path.dirname(candidate);
  while (ancestor && ancestor !== effectiveRoot && isPathInsideRoot(effectiveRoot, ancestor)) {
    let ancestorExists = false;
    try {
      fs.lstatSync(ancestor);
      ancestorExists = true;
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'ENOENT') {
        throw makeError('modulePathOutsideRepo', 400, field);
      }
    }
    if (ancestorExists) {
      let realAncestor;
      try {
        realAncestor = fs.realpathSync(ancestor);
      } catch {
        throw makeError('modulePathOutsideRepo', 400, field);
      }
      if (!isPathInsideRoot(effectiveRoot, realAncestor)) {
        throw makeError('modulePathOutsideRepo', 400, field);
      }
      break;
    }
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }

  return { repoRoot: effectiveRoot, relativePath: normalizedRel, resolvedPath: candidate, exists: false };
}

/**
 * Canonical identity of a module: `(workspaceId, moduleId)`.
 *
 * @param {string} workspaceId
 * @param {string} moduleId
 * @returns {{ workspaceId: string, moduleId: string }}
 */
export function moduleIdentity(workspaceId, moduleId) {
  return {
    workspaceId: String(workspaceId || '').trim(),
    moduleId: String(moduleId || '').trim(),
  };
}

/**
 * Stable string key for a `(workspaceId, moduleId)` identity pair.
 *
 * @param {string} workspaceId
 * @param {string} moduleId
 * @returns {string}
 */
export function moduleIdentityKey(workspaceId, moduleId) {
  const id = moduleIdentity(workspaceId, moduleId);
  return `${id.workspaceId}::${id.moduleId}`;
}

/**
 * @param {{ workspaceId?: string, moduleId?: string } | null | undefined} a
 * @param {{ workspaceId?: string, moduleId?: string } | null | undefined} b
 * @returns {boolean}
 */
export function sameModuleIdentity(a, b) {
  const wa = String(a?.workspaceId || '').trim();
  const wb = String(b?.workspaceId || '').trim();
  const ma = String(a?.moduleId || '').trim();
  const mb = String(b?.moduleId || '').trim();
  return Boolean(wa && wb && ma && mb && wa === wb && ma === mb);
}

/**
 * Deterministic candidate fingerprint used to persist dismissed proposals.
 *
 * @param {string} repoFolder
 * @param {string} relativePath
 * @param {string} capability
 * @returns {string}
 */
export function buildCandidateKey(repoFolder, relativePath, capability) {
  const normRepo = toPosix(path.resolve(String(repoFolder || '').trim() || '/'));
  const normRel = normalizeRelativeModulePath(relativePath);
  const normCap = String(capability || '').trim().toLowerCase();
  return `${normRepo}::${normRel}::${normCap}`;
}

/**
 * Empty normalized manifest (used when a project has no module manifest yet).
 * @returns {{ version: number, defaultModuleId: string, modules: any[], dismissedCandidates: any[], scenarios?: any[] }}
 */
export function emptyModuleManifest() {
  return {
    version: MODULE_MANIFEST_VERSION,
    defaultModuleId: '',
    modules: [],
    dismissedCandidates: [],
  };
}

/**
 * Read a project's module manifest, returning an empty v1 manifest when absent.
 *
 * @param {any} project
 */
export function getProjectModuleManifest(project) {
  const raw = project?.moduleManifest;
  if (!raw || typeof raw !== 'object') return emptyModuleManifest();
  return {
    version: Number(raw.version) || MODULE_MANIFEST_VERSION,
    defaultModuleId: String(raw.defaultModuleId || ''),
    modules: Array.isArray(raw.modules) ? raw.modules : [],
    dismissedCandidates: Array.isArray(raw.dismissedCandidates) ? raw.dismissedCandidates : [],
    ...(raw.scenarios ? { scenarios: raw.scenarios } : {}),
  };
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {Set<string>} allowed
 * @param {ErrorFactory} makeError
 */
function plainObject(value, field, allowed, makeError) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw makeError('projectInvalid', 400, field);
  const record = /** @type {Record<string, any>} */ (value);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw makeError('projectInvalid', 400, `${field}.${key}`);
  }
  return record;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {{ max: number, required?: boolean, multiline?: boolean }} opts
 * @param {ErrorFactory} makeError
 */
function cleanText(value, field, { max, required = false, multiline = false }, makeError) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') throw makeError('projectInvalid', 400, field);
  const out = value.trim();
  if (required && !out) throw makeError('projectInvalid', 400, field);
  if (out.length > max || CONTROL_RE.test(out) || (!multiline && LINE_BREAK_RE.test(out))) {
    throw makeError('projectInvalid', 400, field);
  }
  if (hasSecret(out)) throw makeError('projectSecretRejected', 400, field);
  return out;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} max
 * @param {ErrorFactory} makeError
 */
function cleanList(value, field, max, makeError) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) throw makeError('projectInvalid', 400, field);
  return value;
}

/**
 * @param {unknown} input
 * @param {string} field
 * @param {ErrorFactory} makeError
 * @returns {{ id: string, label: string, kind: string, command?: string, target?: string, executionTarget?: string, operation?: string, appId?: string, taskLabel?: string, firmwareProject?: string }}
 */
function normalizeRunProfile(input, field, makeError) {
  const row = plainObject(input, field, PROFILE_KEYS, makeError);
  const id = cleanText(row.id, `${field}.id`, { max: 64, required: true }, makeError);
  if (!MODULE_ID_RE.test(id)) throw makeError('projectInvalid', 400, `${field}.id`);
  const label = cleanText(row.label, `${field}.label`, { max: MODULE_LIMITS.label, required: true }, makeError);
  const kind = cleanText(row.kind ?? 'run', `${field}.kind`, { max: 32, required: true }, makeError);
  if (!RUN_PROFILE_KINDS.includes(kind)) throw makeError('projectInvalid', 400, `${field}.kind`);
  const command = cleanText(row.command, `${field}.command`, { max: MODULE_LIMITS.command }, makeError);
  const target = cleanText(row.target, `${field}.target`, { max: MODULE_LIMITS.target }, makeError);
  /** @type {Record<string, string>} */
  const extra = {};
  for (const key of ['executionTarget', 'operation', 'appId', 'taskLabel', 'firmwareProject']) {
    if (row[key] !== undefined) extra[key] = cleanText(row[key], `${field}.${key}`, { max: 100, required: true }, makeError);
  }
  if (extra.executionTarget && !['host', 'browser', 'android-device', 'esp32-device', 'simulation'].includes(extra.executionTarget)) throw makeError('projectInvalid', 400, field);
  if (extra.operation && !['app', 'task', 'logs', 'esp32-dry-run'].includes(extra.operation)) throw makeError('projectInvalid', 400, field);
  if (extra.appId && !MODULE_ID_RE.test(extra.appId)) throw makeError('projectInvalid', 400, field);
  if (extra.operation === 'app' && (!extra.appId || kind !== 'run' || extra.executionTarget !== 'host' || command || extra.taskLabel || extra.firmwareProject)) throw makeError('projectInvalid', 400, field);
  if (extra.operation === 'task' && (!extra.taskLabel || extra.appId || extra.firmwareProject)) throw makeError('projectInvalid', 400, field);
  if (extra.operation === 'logs' && (!extra.appId || kind !== 'logs' || extra.taskLabel || extra.firmwareProject)) throw makeError('projectInvalid', 400, field);
  if (extra.operation === 'esp32-dry-run' && (kind !== 'test' || extra.executionTarget !== 'simulation' || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(extra.firmwareProject || '') || command || extra.appId || extra.taskLabel)) throw makeError('projectInvalid', 400, field);
  return {
    id,
    label,
    kind,
    ...extra,
    ...(command ? { command } : {}),
    ...(target ? { target } : {}),
  };
}

function normalizeWebProfile(input, field, makeError) {
  const row = plainObject(input, field, WEB_KEYS, makeError);
  const appId = (value, key, required = false) => {
    const id = cleanText(value, `${field}.${key}`, { max: 64, required }, makeError);
    if (id && !MODULE_ID_RE.test(id)) throw makeError('projectInvalid', 400, `${field}.${key}`);
    return id;
  };
  const frontendAppId = appId(row.frontendAppId, 'frontendAppId', true);
  const apiAppId = appId(row.apiAppId, 'apiAppId');
  const serviceAppIds = cleanList(row.serviceAppIds, `${field}.serviceAppIds`, 16, makeError)
    .map((value, i) => appId(value, `serviceAppIds[${i}]`, true));
  if (new Set([frontendAppId, apiAppId, ...serviceAppIds].filter(Boolean)).size !== [frontendAppId, apiAppId, ...serviceAppIds].filter(Boolean).length) {
    throw makeError('projectInvalid', 400, `${field}.serviceAppIds`);
  }
  const route = cleanText(row.route ?? '/', `${field}.route`, { max: 512, required: true }, makeError);
  if (!route.startsWith('/') || route.startsWith('//') || /[?#\\\s]/.test(route)) throw makeError('projectInvalid', 400, `${field}.route`);
  const tasks = row.tasks === undefined ? {} : plainObject(row.tasks, `${field}.tasks`, WEB_TASK_KEYS, makeError);
  const normalizedTasks = {};
  for (const kind of WEB_TASK_KEYS) {
    const label = cleanText(tasks[kind], `${field}.tasks.${kind}`, { max: 100 }, makeError);
    if (label) normalizedTasks[kind] = label;
  }
  return { frontendAppId, ...(apiAppId ? { apiAppId } : {}), serviceAppIds, route, tasks: normalizedTasks };
}

/**
 * @param {unknown} input
 * @param {string} field
 * @param {ErrorFactory} makeError
 */
export function normalizeModuleEntry(input, field, makeError = defaultError) {
  const row = plainObject(input, field, MODULE_KEYS, makeError);
  const id = cleanText(row.id, `${field}.id`, { max: 64, required: true }, makeError);
  if (!MODULE_ID_RE.test(id)) throw makeError('projectInvalid', 400, `${field}.id`);
  const name = cleanText(row.name, `${field}.name`, { max: MODULE_LIMITS.name, required: true }, makeError);
  const rawRepo = cleanText(row.repoFolder, `${field}.repoFolder`, { max: MODULE_LIMITS.repoFolder, required: true }, makeError);
  if (!path.isAbsolute(rawRepo)) throw makeError('projectInvalid', 400, `${field}.repoFolder`);
  const repoFolder = path.resolve(rawRepo);
  const relativePath = normalizeRelativeModulePath(row.relativePath, `${field}.relativePath`, makeError);

  const rawCaps = cleanList(row.capabilities, `${field}.capabilities`, MODULE_LIMITS.capabilities, makeError);
  if (rawCaps.length === 0) throw makeError('projectInvalid', 400, `${field}.capabilities`);
  const capabilities = [];
  for (let i = 0; i < rawCaps.length; i += 1) {
    const cap = cleanText(rawCaps[i], `${field}.capabilities[${i}]`, { max: 32, required: true }, makeError).toLowerCase();
    if (!MODULE_CAPABILITIES.includes(cap)) throw makeError('projectInvalid', 400, `${field}.capabilities[${i}]`);
    if (!capabilities.includes(cap)) capabilities.push(cap);
  }

  const profileIds = new Set();
  const runProfiles = cleanList(row.runProfiles, `${field}.runProfiles`, MODULE_LIMITS.runProfiles, makeError)
    .map((profile, i) => {
      const norm = normalizeRunProfile(profile, `${field}.runProfiles[${i}]`, makeError);
      if (profileIds.has(norm.id)) throw makeError('projectInvalid', 400, `${field}.runProfiles[${i}].id`);
      profileIds.add(norm.id);
      return norm;
    });

  const evidence = cleanList(row.evidence, `${field}.evidence`, MODULE_LIMITS.evidence, makeError)
    .map((item, i) => cleanText(item, `${field}.evidence[${i}]`, { max: MODULE_LIMITS.evidenceItem, required: true }, makeError));

  const notes = cleanText(row.notes, `${field}.notes`, { max: MODULE_LIMITS.notes, multiline: true }, makeError);
  const web = row.web === undefined ? undefined : normalizeWebProfile(row.web, `${field}.web`, makeError);
  if (web && !capabilities.includes('web')) throw makeError('projectInvalid', 400, `${field}.web`);

  const metadata = {};
  for (const key of ['languages', 'platforms']) {
    if (row[key] !== undefined) metadata[key] = [...new Set(cleanList(row[key], `${field}.${key}`, 16, makeError)
      .map(value => cleanText(value, `${field}.${key}`, { max: 64, required: true }, makeError)))];
  }
  if (runProfiles.some(p => p.operation === 'esp32-dry-run') && !capabilities.includes('firmware')) throw makeError('projectInvalid', 400, field);
  return {
    id,
    name,
    repoFolder,
    ...metadata,
    relativePath,
    capabilities,
    runProfiles,
    ...(web ? { web } : {}),
    ...(evidence.length ? { evidence: [...new Set(evidence)] } : {}),
    ...(notes ? { notes } : {}),
  };
}

/**
 * @param {unknown} input
 * @param {string} field
 * @param {ErrorFactory} makeError
 */
function normalizeDismissedCandidate(input, field, makeError) {
  const row = plainObject(input, field, DISMISSED_KEYS, makeError);
  const rawRepo = cleanText(row.repoFolder, `${field}.repoFolder`, { max: MODULE_LIMITS.repoFolder, required: true }, makeError);
  if (!path.isAbsolute(rawRepo)) throw makeError('projectInvalid', 400, `${field}.repoFolder`);
  const repoFolder = path.resolve(rawRepo);
  const relativePath = normalizeRelativeModulePath(row.relativePath, `${field}.relativePath`, makeError);
  const capability = cleanText(row.capability, `${field}.capability`, { max: 32, required: true }, makeError).toLowerCase();
  if (!MODULE_CAPABILITIES.includes(capability)) throw makeError('projectInvalid', 400, `${field}.capability`);
  const key = cleanText(row.key, `${field}.key`, { max: MODULE_LIMITS.key }, makeError)
    || buildCandidateKey(repoFolder, relativePath, capability);
  const dismissedAt = cleanText(row.dismissedAt, `${field}.dismissedAt`, { max: 40 }, makeError) || new Date().toISOString();
  if (!DATE_RE.test(dismissedAt) || !Number.isFinite(Date.parse(dismissedAt))) {
    throw makeError('projectInvalid', 400, `${field}.dismissedAt`);
  }
  return { key, repoFolder, relativePath, capability, dismissedAt };
}

/**
 * Normalize and validate a project's versioned `moduleManifest`.
 * Returns `undefined` when input is absent/null so projects without modules
 * keep their previous JSON shape.
 *
 * @param {unknown} input
 * @param {{ makeError?: ErrorFactory, field?: string }} [options]
 */
export function normalizeModuleManifest(input, options = {}) {
  if (input === undefined || input === null) return undefined;
  const makeError = options.makeError || defaultError;
  const field = options.field || 'moduleManifest';
  const manifest = plainObject(input, field, MANIFEST_KEYS, makeError);

  const version = manifest.version === undefined ? MODULE_MANIFEST_VERSION : Number(manifest.version);
  if (!Number.isInteger(version) || version !== MODULE_MANIFEST_VERSION) {
    throw makeError('projectInvalid', 400, `${field}.version`);
  }

  const seenIds = new Set();
  const modules = cleanList(manifest.modules, `${field}.modules`, MODULE_LIMITS.modules, makeError)
    .map((entry, i) => {
      const mod = normalizeModuleEntry(entry, `${field}.modules[${i}]`, makeError);
      if (seenIds.has(mod.id)) {
        throw makeError('moduleIdTaken', 409, `${field}.modules[${i}].id`);
      }
      seenIds.add(mod.id);
      return mod;
    });

  const defaultModuleId = cleanText(manifest.defaultModuleId, `${field}.defaultModuleId`, { max: 64 }, makeError);
  if (defaultModuleId && !seenIds.has(defaultModuleId)) {
    throw makeError('moduleNotFound', 400, `${field}.defaultModuleId`);
  }

  const seenKeys = new Set();
  const dismissedCandidates = [];
  const rawDismissed = cleanList(manifest.dismissedCandidates, `${field}.dismissedCandidates`, MODULE_LIMITS.dismissedCandidates, makeError);
  for (let i = 0; i < rawDismissed.length; i += 1) {
    const entry = normalizeDismissedCandidate(rawDismissed[i], `${field}.dismissedCandidates[${i}]`, makeError);
    if (!seenKeys.has(entry.key)) {
      seenKeys.add(entry.key);
      dismissedCandidates.push(entry);
    }
  }

  return {
    version: MODULE_MANIFEST_VERSION,
    ...(defaultModuleId ? { defaultModuleId } : {}),
    modules,
    ...(dismissedCandidates.length ? { dismissedCandidates } : {}),
    ...(manifest.scenarios !== undefined ? { scenarios: normalizeScenarios(manifest.scenarios, modules, makeError) } : {}),
  };
}

/**
 * Verify every module in `manifest` stays inside the project's allowed repo
 * folders and does not escape via symlinks.
 *
 * @param {ReturnType<typeof normalizeModuleManifest>} manifest
 * @param {string[]} allowedRepoFolders
 * @param {{ checkFilesystem?: boolean, makeError?: ErrorFactory }} [options]
 */
export function assertManifestRepoBounds(manifest, allowedRepoFolders, options = {}) {
  if (!manifest || !Array.isArray(manifest.modules) || manifest.modules.length === 0) return;
  const makeError = options.makeError || defaultError;
  const checkFilesystem = options.checkFilesystem !== false;
  const allowed = (Array.isArray(allowedRepoFolders) ? allowedRepoFolders : [])
    .map((folder) => String(folder || '').trim())
    .filter(Boolean);

  for (let i = 0; i < manifest.modules.length; i += 1) {
    const mod = manifest.modules[i];
    // Fail closed: with no configured repo folder nothing is allowed, so a
    // non-empty manifest can never point at an arbitrary directory.
    const matched = allowed.some((folder) => {
      if (samePath(folder, mod.repoFolder)) return true;
      if (!checkFilesystem) return false;
      try {
        return samePath(fs.realpathSync(folder), fs.realpathSync(mod.repoFolder));
      } catch {
        return false;
      }
    });
    if (!matched) {
      throw makeError('modulePathOutsideRepo', 400, `moduleManifest.modules[${i}].repoFolder`);
    }
    if (checkFilesystem) {
      resolveSafeModulePath(mod.repoFolder, mod.relativePath, {
        mustExist: false,
        field: `moduleManifest.modules[${i}].relativePath`,
        makeError,
      });
    }
  }
}

/**
 * Resolve the effective module context for a chat (or agent action).
 *
 * Precedence:
 * 1. Explicit selection (`explicitModuleId` or `chat.moduleId`) — strictly
 *    looked up within this project/workspace so another workspace's moduleId
 *    never leaks in.
 * 2. Project default (`moduleManifest.defaultModuleId`).
 * 3. Single configured module when only one exists.
 * 4. Ambiguous (`source: 'ambiguous'`) when multiple modules exist without an
 *    explicit or default choice, or unconfigured (`source: 'none'`).
 *
 * Worktree support: when `executionFolder` is present and differs from the
 * module's `repoFolder`, the module's `relativePath` is resolved safely inside
 * `executionFolder` instead of the main repo folder.
 *
 * @param {{
 *   project?: any,
 *   chat?: any,
 *   workspaceId?: string,
 *   executionFolder?: string,
 *   explicitModuleId?: string,
 *   checkFilesystem?: boolean,
 * }} input
 */
export function resolveChatModuleContext(input = {}) {
  const project = input.project || null;
  const chat = input.chat || null;
  const workspaceId = String(input.workspaceId || project?.workspaceId || chat?.workspaceId || '').trim();
  const manifest = getProjectModuleManifest(project);
  const availableModules = manifest.modules;
  const explicit = String(
    input.explicitModuleId !== undefined ? input.explicitModuleId : (chat?.moduleId || ''),
  ).trim();

  let selected = null;
  /** @type {'chat' | 'project_default' | 'single_module' | 'ambiguous' | 'none' | 'missing'} */
  let source = 'none';

  if (explicit) {
    selected = availableModules.find((mod) => mod.id === explicit) || null;
    if (!selected) {
      return {
        ok: false,
        error: 'moduleNotFound',
        source: 'missing',
        workspaceId,
        requestedModuleId: explicit,
        defaultModuleId: manifest.defaultModuleId || '',
        module: null,
        identity: null,
        baseRoot: '',
        resolvedPath: '',
        isWorktree: false,
        availableModules,
      };
    }
    source = 'chat';
  } else if (manifest.defaultModuleId) {
    selected = availableModules.find((mod) => mod.id === manifest.defaultModuleId) || null;
    source = selected ? 'project_default' : 'none';
  } else if (availableModules.length === 1) {
    selected = availableModules[0];
    source = 'single_module';
  } else if (availableModules.length > 1) {
    source = 'ambiguous';
  }

  if (!selected) {
    return {
      ok: true,
      source,
      workspaceId,
      defaultModuleId: manifest.defaultModuleId || '',
      module: null,
      identity: null,
      baseRoot: '',
      resolvedPath: '',
      isWorktree: false,
      availableModules,
    };
  }

  const executionFolder = String(input.executionFolder || chat?.executionFolder || '').trim();
  const isWorktree = Boolean(executionFolder && path.isAbsolute(executionFolder) && !samePath(executionFolder, selected.repoFolder));
  const targetRoot = isWorktree ? path.resolve(executionFolder) : selected.repoFolder;
  const safe = input.checkFilesystem === false
    ? {
      repoRoot: targetRoot,
      relativePath: normalizeRelativeModulePath(selected.relativePath),
      resolvedPath: selected.relativePath === '.' ? targetRoot : path.resolve(targetRoot, selected.relativePath),
    }
    : resolveSafeModulePath(targetRoot, selected.relativePath, { mustExist: false });

  return {
    ok: true,
    source,
    workspaceId,
    defaultModuleId: manifest.defaultModuleId || '',
    module: selected,
    identity: moduleIdentity(workspaceId, selected.id),
    baseRoot: safe.repoRoot,
    resolvedPath: safe.resolvedPath,
    isWorktree,
    availableModules,
  };
}
