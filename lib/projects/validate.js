/**
 * Whitelist validation for the global project/environment registry.
 *
 * The registry stores metadata only (hosts, aliases, key *references*), never
 * secrets. Every text field is scanned for secret-looking values and rejected
 * before anything reaches disk. Error messages name the field path, never the
 * offending value, so a rejected secret is not echoed back to the client.
 */

import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { findSecretLeaksInText } from '../secret-scan.js';
import { normalizeTriggers } from './triggers.js';
import { normalizeModuleManifest } from './modules.js';

export class ProjectStoreError extends Error {
  /**
   * @param {string} code
   * @param {number} status
   * @param {string} [field]
   */
  constructor(code, status, field = '') {
    super(field ? `${code}: ${field}` : code);
    this.code = code;
    this.status = status;
    this.field = field;
  }
}

export const ENVIRONMENT_KINDS = Object.freeze(['local', 'staging', 'production', 'other']);
export const ACCESS_VIA = Object.freeze(['key', 'password-manager', 'other']);

/** SSH `Host` alias: no spaces, newlines, `%`, `!`, wildcards or a leading `-`. */
export const ALIAS_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,62}$/;
/** DNS name, IPv4 or bare IPv6; same forbidden characters as the alias. */
export const HOSTNAME_RE = /^[A-Za-z0-9_:][A-Za-z0-9._:-]{0,252}$/;
/** POSIX-ish login name; empty means "ssh default". */
export const USER_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const APP_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T[0-9:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/;
/** OpenSSH fingerprints as printed by `ssh-keygen -l` (SHA256 or legacy MD5). */
const FINGERPRINT_RE = /^(?:SHA256:[A-Za-z0-9+/]{43}=?|MD5(?::[0-9a-fA-F]{2}){16})$/;
/** Client key fingerprints recorded by a successful key test (stage 2). */
const KEY_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LINE_BREAK_RE = /[\r\n]/;

/** Secret shapes `findSecretLeaksInText` does not cover. */
const EXTRA_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*-----/,
  /\b(?:password|passwd|secret)\s*=/i,
];

export const LIMITS = Object.freeze({
  name: 200, notes: 4000, label: 100, path: 1024, keyRef: 200, person: 200, note: 1000,
  workspaceFolders: 50, relatedProjectIds: 50, workspaceId: 1024, environments: 50, hosts: 100, access: 200, keyRefs: 20, fingerprints: 20, keyMatches: 20,
});

const PROJECT_KEYS = new Set([
  'id', 'name', 'slug', 'notes', 'workspaceId', 'relatedProjectIds', 'workspaceFolders', 'environments', 'triggers',
  'moduleManifest', 'createdAt', 'updatedAt',
]);
const ENVIRONMENT_KEYS = new Set(['id', 'kind', 'label', 'app', 'hosts', 'access', 'agentRead', 'agentOps']);
const APP_KEYS = new Set(['workspaceFolder', 'appId']);
const HOST_KEYS = new Set(['id', 'alias', 'hostname', 'port', 'user', 'jumpHostId', 'egressAddress', 'keyRefs', 'hostKeyFingerprints', 'keyMatches', 'notes']);
const KEY_MATCH_KEYS = new Set(['fingerprint', 'at']);
const ACCESS_KEYS = new Set(['person', 'via', 'keyRef', 'since', 'revokedAt', 'note']);

