/**
 * Scan and cleanup of the system temp directory. Synchronous on purpose: it runs
 * in a worker thread (see temp-files-job.js), never on the server's main thread.
 *
 * An entry is removable only when every rule holds: its name matches a known
 * Cretli, Robolectric or emulator pattern, it belongs to the server user, nothing
 * in its tree changed within `minAgeMs`, no process uses a path inside it, and it
 * is neither a symlink nor on another filesystem. Emulator directories also need
 * the owner file Cretli wrote into them. Anything else is only reported.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSameFile, isVerifiedQuarantine, QUARANTINE_RE, quarantineEntry } from './quarantine.js';

export const TEMP_MIN_AGE_MS = 6 * 60 * 60 * 1000;
/** Prefix of the private temp directory of one emulator launch. */
export const EMULATOR_TEMP_PREFIX = 'cretli-emulator-';
/** Written by lib/android/emulator-temp.js into each of those directories. */
export const EMULATOR_OWNER_FILE = '.cretli-owner.json';
const EMULATOR_TEMP_RE = new RegExp(`^${EMULATOR_TEMP_PREFIX}([A-Za-z0-9]{6})$`);
/**
 * Owner record of an emulator directory, or null when Cretli did not write it for
 * exactly this directory (a copied or made-up file does not know the inode).
 *
 * @param {string} dir
 * @param {{ ino: number, dev: number }} st lstat of `dir`
 * @returns {{ pid: number, startTicks: string | null } | null}
 */
export function readEmulatorOwner(dir, st) {
  try {
    const file = path.join(dir, EMULATOR_OWNER_FILE);
    if (!fs.lstatSync(file).isFile()) return null;
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isSameFile(owner, st) || !Number.isInteger(owner.pid) || owner.pid <= 1) return null;
    if (owner.startTicks !== null && !/^\d+$/.test(String(owner.startTicks))) return null;
    return { pid: owner.pid, startTicks: owner.startTicks === null ? null : String(owner.startTicks) };
  } catch {
    return null;
  }
}

/** Walk limit per entry; a larger tree is reported as truncated and never removed. */
const MAX_TREE_ENTRIES = 300_000;
const MAX_GROUPS = 12;

