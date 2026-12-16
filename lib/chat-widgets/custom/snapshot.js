/**
 * Approved snapshots of custom widget packages: `<dataDir>/chat-widgets/approved/<hash>/files/...`.
 *
 * After the human consented to a package hash, the server copies exactly the bytes that produced
 * that hash into a snapshot directory named by the hash and the widget frame is served ONLY from
 * there (lib/chat-widgets/app-proxy.js, static instances), never from the working directory. A
 * later edit of the workspace package is a new hash and needs a new consent; the snapshot of the
 * old hash keeps serving the instances bound to it.
 *
 * Every read re-hashes the snapshot and refuses it when the content no longer matches its name,
 * so a tampered or half-written snapshot is never served. Writing goes through a temporary
 * directory renamed into place.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CUSTOM_WIDGET_LIMITS, hashPackageFiles, isSafePackagePath, readPackageFiles } from './package.js';

export const APPROVED_SNAPSHOT_DIR = path.join('chat-widgets', 'approved');
const HASH_RE = /^[a-f0-9]{64}$/;
const MAX_CACHED = 32;

/**
 * @typedef {import('./package.js').PackageFile} PackageFile
 * @typedef {{ hash: string, files: Map<string, Buffer> }} WidgetSnapshot
 */

/**
 * @param {{ dataDir: string }} options
 */
export function createWidgetSnapshotStore({ dataDir }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new TypeError('Widget snapshot store needs dataDir');
  const root = path.join(path.resolve(dataDir), APPROVED_SNAPSHOT_DIR);
  /** @type {Map<string, WidgetSnapshot>} verified snapshots, most recently used last */
  const cache = new Map();

  /** @param {string} hash */
  const dirOf = (hash) => path.join(root, hash);

  function ensureRoot() {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Object.assign(new Error('Widget snapshot directory is unsafe'), { code: 'snapshot_dir_unsafe' });
  }

  /** @param {WidgetSnapshot} snapshot */
  function remember(snapshot) {
    cache.delete(snapshot.hash);
    cache.set(snapshot.hash, snapshot);
    while (cache.size > MAX_CACHED) cache.delete(/** @type {string} */ (cache.keys().next().value));
  }

  /**
   * Reads and verifies the snapshot of `hash`, or null when it is missing or does not match.
   * @param {string} hash
   * @returns {WidgetSnapshot | null}
   */
  function read(hash) {
    if (!HASH_RE.test(String(hash || ''))) return null;
    const cached = cache.get(hash);
    if (cached) { remember(cached); return cached; }
    const filesDir = path.join(dirOf(hash), 'files');
    try {
      for (const dir of [root, dirOf(hash), filesDir]) {
        const stat = fs.lstatSync(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
      }
    } catch {
      return null;
    }
    // The data dir itself may sit under a symlinked path; the snapshot directories were checked above.
    let realFilesDir = '';
    try { realFilesDir = fs.realpathSync(filesDir); } catch { return null; }
    const loaded = readPackageFiles(realFilesDir);
    if (loaded.errors.length || hashPackageFiles(loaded.files) !== hash) return null;
    const snapshot = { hash, files: new Map(loaded.files.map((file) => [file.path, file.bytes])) };
    remember(snapshot);
    return snapshot;
  }

  /**
   * Writes the snapshot of `files`, which must hash to `hash`. An existing valid snapshot is kept.
   * @param {string} hash
   * @param {PackageFile[]} files
   * @returns {WidgetSnapshot}
   */
  function write(hash, files) {
    if (!HASH_RE.test(String(hash || ''))) throw Object.assign(new Error('Invalid snapshot hash'), { code: 'invalid_snapshot_hash' });
    if (hashPackageFiles(files) !== hash) throw Object.assign(new Error('Snapshot content does not match its hash'), { code: 'snapshot_hash_mismatch' });
    if (files.length > CUSTOM_WIDGET_LIMITS.maxFiles || files.some((file) => !isSafePackagePath(file.path))) {
      throw Object.assign(new Error('Invalid snapshot file list'), { code: 'invalid_snapshot_files' });
    }
    const existing = read(hash);
    if (existing) return existing;
    ensureRoot();
    const final = dirOf(hash);
    // A stale or tampered directory under this name is moved aside, never merged into.
    try {
      fs.lstatSync(final);
      fs.renameSync(final, path.join(root, `.stale-${hash}-${randomBytes(6).toString('hex')}`));
    } catch { /* No previous directory. */ }
    const temp = path.join(root, `.tmp-${hash}-${randomBytes(8).toString('hex')}`);
    const filesDir = path.join(temp, 'files');
    fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
    try {
      for (const file of files) {
        const target = path.join(filesDir, ...file.path.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        const fd = fs.openSync(target, 'wx', 0o600);
        try { fs.writeFileSync(fd, file.bytes); } finally { fs.closeSync(fd); }
      }
      fs.renameSync(temp, final);
    } catch (error) {
      fs.rmSync(temp, { recursive: true, force: true });
      // A concurrent writer of the same hash may have won the rename: its snapshot is as good.
      const winner = read(hash);
      if (winner) return winner;
      throw error;
    }
    const snapshot = read(hash);
    if (!snapshot) throw Object.assign(new Error('Snapshot could not be verified'), { code: 'snapshot_unverified' });
    return snapshot;
  }

  return Object.freeze({ root, read, write, has: (/** @type {string} */ hash) => Boolean(read(hash)) });
}
