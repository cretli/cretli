/**
 * Durable per-workspace delegation settings (`data/delegation-settings.json`).
 *
 * Shape: `{ v: 1, updatedAt, items: { "<normalizedWorkspaceFolder>": record } }`
 * where a record holds only the fields that were explicitly saved (plus
 * `updatedAt` and a monotonic `revision` counter). A field that is absent falls
 * through to env / default. `scope=server` fields are never stored.
 *
 * `audit: { "<normalizedWorkspaceFolder>": entry[] }` keeps the last
 * {@link DELEGATION_SETTINGS_AUDIT_LIMIT} audited mutations per workspace. The
 * audit entry is written in the same atomic document write as the change, so
 * a successful mutation can never be left without its audit record.
 *
 * Compare-and-set: a caller may pass `expectedRevision`. The revision check and
 * the write are one synchronous read-check-write (no `await` in between), so in
 * the single server process that owns this file two writers holding the same
 * revision cannot both succeed: the second one gets `code: 'CONFLICT'` and
 * nothing is written.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { writeJsonAtomic } from './atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { normalizeDelegationWorkspaceKey } from '../delegation-workspace-key.js';
import { DELEGATION_SETTING_DEFS, getDelegationSettingDef } from '../delegation-settings-schema.js';
import { clearDelegationEnvCache } from '../delegation-settings.js';

export const DELEGATION_SETTINGS_SCHEMA_VERSION = 1;
/** Audited mutations kept per workspace (oldest dropped first). */
export const DELEGATION_SETTINGS_AUDIT_LIMIT = 50;

/**
 * @param {{ dataDir?: string }} [options]
 * @returns {string}
 */
function settingsPath(options = {}) {
  const dir = String(options.dataDir ?? '').trim();
  return dir ? `${dir.replace(/[\\/]+$/, '')}/delegation-settings.json` : resolveDataPath('delegation-settings.json');
}

/**
 * Drop unknown, server-scoped and invalid fields.
 *
 * @param {unknown} raw
 * @returns {Record<string, unknown>}
 */
export function normalizeDelegationSettingsRecord(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const out = {};
  for (const def of DELEGATION_SETTING_DEFS) {
    if (def.scope !== 'workspace' || !(def.field in source)) continue;
    const parsed = def.parse(source[def.field]);
    if (parsed.ok) out[def.field] = parsed.value;
  }
  return out;
}

/**
 * @param {{ dataDir?: string }} [options]
 * @returns {{ v: number, updatedAt: string, items: Record<string, Record<string, any>>, audit: Record<string, Record<string, any>[]> }}
 */
function readDocument(options = {}) {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsPath(options), 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.items && typeof parsed.items === 'object') {
      const audit = parsed.audit && typeof parsed.audit === 'object' && !Array.isArray(parsed.audit) ? parsed.audit : {};
      return { v: DELEGATION_SETTINGS_SCHEMA_VERSION, updatedAt: String(parsed.updatedAt || ''), items: parsed.items, audit };
    }
  } catch {
    // Missing or unreadable file: behave as "nothing saved".
  }
  return { v: DELEGATION_SETTINGS_SCHEMA_VERSION, updatedAt: '', items: {}, audit: {} };
}

/**
 * JSON with object keys sorted at every level, so the content hash of a record
 * does not depend on the order its fields were written in.
 *
 * @param {unknown} value
 * @returns {string}
 */