/** Name families that Cretli and its tests pass to mkdtemp (the six random characters follow). */
const MKDTEMP_FAMILIES = [
  'cretli', 'cr', 'chats', 'ww', 'wwatch', 'wakeups', 'android-mcp-reg', 'android-remove', 'emu-registry',
  'mcp-todo', 'mcp-bridge-todo', 'mcp-verify-wt', 'todo-move', 'todo-repo-ref', 'billing-view', 'billing-acct',
  'ctx-telemetry', 'usage-profile-scope', 'acc-pick', 'job-queue-wiring', 'ulp', 'cx', 'cxc', 'cl-subs', 'resv',
];
const MKDTEMP_RE = new RegExp(`^(?:${MKDTEMP_FAMILIES.join('|')})-(?:[A-Za-z0-9_.-]*[-_.])?([A-Za-z0-9]{6})$`);
// Characters that end a path in readUsedTempPaths must not occur in a removable name.
const ROBOLECTRIC_RE = /^robolectric-[^\s"':,;]*\d{6,}$/;
const EMULATOR_LEFTOVER_RE = /^emulator-[A-Za-z0-9]{6}(?:\.qcow2)?$/;

/**
 * Family of a removable entry, or null for an unknown name. A random suffix must
 * contain a digit or a capital letter, so `cretli-report` is not taken for one.
 *
 * @param {string} name
 * @param {{ inEmulatorDir?: boolean }} [options]
 * @returns {'cretli' | 'robolectric' | 'emulator' | null}
 */
export function classifyTempName(name, options = {}) {
  if (QUARANTINE_RE.test(name)) return 'cretli';
  if (options.inEmulatorDir) return EMULATOR_LEFTOVER_RE.test(name) ? 'emulator' : null;
  const isRandom = (text) => Boolean(text) && /[A-Z0-9]/.test(text);
  if (name.startsWith(EMULATOR_TEMP_PREFIX)) return isRandom(EMULATOR_TEMP_RE.exec(name)?.[1]) ? 'emulator' : null;
  if (ROBOLECTRIC_RE.test(name)) return 'robolectric';
  return isRandom(MKDTEMP_RE.exec(name)?.[1]) ? 'cretli' : null;
}

/** Display name that folds per-run suffixes, so 50 runs of one test are one row. */
function groupLabel(name, kind) {
  if (kind === 'robolectric') return 'robolectric-*';
  if (kind === 'emulator') return 'emulator-*';
  return name.replace(/([-_.])(?=[A-Za-z0-9]*[A-Z0-9])[A-Za-z0-9]{6,}$/, '$1*').replace(/\d{6,}/g, '*').slice(0, 80);
}

/**
 * Allocated bytes and newest change of a tree. Symlinks are measured, never followed.
 *
 * @param {string} root
 * @param {import('node:fs').Stats} rootStat
 * @param {{ ignoreRootCtime?: boolean }} [options] a rename sets the ctime of the root itself
 */
function measureTree(root, rootStat, { ignoreRootCtime = false } = {}) {
  let bytes = 0;
  let newestMs = 0;
  let entries = 0;
  let complete = true;
  const add = (st) => {
    entries += 1;
    bytes += Number.isFinite(st.blocks) ? st.blocks * 512 : st.size;
    // ctime too: unpacking an archive sets an old mtime on a brand-new file.
    newestMs = Math.max(newestMs, st.mtimeMs, ignoreRootCtime && st === rootStat ? 0 : st.ctimeMs);
  };
  add(rootStat);
  const stack = rootStat.isDirectory() ? [root] : [];
  while (stack.length) {
    const dir = /** @type {string} */ (stack.pop());
    let names;
    try { names = fs.readdirSync(dir); } catch { complete = false; continue; }
    for (const name of names) {
      if (entries >= MAX_TREE_ENTRIES) return { bytes, newestMs, complete: false };
      const file = path.join(dir, name);
      try {
        const st = fs.lstatSync(file);
        if (st.dev !== rootStat.dev) { complete = false; continue; }
        add(st);
        if (st.isDirectory()) stack.push(file);
      } catch {
        // Something is changing the tree right now.
        complete = false;
      }
    }
  }
  return { bytes, newestMs, complete };
}

/**
 * Paths under `tempDir` that some process has open, mapped, as its working
 * directory or on its command line. Null when that cannot be determined: no procfs,
 * or a process of the server user hides its files. The exceptions are hardened services
 * (ssh-agent, the compositor) and containers of the system manager (php-fpm with the
 * same numeric uid), which are always present on some machines: they run in a control
 * group of their own, unlike anything started from Cretli, a terminal or an app.
 *
 * @param {string} tempDir
 * @param {string} [procDir]
 * @returns {Set<string> | null}
 */
export function readUsedTempPaths(tempDir, procDir = '/proc') {
  let pids;
  try { pids = fs.readdirSync(procDir).filter((name) => /^\d+$/.test(name)); } catch { return null; }
  if (!pids.length) return null;
  const prefix = tempDir.endsWith(path.sep) ? tempDir : tempDir + path.sep;
  const pattern = new RegExp(`${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\s\\0"':,;]+`, 'g');
  const uid = process.getuid?.() ?? -1;
  const readGroup = (pid) => { try { return fs.readFileSync(path.join(procDir, String(pid), 'cgroup'), 'utf8'); } catch { return null; } };
  const ownGroup = readGroup(process.pid);
  const isHiding = (pid, error) => {
    if (!['EACCES', 'EPERM'].includes(/** @type {any} */ (error)?.code)) return false;
    if (!isLiveProcessOf(path.join(procDir, pid), uid)) return false;
    const group = readGroup(pid);
    return group === null || group === ownGroup || !/(?:\.service|\/init\.scope|:\/system\.slice\/[^\n]*\.scope)\s*$/.test(group);
  };
  const used = new Set();
  const addText = (text) => { for (const match of text.matchAll(pattern)) used.add(match[0]); };
  for (const pid of pids) {
    const base = path.join(procDir, pid);
    for (const link of ['cwd', 'root', 'exe']) {
      try { addText(fs.readlinkSync(path.join(base, link))); } catch { /* gone or another user */ }
    }
    for (const file of ['cmdline', 'maps']) {
      try { addText(fs.readFileSync(path.join(base, file), 'utf8')); } catch (error) { if (isHiding(pid, error)) return null; }
    }
    let fds = [];
    try {
      fds = fs.readdirSync(path.join(base, 'fd'));
    } catch (error) {
      if (isHiding(pid, error)) return null;
    }
    for (const fd of fds) {
      try { addText(fs.readlinkSync(path.join(base, 'fd', fd))); } catch (error) { if (isHiding(pid, error)) return null; }
    }
  }
  return used;
}

/**
 * /proc entries of a hardened process belong to root, so the real user comes from `status`.
 * A zombie hides its files too, but it has closed them all unless another thread still runs.
 */
function isLiveProcessOf(base, uid) {
  try {
    const status = fs.readFileSync(path.join(base, 'status'), 'utf8');
    if (/^State:\s+Z/m.test(status) && /^Threads:\s+1$/m.test(status)) return false;
    return Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) === uid;
  } catch {
    return false;
  }
}

/**
 * @param {string} target
 * @param {Set<string>} used
 */
function isUsed(target, used) {
  if (used.has(target)) return true;
  for (const item of used) if (item.startsWith(target + path.sep)) return true;
  return false;
}

/**
 * Moves every candidate away first. After that no process can open one by its old name,
 * so a second look at the trees and at /proc is final: whatever was changed or opened
 * since the scan goes back, the rest is deleted.
 *
 * @param {{ target: string, bytes: number, entry: { ino: number, dev: number }, parent: { ino: number, dev: number } }[]} candidates
 * @param {{ dir: string, now: number, minAgeMs: number, readUsed: (dir: string) => Set<string> | null, removeTree: (target: string) => void, result: TempScanResult }} context
 */
