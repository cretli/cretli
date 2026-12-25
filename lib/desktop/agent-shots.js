/**
 * Screenshot files of the desktop agent (stage 2).
 *
 * This is the one explicit exception to "frames never touch the disk": a harness can only look at an
 * image through a file path, so every agent screenshot is written as a JPEG with mode 0600 into a private
 * (0700) temporary directory that belongs to THIS Cretli instance (named after a hash of its data
 * directory, so two instances never share or sweep each other's files). A file is removed when its
 * consent ends, after `ttlMs` (one hour) at the latest, and at server start (`cleanupShotDir`), which
 * covers a crash that skipped the normal cleanup. Cleanup never follows symbolic links and only touches
 * files whose name this module generated.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { failure } from './service.js';

export const SHOT_TTL_MS = 60 * 60 * 1000;
/** Newest files kept per consent; older ones are removed as new ones arrive. */
export const SHOT_MAX_PER_CONSENT = 20;
const MAX_JPEG_BYTES = 12 * 1024 * 1024;
const FILE_NAME = /^shot-[a-f0-9]{24}\.jpg$/;

/**
 * Directory of this instance: `<tmp>/cretli-desktop-<hash of the real data directory>`.
 * @param {{ dataDir?: string, tmpDir?: string }} [options]
 */
export function instanceShotDir({ dataDir, tmpDir = os.tmpdir() } = {}) {
  let base = dataDir || '';
  if (!base) throw failure('desktop-failed', 500);
  try { base = fs.realpathSync(base); } catch { base = path.resolve(base); }
  return path.join(tmpDir, `cretli-desktop-${crypto.createHash('sha256').update(base).digest('hex').slice(0, 16)}`);
}

/**
 * Size of a baseline/progressive JPEG from its first SOF marker.
 * @param {Buffer} buffer
 * @returns {{ width: number, height: number } | null}
 */
export function jpegSize(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buffer.length) {
    if (buffer[i] !== 0xff) { i += 1; continue; }
    const marker = buffer[i + 1];
    if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const length = buffer.readUInt16BE(i + 2);
    if (length < 2) return null;
    // SOF0..SOF15 except DHT (C4), JPG (C8) and DAC (CC) carry the frame size.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const height = buffer.readUInt16BE(i + 5);
      const width = buffer.readUInt16BE(i + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    i += 2 + length;
  }
  return null;
}

/**
 * Removes the files this module created in `dir`. A missing directory, a symbolic link in place of the
 * directory and every entry that is not a plain file with a generated name are left alone.
 * @param {string} dir
 * @returns {number} files removed
 */
export function cleanupShotDir(dir) {
  let removed = 0;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return 0;
    for (const name of fs.readdirSync(dir)) {
      if (!FILE_NAME.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const entry = fs.lstatSync(file);
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        fs.unlinkSync(file);
        removed += 1;
      } catch { /* A racing delete is fine. */ }
    }
  } catch { /* No directory yet. */ }
  return removed;
}

/**
 * @param {{
 *   dir: string,
 *   now?: () => number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   ttlMs?: number,
 *   maxPerConsent?: number,
 * }} options
 */
export function createShotStore(options) {
  const { dir } = options;
  const now = options.now || Date.now;
  const setT = options.setTimeoutFn || setTimeout;
  const clearT = options.clearTimeoutFn || clearTimeout;
  const ttlMs = options.ttlMs ?? SHOT_TTL_MS;
  const maxPerConsent = options.maxPerConsent ?? SHOT_MAX_PER_CONSENT;
  /** @type {Map<string, { id: string, file: string, chatId: string, consentId: string, width: number, height: number, takenAt: number, timer: any }>} */
  const shots = new Map();

  function ensureDir() {
    let st = null;
    try { st = fs.lstatSync(dir); } catch { st = null; }
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw failure('desktop-shots-unsafe', 500);
    if (!st) fs.mkdirSync(dir, { mode: 0o700 });
    st = fs.lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) throw failure('desktop-shots-unsafe', 500);
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw failure('desktop-shots-unsafe', 500);
    if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  }

  function drop(shot) {
    clearT(shot.timer);
    shots.delete(shot.id);
    try { fs.unlinkSync(shot.file); } catch { /* Already gone. */ }
  }

  const api = {
    dir,
    /**
     * Writes one JPEG. The file is created exclusively (never through an existing file or link) with mode 0600.
     * @param {{ chatId: string, consentId: string, jpeg: Buffer }} input
     */
    save({ chatId, consentId, jpeg }) {
      if (!Buffer.isBuffer(jpeg) || !jpeg.length || jpeg.length > MAX_JPEG_BYTES) throw failure('capture-failed', 502);
      const size = jpegSize(jpeg);
      if (!size) throw failure('capture-failed', 502);
      ensureDir();
      const id = crypto.randomBytes(12).toString('hex');
      const file = path.join(dir, `shot-${id}.jpg`);
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      try {
        fs.fchmodSync(fd, 0o600);
        fs.writeSync(fd, jpeg);
      } catch (err) {
        fs.closeSync(fd);
        try { fs.unlinkSync(file); } catch { /* ignore */ }
        throw err;
      }
      fs.closeSync(fd);
      const shot = { id, file, chatId, consentId, width: size.width, height: size.height, takenAt: now(), timer: null };
      shot.timer = setT(() => drop(shot), ttlMs);
      shot.timer?.unref?.();
      shots.set(id, shot);
      const mine = [...shots.values()].filter((s) => s.consentId === consentId);
      for (const old of mine.slice(0, Math.max(0, mine.length - maxPerConsent))) drop(old);
      return { id, path: file, width: size.width, height: size.height };
    },
    /** @param {string} id */
    get(id) { return shots.get(String(id || '')) || null; },
    remove(id) { const shot = shots.get(String(id || '')); if (shot) drop(shot); },
    /** Every file of one consent (its end). */
    purgeConsent(consentId) { for (const shot of [...shots.values()]) if (shot.consentId === consentId) drop(shot); },
    purgeAll() { for (const shot of [...shots.values()]) drop(shot); },
    count: () => shots.size,
  };
  return api;
}