function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableJson(/** @type {any} */ (value)[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * @param {unknown} record
 * @returns {number}
 */
function recordCounter(record) {
  const value = Number(/** @type {any} */ (record)?.revision);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

/**
 * Revision token of one stored record: `<counter>-<content hash>`. The counter
 * grows on every write (a reset to defaults is a new revision, never the
 * "nothing saved" one); the hash keeps a token from matching a different
 * record content, e.g. after the file was restored from a backup.
 *
 * @param {unknown} record raw stored record (or undefined)
 * @returns {string}
 */
function revisionOfRecord(record) {
  const normalized = normalizeDelegationSettingsRecord(record);
  const hash = crypto.createHash('sha256').update(stableJson(normalized)).digest('hex').slice(0, 12);
  return `${recordCounter(record)}-${hash}`;
}

/**
 * Current revision token of a workspace record (also for "nothing saved").
 *
 * @param {string} workspaceFolder
 * @param {{ dataDir?: string }} [options]
 * @returns {string}
 */
export function getDelegationSettingsRevision(workspaceFolder, options = {}) {
  const key = normalizeDelegationWorkspaceKey(workspaceFolder);
  if (!key) return '';
  return revisionOfRecord(readDocument(options).items[key]);
}

/**
 * Audited mutations of one workspace, oldest first.
 *
 * @param {string} workspaceFolder
 * @param {{ dataDir?: string }} [options]
 * @returns {Record<string, any>[]}
 */
export function readDelegationSettingsAudit(workspaceFolder, options = {}) {
  const key = normalizeDelegationWorkspaceKey(workspaceFolder);
  if (!key) return [];
  const rows = readDocument(options).audit[key];
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : [];
}

/**
 * @param {string} workspaceFolder
 * @param {{ dataDir?: string }} [options]
 * @returns {(Record<string, unknown> & { updatedAt?: string }) | null}
 */
export function getDelegationSettings(workspaceFolder, options = {}) {
  const key = normalizeDelegationWorkspaceKey(workspaceFolder);
  if (!key) return null;
  const record = readDocument(options).items[key];
  if (!record || typeof record !== 'object') return null;
  return { ...normalizeDelegationSettingsRecord(record), updatedAt: String(record.updatedAt || '') };
}

/**
 * Merge a patch into the saved record. `null` or '' clears a field (back to
 * env / default). Unknown fields, `scope=server` fields and invalid values are
 * rejected with `code: 'VALIDATION'` and nothing is written.
 *
 * @param {string} workspaceFolder
 * @param {Record<string, unknown>} patch
 * @param {{ dataDir?: string, expectedRevision?: string, audit?: { actor?: Record<string, unknown>, source?: string } }} [options]
 * @returns {Record<string, any> | null}
 */
export function saveDelegationSettings(workspaceFolder, patch, options = {}) {
  return saveDelegationSettingsWithRevision(workspaceFolder, patch, options).saved;
}

/**
 * {@link saveDelegationSettings} plus the revision before/after the write and
 * the per-field changes. With `options.expectedRevision` the write is a
 * compare-and-set: a different current revision throws `code: 'CONFLICT'`
 * (with `currentRevision`) and nothing is written. With `options.audit` an
 * audit entry (actor, source, old/new values, revisions) is stored in the same
 * atomic write when at least one field changed.
 *
 * @param {string} workspaceFolder
 * @param {Record<string, unknown>} patch
 * @param {{ dataDir?: string, expectedRevision?: string, audit?: { actor?: Record<string, unknown>, source?: string } }} [options]
 * @returns {{ saved: Record<string, any> | null, revision: string, previousRevision: string, changes: Record<string, { old: unknown, new: unknown }> }}
 */
export function saveDelegationSettingsWithRevision(workspaceFolder, patch, options = {}) {
  const key = normalizeDelegationWorkspaceKey(workspaceFolder);
  const fail = (message) => Object.assign(new Error(message), { code: 'VALIDATION' });
  if (!key) throw fail('workspaceFolder is required');
  const body = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  // Read, check and write without yielding: this is the serialization point.
  const doc = readDocument(options);
  const stored = doc.items[key];
  const previousRevision = revisionOfRecord(stored);
  if (options.expectedRevision !== undefined && String(options.expectedRevision) !== previousRevision) {
    throw Object.assign(
      new Error(`delegation settings changed since revision ${String(options.expectedRevision) || '(none)'}; current revision is ${previousRevision}. Read them again and retry.`),
      { code: 'CONFLICT', currentRevision: previousRevision },
    );
  }
  const before = normalizeDelegationSettingsRecord(stored);
  const next = { ...before };
  for (const [field, value] of Object.entries(body)) {
    const def = getDelegationSettingDef(field);
    if (!def) throw fail(`unknown delegation setting: ${field}`);
    if (def.scope !== 'workspace') throw fail(`${field} is a server-wide setting and cannot be saved per workspace`);
    if (value === null || value === '') {
      delete next[field];
      continue;
    }
    const parsed = def.parse(value);
    if (!parsed.ok) throw fail(`invalid value for ${field}`);
    next[field] = parsed.value;
  }
  /** @type {Record<string, { old: unknown, new: unknown }>} */
  const changes = {};
  for (const field of new Set([...Object.keys(before), ...Object.keys(next)])) {
    const oldValue = field in before ? before[field] : null;
    const newValue = field in next ? next[field] : null;
    if (stableJson(oldValue) !== stableJson(newValue)) changes[field] = { old: oldValue, new: newValue };
  }
  const now = new Date().toISOString();
  const record = { ...next, updatedAt: now, revision: recordCounter(stored) + 1 };
  const revision = revisionOfRecord(record);
  doc.items[key] = record;
  doc.updatedAt = now;
  if (options.audit && Object.keys(changes).length > 0) {
    const rows = Array.isArray(doc.audit[key]) ? doc.audit[key] : [];
    rows.push({
      at: now,
      actor: options.audit.actor && typeof options.audit.actor === 'object' ? { ...options.audit.actor } : { kind: 'unknown' },
      source: String(options.audit.source || ''),
      revisionBefore: previousRevision,
      revisionAfter: revision,
      changes,
    });
    doc.audit[key] = rows.slice(-DELEGATION_SETTINGS_AUDIT_LIMIT);
  }
  /** @type {Record<string, any>} */
  const out = { v: doc.v, updatedAt: doc.updatedAt, items: doc.items };
  if (Object.keys(doc.audit).length > 0) out.audit = doc.audit;
  writeJsonAtomic(settingsPath(options), out);
  clearDelegationEnvCache();
  return { saved: getDelegationSettings(workspaceFolder, options), revision, previousRevision, changes };
}