function removeCandidates(candidates, { dir, now, minAgeMs, readUsed, removeTree, result }) {
  const isOld = (changedMs) => now - changedMs >= minAgeMs;
  const held = [];
  for (const item of candidates) {
    try {
      const moved = quarantineEntry({
        ...item,
        isRemovable: (st) => isOld(Math.max(st.mtimeMs, st.ctimeMs)),
        verifyMoved: (target) => {
          const tree = measureTree(target, fs.lstatSync(target), { ignoreRootCtime: true });
          return tree.complete && isOld(tree.newestMs);
        },
      });
      if (moved) held.push({ item, moved });
    } catch {
      result.failed += 1;
    }
  }
  if (!held.length) return;
  let used = null;
  try { used = readUsed(dir); } catch { /* unknown: everything goes back */ }
  if (!used) result.usageKnown = false;
  for (const { item, moved } of held) {
    try {
      if (!used || isUsed(item.target, used) || isUsed(moved.path, used)) { moved.restore(); continue; }
      try { removeTree(moved.path); } catch (error) { moved.restore(); throw error; }
      moved.done();
      result.removed += 1;
      result.freedBytes += item.bytes;
    } catch {
      result.failed += 1;
    }
  }
}

/**
 * @typedef {{ name: string, known: boolean, count: number, bytes: number }} TempGroup
 * @typedef {{
 *   at: string, dir: string, entries: number, bytes: number, knownBytes: number,
 *   groups: TempGroup[], dryRun: boolean, usageKnown: boolean,
 *   removable: number, removableBytes: number, removed: number, freedBytes: number, failed: number,
 * }} TempScanResult
 */

/**
 * @param {{
 *   dir?: string, remove?: boolean, now?: number, minAgeMs?: number, uid?: number, userName?: string,
 *   readUsed?: (dir: string) => Set<string> | null, removeTree?: (target: string) => void,
 * }} [options]
 * @returns {TempScanResult}
 */
export function scanTempFiles(options = {}) {
  const dir = fs.realpathSync(options.dir || os.tmpdir());
  const now = options.now ?? Date.now();
  const minAgeMs = options.minAgeMs ?? TEMP_MIN_AGE_MS;
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const userName = options.userName ?? os.userInfo().username;
  const readUsed = options.readUsed || readUsedTempPaths;
  const removeTree = options.removeTree || ((target) => fs.rmSync(target, { recursive: true, force: true }));
  const emulatorDir = `android-${userName}`;
  /** @type {Map<string, TempGroup>} */
  const groups = new Map();
  const candidates = [];
  const result = {
    at: new Date(now).toISOString(), dir, entries: 0, bytes: 0, knownBytes: 0, groups: /** @type {TempGroup[]} */ ([]),
    dryRun: options.remove !== true, usageKnown: true,
    removable: 0, removableBytes: 0, removed: 0, freedBytes: 0, failed: 0,
  };

  const dirStat = fs.lstatSync(dir);

  const inspect = (target, name, inEmulatorDir, parentStat) => {
    let st;
    try { st = fs.lstatSync(target); } catch { return; }
    const kind = classifyTempName(name, { inEmulatorDir });
    const tree = measureTree(target, st);
    result.entries += 1;
    result.bytes += tree.bytes;
    if (kind) result.knownBytes += tree.bytes;
    const label = groupLabel(name, kind);
    const group = groups.get(label) || { name: label, known: Boolean(kind), count: 0, bytes: 0 };
    group.count += 1;
    group.bytes += tree.bytes;
    groups.set(label, group);
    const eligible = kind && st.uid === uid && (st.isDirectory() || st.isFile())
      && tree.complete && now - tree.newestMs >= minAgeMs
      && (!QUARANTINE_RE.test(name) || isVerifiedQuarantine(target))
      && (!name.startsWith(EMULATOR_TEMP_PREFIX) || readEmulatorOwner(target, st) !== null);
    if (eligible) candidates.push({ target, bytes: tree.bytes, entry: { ino: st.ino, dev: st.dev }, parent: { ino: parentStat.ino, dev: parentStat.dev } });
  };

  for (const name of fs.readdirSync(dir)) {
    const target = path.join(dir, name);
    let shared = null;
    let sharedStat = dirStat;
    if (name === emulatorDir) {
      // Shared by every emulator of this user: look at its entries, never at the directory itself.
      try {
        const st = fs.lstatSync(target);
        if (st.isDirectory() && st.uid === uid) { sharedStat = st; shared = fs.readdirSync(target); }
      } catch { /* gone meanwhile */ }
    }
    if (shared) for (const child of shared) inspect(path.join(target, child), child, true, sharedStat);
    else inspect(target, name, false, dirStat);
  }

  if (candidates.length) {
    const used = readUsed(dir);
    result.usageKnown = used !== null;
    const unused = used ? candidates.filter((item) => !isUsed(item.target, used)) : [];
    result.removable = unused.length;
    result.removableBytes = unused.reduce((sum, item) => sum + item.bytes, 0);
    if (!result.dryRun) removeCandidates(unused, { dir, now, minAgeMs, readUsed, removeTree, result });
  }
  result.groups = [...groups.values()].sort((a, b) => b.bytes - a.bytes).slice(0, MAX_GROUPS);
  return result;
}