/** @param {string} field */
function invalid(field) {
  throw new ProjectStoreError('projectInvalid', 400, field);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function looksLikeSecret(text) {
  const value = String(text || '');
  if (!value) return false;
  if (findSecretLeaksInText(value).length > 0) return true;
  return EXTRA_SECRET_PATTERNS.some((re) => re.test(value));
}

/** @param {string} text */
function isIpv4(text) {
  const parts = text.split('.');
  return parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** Same shape the installer accepts: hex groups and colons, at most 39 characters. */
function isIpv6(text) {
  return /^[0-9A-Fa-f:]+$/.test(text) && text.includes(':') && !text.includes(':::') && text.length <= 39;
}

/**
 * IPv4/IPv6 address with an optional prefix (`198.51.100.7`, `10.0.0.0/24`,
 * `2001:db8::/48`). Mirrors `valid_from` of `scripts/server-agent/install.sh.tmpl`,
 * so a value Cretli accepts is never refused by the installer.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isAddressOrCidr(value) {
  if (typeof value !== 'string' || !value || value.length > 43) return false;
  const slash = value.indexOf('/');
  const addr = slash < 0 ? value : value.slice(0, slash);
  const prefix = slash < 0 ? null : value.slice(slash + 1);
  let max;
  if (isIpv4(addr)) max = 32;
  else if (isIpv6(addr)) max = 128;
  else return false;
  if (prefix === null) return true;
  return /^\d{1,3}$/.test(prefix) && Number(prefix) <= max;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {Set<string>} allowed
 * @returns {Record<string, any>}
 */
function plainObject(value, field, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  const record = /** @type {Record<string, any>} */ (value);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) invalid(`${field}.${key}`);
  }
  return record;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {{ max: number, required?: boolean, multiline?: boolean }} opts
 * @returns {string}
 */
function text(value, field, { max, required = false, multiline = false }) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string') invalid(field);
  const out = /** @type {string} */ (value).trim();
  if (required && !out) invalid(field);
  if (out.length > max || CONTROL_RE.test(out) || (!multiline && LINE_BREAK_RE.test(out))) invalid(field);
  if (looksLikeSecret(out)) throw new ProjectStoreError('projectSecretRejected', 400, field);
  return out;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {RegExp} re
 * @param {{ required?: boolean }} [opts]
 */
function pattern(value, field, re, { required = true } = {}) {
  const out = text(value, field, { max: 253, required });
  if (out && !re.test(out)) invalid(field);
  return out;
}

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} max
 * @returns {any[]}
 */
function list(value, field, max) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > max) invalid(field);
  return /** @type {any[]} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
function absolutePath(value, field) {
  const raw = text(value, field, { max: LIMITS.path, required: true });
  if (!path.isAbsolute(raw)) invalid(field);
  return path.resolve(raw);
}

/**
 * Keep a client-supplied id when it is well formed so UI edits stay stable.
 * @param {unknown} value
 * @param {string} field
 */
