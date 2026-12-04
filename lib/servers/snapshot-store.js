/**
 * Server snapshots: `data/server-snapshots/<hostId>/<ISO>.json`.
 *
 * Every directory is 0o700 and every file 0o600: a snapshot is a vulnerability
 * map of the server (accounts, keys, open ports, pending security updates).
 * The ISO time in the file name uses `-` instead of `:` so the name is valid
 * on every filesystem. The newest `keep` (60) records per host are kept.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { ID_RE, ProjectStoreError } from '../projects/validate.js';

export const SNAPSHOTS_DIR_NAME = 'server-snapshots';
export const SNAPSHOT_RETENTION = 60;
const FILE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)(?:-(\d+))?\.json$/;

/** @param {string} iso */
function fileStem(iso) {
  return iso.replace(/:/g, '-');
}

/** @param {string} name - file name matched by FILE_RE */
function isoOf(name) {
  const m = FILE_RE.exec(name);
  if (!m) return '';
  return m[1].replace(/T(\d{2})-(\d{2})-(\d{2})/, 'T$1:$2:$3');
}

function storageError() {
  return new ProjectStoreError('serverSnapshotStorageUnavailable', 503);
}

/**
 * @param {string} dir
 */
function ensurePrivateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

/**
 * @param {{ dataDir?: string, keep?: number }} [opts]
 */
export function createSnapshotStore({ dataDir, keep = SNAPSHOT_RETENTION } = {}) {
  const root = path.join(dataDir || resolveDataPath(), SNAPSHOTS_DIR_NAME);

  /** @param {unknown} hostId */
  function hostDir(hostId) {
    if (typeof hostId !== 'string' || !ID_RE.test(hostId)) throw new ProjectStoreError('sshHostUnknown', 404, 'hostId');
    return path.join(root, hostId);
  }

  /**
   * File names of one host, oldest first.
   * @param {string} hostId
   */
  function names(hostId) {
    let entries = [];
    try { entries = fs.readdirSync(hostDir(hostId)); } catch (err) {
      if (/** @type {any} */ (err)?.code === 'ENOENT') return [];
      if (err instanceof ProjectStoreError) throw err;
      throw storageError();
    }
    return entries.filter((n) => FILE_RE.test(n)).sort();
  }

  return {
    root,
    /**
     * Store one record and prune the host to the newest `keep` records.
     * @param {string} hostId
     * @param {{ at: string } & Record<string, any>} record
     * @returns {{ at: string, file: string }}
     */
    save(hostId, record) {
      const dir = hostDir(hostId);
      const at = new Date(record.at).toISOString();
      try {
        ensurePrivateDir(path.dirname(dir));
        ensurePrivateDir(dir);
        let name = `${fileStem(at)}.json`;
        for (let n = 1; fs.existsSync(path.join(dir, name)); n += 1) name = `${fileStem(at)}-${n}.json`;
        const file = path.join(dir, name);
        const temporary = path.join(dir, `.${randomUUID()}.tmp`);
        try {
          fs.writeFileSync(temporary, `${JSON.stringify({ ...record, at })}\n`, { mode: 0o600, flag: 'wx' });
          fs.chmodSync(temporary, 0o600);
          fs.renameSync(temporary, file);
        } catch (err) {
          try { fs.unlinkSync(temporary); } catch { /* May not exist. */ }
          throw err;
        }
        const all = names(hostId);
        for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.unlinkSync(path.join(dir, old));
        return { at, file };
      } catch (err) {
        if (err instanceof ProjectStoreError) throw err;
        throw storageError();
      }
    },
    /**
     * Records of one host, newest first (time and file name only).
     * @param {string} hostId
     */
    list(hostId) {
      return names(hostId).reverse().map((name) => ({ at: isoOf(name), name }));
    },
    /**
     * The newest record of a host, or null.
     * @param {string} hostId
     */
    latest(hostId) {
      const all = names(hostId);
      if (!all.length) return null;
      try {
        return JSON.parse(fs.readFileSync(path.join(hostDir(hostId), all[all.length - 1]), 'utf8'));
      } catch { throw storageError(); }
    },
    /**
     * Remove every record of a host (host deleted from the registry).
     * @param {string} hostId
     */
    removeHost(hostId) {
      fs.rmSync(hostDir(hostId), { recursive: true, force: true });
    },
  };
}
