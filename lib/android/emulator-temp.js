/**
 * Private temp directory of one emulator launch. A crashed emulator leaves its
 * multi-GB qcow2 overlays there, so the directory goes away once the launcher and
 * every helper in its process group (QEMU, netsimd) are gone. An owner file proves
 * that Cretli created the directory and lets a later start remove the directories
 * of emulators that ended while the server was down.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emulatorStorageRoot } from './emulator-storage.js';
import { quarantineEntry } from '../temp-files/quarantine.js';
import { classifyTempName, EMULATOR_OWNER_FILE, EMULATOR_TEMP_PREFIX, readEmulatorOwner } from '../temp-files/temp-scan.js';

const GROUP_POLL_MS = 1000;
/** Longer-lived helpers are left to the next emulator start or the temp-files cleanup. */
const GROUP_WAIT_MS = 5 * 60 * 1000;

/** @returns {string | null} null keeps the emulator's default temp directory */
export function createEmulatorTempDir(fsModule = fs, platform = process.platform, home = os.homedir()) {
  if (platform !== 'linux') return null;
  if (!fsModule.mkdtempSync) return null;
  return fsModule.mkdtempSync(path.join(emulatorStorageRoot(home, fsModule), EMULATOR_TEMP_PREFIX));
}

/** @param {string} dir @param {{ pid: number, startTicks: string | null }} owner */
export function writeEmulatorTempOwner(dir, owner) {
  try {
    const { ino, dev } = fs.lstatSync(dir);
    fs.writeFileSync(path.join(dir, EMULATOR_OWNER_FILE), JSON.stringify({ ...owner, ino, dev }), { mode: 0o600, flag: 'wx' });
  } catch { /* without it the directory is only removed on exit */ }
}

/** True while any process of the group led by `pid` exists; unknown counts as alive. */
export function processGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return true;
  try { process.kill(-pid, 0); return true; } catch (error) { return /** @type {any} */ (error)?.code !== 'ESRCH'; }
}

/**
 * Removes `dir` as soon as the process group is gone.
 *
 * @param {string} dir
 * @param {{ isAlive: () => boolean, remove?: (dir: string) => void, pollMs?: number, waitMs?: number }} options
 */
export function removeEmulatorTempDirWhenIdle(dir, { isAlive, remove = (target) => fs.rm(target, { recursive: true, force: true }, () => {}), pollMs = GROUP_POLL_MS, waitMs = GROUP_WAIT_MS }) {
  const deadline = Date.now() + waitMs;
  const attempt = () => {
    if (!isAlive()) { remove(dir); return; }
    if (Date.now() < deadline) setTimeout(attempt, pollMs).unref();
  };
  attempt();
}

/**
 * Removes directories whose recorded emulator has ended. A directory without a
 * valid owner file, of another user, or behind a symlink is left alone.
 *
 * @param {{ inspectProcess: (pid: number) => { startTicks?: string } | null, root?: string, isGroupAlive?: typeof processGroupAlive, uid?: number }} options
 * @returns {Promise<string[]>} removed directories
 */
export async function removeOrphanEmulatorTempDirs({ inspectProcess, root = os.tmpdir(), isGroupAlive = processGroupAlive, uid = process.getuid?.() ?? -1 }) {
  const removed = [];
  let names = [];
  let parent;
  try {
    parent = await fs.promises.lstat(root);
    names = await fs.promises.readdir(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(EMULATOR_TEMP_PREFIX) || classifyTempName(name) !== 'emulator') continue;
    const dir = path.join(root, name);
    try {
      const st = await fs.promises.lstat(dir);
      if (!st.isDirectory() || st.uid !== uid) continue;
      const owner = readEmulatorOwner(dir, st);
      if (!owner) continue;
      const hasEnded = () => {
        const current = inspectProcess(owner.pid);
        if (current && (!owner.startTicks || String(current.startTicks) === owner.startTicks)) return false;
        return !isGroupAlive(owner.pid);
      };
      if (!hasEnded()) continue;
      const verifyMoved = (moved) => {
        const now = readEmulatorOwner(moved, st);
        return now?.pid === owner.pid && now.startTicks === owner.startTicks && hasEnded();
      };
      const held = quarantineEntry({ target: dir, entry: st, parent, verifyMoved });
      if (!held) continue;
      try {
        await fs.promises.rm(held.path, { recursive: true, force: true });
      } catch (error) {
        held.restore();
        throw error;
      }
      held.done();
      removed.push(dir);
    } catch {
      // Not ours, half-created, or removed meanwhile.
    }
  }
  return removed;
}
