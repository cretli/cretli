/**
 * Safety net for the E2E server's OpenCode instances.
 *
 * The Cretli server spawns OpenCode detached (its own process group) so that
 * closing an instance can kill its whole tree. When the E2E server dies without
 * running its shutdown (SIGKILL, crash), those instances are adopted by init and
 * keep running, and keep writing to `<checkout>/.tmp/e2e-home` even after the
 * checkout was removed.
 *
 * This module finds such orphans and stops them. A process qualifies only when
 * every condition holds:
 * - it runs as the current user (real UID),
 * - its command is `opencode serve` (the executable is named `opencode`),
 * - its HOME is an absolute path equal to the E2E home of this checkout,
 * - it is an orphan: its parent is init (PID 1) or no longer exists.
 * A live server's instances (parent alive) and other checkouts' instances are
 * never touched. The process start time is read before and after the checks
 * and again right before each signal, so a PID reused in between is skipped.
 * (Node has no pidfd, so a reuse inside that last microsecond window remains.)
 *
 * Linux only (reads /proc); elsewhere it finds nothing.
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_PROC_ROOT = '/proc';

/** @param {string} file */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Fields of /proc/<pid>/stat after the command name, which may itself contain
 * spaces and parentheses.
 *
 * @param {string} procRoot
 * @param {number} pid
 * @returns {{ ppid: number, startTime: string } | null}
 */
export function readProcStat(procRoot, pid) {
  const stat = readText(path.join(procRoot, String(pid), 'stat'));
  if (!stat) return null;
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  // rest[0] is the state; ppid is field 4 and starttime field 22 of the full line.
  const ppid = Number(rest[1]);
  const startTime = rest[19] || '';
  if (!Number.isInteger(ppid) || !startTime) return null;
  return { ppid, startTime };
}

/**
 * Real UID from /proc/<pid>/status, or null when unreadable.
 *
 * @param {string} procRoot
 * @param {number} pid
 */
export function readProcUid(procRoot, pid) {
  const status = readText(path.join(procRoot, String(pid), 'status'));
  const line = status?.split('\n').find((row) => row.startsWith('Uid:'));
  const uid = Number(line?.split(/\s+/)[1]);
  return Number.isInteger(uid) ? uid : null;
}

/**
 * @param {string} procRoot
 * @param {number} pid
 * @param {string} startTime
 */
function isSameProcess(procRoot, pid, startTime) {
  return readProcStat(procRoot, pid)?.startTime === startTime;
}

/**
 * @param {string[]} argv
 */
function isOpenCodeServe(argv) {
  if (!argv.length) return false;
  return path.basename(argv[0]) === 'opencode' && argv.slice(1).includes('serve');
}

/**
 * @param {{ homeDir: string, procRoot?: string, uid?: number }} input
 * @returns {Array<{ pid: number, startTime: string, argv: string[] }>}
 */
export function findOrphanedE2eOpenCode(input) {
  const procRoot = input.procRoot || DEFAULT_PROC_ROOT;
  if (!input.homeDir) return [];
  const homeDir = path.resolve(String(input.homeDir));
  const uid = input.uid ?? (typeof process.getuid === 'function' ? process.getuid() : null);
  if (uid === null) return [];
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  const found = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    // Identity first; every later read must still belong to this process.
    const before = readProcStat(procRoot, pid);
    if (!before) continue;
    if (readProcUid(procRoot, pid) !== uid) continue;
    const cmdline = readText(path.join(procRoot, entry, 'cmdline'));
    if (!cmdline) continue;
    const argv = cmdline.split('\0').filter(Boolean);
    if (!isOpenCodeServe(argv)) continue;
    const environ = readText(path.join(procRoot, entry, 'environ'));
    if (!environ) continue;
    const home = environ.split('\0').find((line) => line.startsWith('HOME='))?.slice(5) || '';
    // A relative HOME is relative to that process's cwd, not ours: never match it.
    if (!path.isAbsolute(home) || path.normalize(home).replace(/\/+$/, '') !== homeDir) continue;
    const stat = readProcStat(procRoot, pid);
    if (!stat || stat.startTime !== before.startTime) continue;
    const parentAlive = stat.ppid > 1 && fs.existsSync(path.join(procRoot, String(stat.ppid)));
    if (parentAlive) continue;
    found.push({ pid, startTime: stat.startTime, argv });
  }
  return found;
}

/**
 * Stop the orphans: SIGTERM, then SIGKILL for those still alive with the same
 * start time after `graceMs`.
 *
 * @param {{ homeDir: string, procRoot?: string, uid?: number, graceMs?: number, kill?: (pid: number, signal: string) => void, sleep?: (ms: number) => Promise<void>, log?: (line: string) => void }} input
 * @returns {Promise<{ found: number, terminated: number[], killed: number[] }>}
 */
export async function reapOrphanedE2eOpenCode(input) {
  const procRoot = input.procRoot || DEFAULT_PROC_ROOT;
  const kill = input.kill || ((pid, signal) => process.kill(pid, signal));
  const sleep = input.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const log = input.log || (() => {});
  const orphans = findOrphanedE2eOpenCode({ homeDir: input.homeDir, procRoot, uid: input.uid });
  const terminated = [];
  for (const orphan of orphans) {
    if (!isSameProcess(procRoot, orphan.pid, orphan.startTime)) continue;
    try {
      kill(orphan.pid, 'SIGTERM');
      terminated.push(orphan.pid);
    } catch {
      // Already gone.
    }
  }
  const killed = [];
  if (terminated.length) {
    await sleep(input.graceMs ?? 2000);
    for (const orphan of orphans) {
      if (!terminated.includes(orphan.pid) || !isSameProcess(procRoot, orphan.pid, orphan.startTime)) continue;
      try {
        kill(orphan.pid, 'SIGKILL');
        killed.push(orphan.pid);
      } catch {
        // Exited between the check and the signal.
      }
    }
    log(`[e2e] stopped ${terminated.length} orphaned OpenCode process(es) with HOME=${path.resolve(input.homeDir)}`);
  }
  return { found: orphans.length, terminated, killed };
}