function entityId(value, field) {
  if (value === undefined || value === null || value === '') return randomUUID();
  if (typeof value !== 'string' || !ID_RE.test(value)) invalid(field);
  return /** @type {string} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} field
 */
function optionalDate(value, field) {
  const out = text(value, field, { max: 40 });
  if (out && (!DATE_RE.test(out) || !Number.isFinite(Date.parse(out)))) invalid(field);
  return out;
}

/**
 * @param {string} name
 * @returns {string}
 */
export function slugify(name) {
  const slug = String(name || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    // Letters without a combining-mark decomposition (Polish ł, German ß...).
    .replace(/ł/g, 'l')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return slug || 'project';
}

/**
 * @param {unknown} input
 * @param {string} field
 */
function normalizeHost(input, field) {
  const host = plainObject(input, field, HOST_KEYS);
  let port = host.port;
  if (port === undefined || port === null || port === '') port = 22;
  if (typeof port === 'string' && /^\d{1,5}$/.test(port)) port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid(`${field}.port`);
  const jumpHostId = host.jumpHostId === undefined || host.jumpHostId === null || host.jumpHostId === ''
    ? ''
    : pattern(host.jumpHostId, `${field}.jumpHostId`, ID_RE);
  const egressAddress = text(host.egressAddress, `${field}.egressAddress`, { max: 43 });
  if (egressAddress && !isAddressOrCidr(egressAddress)) invalid(`${field}.egressAddress`);
  const keyMatches = list(host.keyMatches, `${field}.keyMatches`, LIMITS.keyMatches).map((entry, i) => {
    const match = plainObject(entry, `${field}.keyMatches[${i}]`, KEY_MATCH_KEYS);
    const at = optionalDate(match.at, `${field}.keyMatches[${i}].at`);
    if (!at) invalid(`${field}.keyMatches[${i}].at`);
    return { fingerprint: pattern(match.fingerprint, `${field}.keyMatches[${i}].fingerprint`, KEY_FINGERPRINT_RE), at };
  });
  return {
    id: entityId(host.id, `${field}.id`),
    alias: pattern(host.alias, `${field}.alias`, ALIAS_RE),
    hostname: pattern(host.hostname, `${field}.hostname`, HOSTNAME_RE),
    port,
    user: pattern(host.user, `${field}.user`, USER_RE, { required: false }),
    ...(jumpHostId ? { jumpHostId } : {}),
    // Address/CIDR a bastion uses towards its targets (stage 4b `from=`); absent when unset.
    ...(egressAddress ? { egressAddress } : {}),
    keyRefs: list(host.keyRefs, `${field}.keyRefs`, LIMITS.keyRefs)
      .map((ref, i) => text(ref, `${field}.keyRefs[${i}]`, { max: LIMITS.keyRef, required: true })),
    hostKeyFingerprints: list(host.hostKeyFingerprints, `${field}.hostKeyFingerprints`, LIMITS.fingerprints)
      .map((fp, i) => pattern(fp, `${field}.hostKeyFingerprints[${i}]`, FINGERPRINT_RE)),
    // Only present once a key test matched, so stage 1 records keep their shape.
    ...(keyMatches.length ? { keyMatches } : {}),
    notes: text(host.notes, `${field}.notes`, { max: LIMITS.notes, multiline: true }),
  };
}

/**
 * @param {unknown} input
 * @param {string} field
 */
function normalizeAccess(input, field) {
  const entry = plainObject(input, field, ACCESS_KEYS);
  const via = text(entry.via, `${field}.via`, { max: 32, required: true });
  if (!ACCESS_VIA.includes(via)) invalid(`${field}.via`);
  const keyRef = text(entry.keyRef, `${field}.keyRef`, { max: LIMITS.keyRef });
  const revokedAt = optionalDate(entry.revokedAt, `${field}.revokedAt`);
  return {
    person: text(entry.person, `${field}.person`, { max: LIMITS.person, required: true }),
    via,
    ...(keyRef ? { keyRef } : {}),
    since: optionalDate(entry.since, `${field}.since`),
    ...(revokedAt ? { revokedAt } : {}),
    note: text(entry.note, `${field}.note`, { max: LIMITS.note, multiline: true }),
  };
}

/**
 * @param {unknown} input
 * @param {string} field
 */
function normalizeEnvironment(input, field) {
  const env = plainObject(input, field, ENVIRONMENT_KEYS);
  const kind = text(env.kind, `${field}.kind`, { max: 32, required: true });
  if (!ENVIRONMENT_KINDS.includes(kind)) invalid(`${field}.kind`);
  let app;
  if (env.app !== undefined && env.app !== null) {
    const raw = plainObject(env.app, `${field}.app`, APP_KEYS);
    app = {
      workspaceFolder: absolutePath(raw.workspaceFolder, `${field}.app.workspaceFolder`),
      appId: pattern(raw.appId, `${field}.app.appId`, APP_ID_RE),
    };
  }
  return {
    id: entityId(env.id, `${field}.id`),
    kind,
    label: text(env.label, `${field}.label`, { max: LIMITS.label, required: true }),
    ...(app ? { app } : {}),
    agentOps: env.agentOps === undefined ? 'off' : (['off', 'propose'].includes(env.agentOps) ? env.agentOps : invalid(`${field}.agentOps`)),
    agentRead: env.agentRead === undefined ? 'off' : (['off', 'audit', 'audit+logs'].includes(env.agentRead) ? env.agentRead : invalid(`${field}.agentRead`)),
    hosts: list(env.hosts, `${field}.hosts`, LIMITS.hosts).map((h, i) => normalizeHost(h, `${field}.hosts[${i}]`)),
    access: list(env.access, `${field}.access`, LIMITS.access).map((a, i) => normalizeAccess(a, `${field}.access[${i}]`)),
  };
}

/**
 * Validate one project payload. `id`, `createdAt` and `updatedAt` are
 * server-owned: they are accepted on input (the UI echoes them back) but the
 * store decides their values.
 *
 * @param {unknown} input
 * `workspaceId` (the registry row the project is paired with) and
 * `relatedProjectIds` (informational links to other projects, e.g. a shared
 * library) belong to the unified project model; both are omitted when empty so
 * records written before that model keep their shape.
 *
 * @returns {{ name: string, slug: string, notes: string, workspaceId?: string, relatedProjectIds?: string[], workspaceFolders: string[], environments: any[], triggers: ReturnType<typeof normalizeTriggers> }}
 */
export function normalizeProjectInput(input) {
  const project = plainObject(input, 'project', PROJECT_KEYS);
  const name = text(project.name, 'name', { max: LIMITS.name, required: true });
  const slugInput = text(project.slug, 'slug', { max: 64 });
  const slug = slugInput || slugify(name);
  if (!SLUG_RE.test(slug)) invalid('slug');
  const folders = list(project.workspaceFolders, 'workspaceFolders', LIMITS.workspaceFolders)
    .map((folder, i) => absolutePath(folder, `workspaceFolders[${i}]`));
  const workspaceId = text(project.workspaceId, 'workspaceId', { max: LIMITS.workspaceId });
  const related = list(project.relatedProjectIds, 'relatedProjectIds', LIMITS.relatedProjectIds)
    .map((ref, i) => pattern(ref, `relatedProjectIds[${i}]`, ID_RE));
  const moduleManifest = normalizeModuleManifest(project.moduleManifest, {
    makeError: (code, status, field = '') => new ProjectStoreError(code, status, field),
  });
  return {
    name,
    slug,
    notes: text(project.notes, 'notes', { max: LIMITS.notes, multiline: true }),
    ...(workspaceId ? { workspaceId } : {}),
    ...(related.length ? { relatedProjectIds: [...new Set(related)] } : {}),
    workspaceFolders: [...new Set(folders)],
    environments: list(project.environments, 'environments', LIMITS.environments)
      .map((env, i) => normalizeEnvironment(env, `environments[${i}]`)),
    triggers: normalizeProjectTriggers(project.triggers),
    ...(moduleManifest ? { moduleManifest } : {}),
  };
}

/**
 * Phone triggers (lib/projects/triggers.js) with the registry's secret scan on the free-text notes.
 * @param {unknown} value
 */
function normalizeProjectTriggers(value) {
  const triggers = normalizeTriggers(value, invalid);
  triggers.urls.forEach((url, i) => {
    if (looksLikeSecret(url)) throw new ProjectStoreError('projectSecretRejected', 400, `triggers.urls[${i}]`);
  });
  triggers.screens.forEach((screen, i) => {
    if (looksLikeSecret(screen.note) || looksLikeSecret(screen.pattern)) {
      throw new ProjectStoreError('projectSecretRejected', 400, `triggers.screens[${i}]`);
    }
  });
  return triggers;
}

/**
 * Registry-wide integrity: unique ids/slugs and single-hop bastions.
 *
 * @param {any[]} projects - next state
 * @param {Set<string>} previousHostIds - host ids of the state before the change
 */
export function checkRegistryIntegrity(projects, previousHostIds) {
  /** @type {Map<string, any>} */
  const hosts = new Map();
  const slugs = new Set();
  const envIds = new Set();
  for (const project of projects) {
    if (slugs.has(project.slug)) throw new ProjectStoreError('projectSlugTaken', 409, 'slug');
    slugs.add(project.slug);
    if ((project.relatedProjectIds || []).includes(project.id)) invalid('relatedProjectIds');
    for (const env of project.environments) {
      if (envIds.has(env.id)) invalid('environments.id');
      envIds.add(env.id);
      for (const host of env.hosts) {
        if (hosts.has(host.id)) invalid('hosts.id');
        hosts.set(host.id, host);
      }
    }
  }
  for (const host of hosts.values()) {
    if (!host.jumpHostId) continue;
    if (host.jumpHostId === host.id) throw new ProjectStoreError('projectBastionSelf', 400, 'jumpHostId');
    const bastion = hosts.get(host.jumpHostId);
    if (!bastion) {
      // A reference that resolved before the change means the change removed a bastion in use.
      if (previousHostIds.has(host.jumpHostId)) throw new ProjectStoreError('projectBastionInUse', 409, 'jumpHostId');
      throw new ProjectStoreError('projectBastionUnknown', 400, 'jumpHostId');
    }
    if (bastion.jumpHostId) throw new ProjectStoreError('projectBastionChain', 400, 'jumpHostId');
  }
}
