/**
 * Race-free removal of a directory entry that was inspected earlier. The entry is
 * first renamed into a private directory, where nobody can swap it by name any
 * more, then checked against the inspected inode, and only then deleted. A
 * different entry is put back. Linux only: names are resolved through an open
 * handle of the parent directory in /proc/self/fd.
 */
import fs from 'node:fs';
import path from 'node:path';

/** temp-scan.js treats this name as a known leftover, so a removal cut short by a crash is finished later. */
const QUARANTINE_PREFIX = '.cretli-trash-';
export const QUARANTINE_RE = /^\.cretli-trash-[A-Za-z0-9]{6}$/;
/** An entry that could not go back to its name. Unknown to temp-scan.js, so it is never removed. */
const KEPT_PREFIX = '.cretli-kept-';

/**
 * @typedef {{ ino: number, dev: number }} FileIdentity
 * @param {FileIdentity} a
 * @param {FileIdentity} b
 */
export function isSameFile(a, b) {
  return a.ino === b.ino && a.dev === b.dev;
}

/** The name records which entry was meant to be moved, so it can be verified after a crash. */
function entryName(entry) {
  return `entry-${entry.dev}-${entry.ino}`;
}

/**
 * True when a leftover quarantine directory holds nothing but the entry it was made for.
 * A crash right after the move may have left a different entry there, which must stay.
 *
 * @param {string} trash
 */
export function isVerifiedQuarantine(trash) {
  try {
    return fs.readdirSync(trash).every((name) => name === entryName(fs.lstatSync(path.join(trash, name))));
  } catch {
    return false;
  }
}

/**
 * `isRemovable` runs before the move and `verifyMoved` after it, on the new path.
 *
 * @param {{ target: string, entry: FileIdentity, parent: FileIdentity, isRemovable?: (st: import('node:fs').Stats) => boolean, verifyMoved?: (moved: string) => boolean }} item
 * @returns {{ path: string, restore: () => void, done: () => void } | null} null when the entry is no longer the inspected one
 */
export function quarantineEntry({ target, entry, parent, isRemovable = () => true, verifyMoved = () => true }) {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW } = fs.constants;
  const handle = fs.openSync(path.dirname(target), O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  let trash = '';
  /** @type {(() => void) | null} */
  let undo = null;
  try {
    if (!isSameFile(fs.fstatSync(handle), parent)) return null;
    const base = `/proc/self/fd/${handle}`;
    const source = path.join(base, path.basename(target));
    const before = fs.lstatSync(source);
    if (!isSameFile(before, entry) || !isRemovable(before)) return null;
    // The real path is needed after the handle is closed.
    const trashName = path.basename(fs.mkdtempSync(path.join(base, QUARANTINE_PREFIX)));
    trash = path.join(path.dirname(target), trashName);
    const heldName = entryName(entry);
    const moved = path.join(trash, heldName);
    fs.renameSync(source, path.join(base, trashName, heldName));
    const restore = () => {
      // Never overwrite something that took the old name meanwhile.
      if (fs.existsSync(target)) {
        fs.renameSync(trash, path.join(path.dirname(trash), trashName.replace(QUARANTINE_PREFIX, KEPT_PREFIX)));
        return;
      }
      fs.renameSync(moved, target);
      fs.rmdirSync(trash);
    };
    undo = restore;
    const after = fs.lstatSync(moved);
    if (!isSameFile(after, entry) || after.mtimeMs !== before.mtimeMs || !verifyMoved(moved)) {
      undo = null;
      restore();
      return null;
    }
    return { path: moved, restore, done: () => fs.rmdirSync(trash) };
  } catch (error) {
    if (trash) try { if (undo) undo(); else fs.rmdirSync(trash); } catch { /* not empty or gone */ }
    throw error;
  } finally {
    fs.closeSync(handle);
  }
}
