/**
 * Server audit state (`data/server-audit.json`, 0o600): the
 * `serverAudit.fromAddresses` setting, the audit key generations (public
 * data only: name, fingerprint, public key), the parameters of the installer
 * packages last generated per server identity and the bastions proven to
 * forward with the audit key (`audit-jump-ready`).
 *
 * Writes are atomic (temporary file + rename). A corrupt file is never
 * overwritten: every call fails with `serverAuditStorageUnavailable`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { ProjectStoreError } from '../projects/validate.js';

export const SERVER_AUDIT_FILE_NAME = 'server-audit.json';
const FILE_VERSION = 1;

/**
 * @typedef {{ name: string, generation: number, fingerprint: string, publicKey: string, createdAt: string }} AuditKeyRecord
 * @typedef {AuditKeyRecord & { retiredAt: string }} RetiredAuditKey
 * @typedef {{ paramsHash: string, generatedAt: string, params: any }} PackageRecord
 * @typedef {{
 *   version: number,
 *   settings: { fromAddresses: string[], enabled?: boolean },
 *   key: { current: AuditKeyRecord | null, previous: RetiredAuditKey[] },
 *   packages: Record<string, PackageRecord>,
 *   jumpReady: Record<string, { at: string, targetIdentity: string }>,
 * }} ServerAuditDocument
 */

function storageError() {
  return new ProjectStoreError('serverAuditStorageUnavailable', 503);
}

/** @returns {ServerAuditDocument} */
function emptyDoc() {
  return { version: FILE_VERSION, settings: { fromAddresses: [], enabled: false }, key: { current: null, previous: [] }, packages: {}, jumpReady: {} };
}

/**
 * @param {{ dataDir?: string }} [opts]
 */
export function createServerAuditStore({ dataDir } = {}) {
  const file = path.join(dataDir || resolveDataPath(), SERVER_AUDIT_FILE_NAME);

  /** @returns {ServerAuditDocument} */
  function read() {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (/** @type {any} */ (err)?.code === 'ENOENT') return emptyDoc();
      throw storageError();
    }
    let doc;
    try { doc = JSON.parse(raw); } catch { throw storageError(); }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw storageError();
    const base = emptyDoc();
    return {
      version: FILE_VERSION,
      settings: { enabled: doc.settings?.enabled === true, fromAddresses: Array.isArray(doc.settings?.fromAddresses) ? doc.settings.fromAddresses.map(String) : [] },
      key: {
        current: doc.key?.current && typeof doc.key.current === 'object' ? doc.key.current : null,
        previous: Array.isArray(doc.key?.previous) ? doc.key.previous : [],
      },
      packages: doc.packages && typeof doc.packages === 'object' && !Array.isArray(doc.packages) ? doc.packages : base.packages,
      jumpReady: doc.jumpReady && typeof doc.jumpReady === 'object' && !Array.isArray(doc.jumpReady) ? doc.jumpReady : base.jumpReady,
    };
  }

  /** @param {ServerAuditDocument} doc */
  function write(doc) {
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(temporary, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      fs.renameSync(temporary, file);
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* The temporary file may not have been created. */ }
      throw storageError();
    }
  }

  return {
    file,
    read,
    /**
     * Read, change and write the document in one step.
     * @template T
     * @param {(doc: ServerAuditDocument) => T} change
     * @returns {T}
     */
    update(change) {
      const doc = read();
      const out = change(doc);
      write(doc);
      return out;
    },
  };
}
