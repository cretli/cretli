/**
 * WSL2 `/mnt/c` drvfs/9p mount health check and automatic recovery for Claude Code.
 *
 * On WSL2, the Plan9 `/mnt/c` mount can drop into a stale `EIO` state (for
 * example after Windows sleep/resume) while the distro itself keeps running.
 * Claude Code checks `/mnt/c/Program Files/ClaudeCode/managed-settings.json`
 * on startup and fails closed on `EIO` (unlike `ENOENT`). A lazy unmount and
 * remount restores `/mnt/c` immediately without restarting WSL.
 */
import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const WSL_WINDOWS_MOUNT_PATH = '/mnt/c';
export const WSL_WINDOWS_MOUNT_SOURCE = 'C:';
const REMOUNT_COMMAND_TIMEOUT_MS = 5_000;
const FAILURE_COOLDOWN_MS = 15_000;

export const CLAUDE_WSL_MOUNT_EIO_RE =
  /EIO:\s*i\/o error,\s*stat\s*['"]?\/mnt\/c\/|\/mnt\/c\/[^\n]*managed-settings\.json[^\n]*EIO/i;

export const CLAUDE_WSL_MOUNT_HINT =
  'WSL /mnt/c mount returned EIO (stale drvfs/9p session). Remount without restarting WSL: sudo umount -l /mnt/c && sudo mount -t drvfs C: /mnt/c';

export interface WslMountRecoveryResult {
  ok: boolean;
  repaired: boolean;
  reason: 'not_wsl' | 'healthy' | 'not_eio' | 'repaired' | 'cooldown' | 'remount_failed';
  error?: string;
}

export interface WslMountDeps {
  platform?: NodeJS.Platform;
  release?: string;
  env?: NodeJS.ProcessEnv;
  stat?: (target: string) => Promise<unknown>;
  readFile?: (target: string, encoding: BufferEncoding) => Promise<string>;
  execFile?: (
    file: string,
    args: string[],
    options: { timeout: number },
  ) => Promise<{ stdout?: string; stderr?: string }>;
  getuid?: () => number;
  getgid?: () => number;
  now?: () => number;
  log?: {
    info?: (msg: string) => void;
    warn?: (msg: string) => void;
  };
}

let inFlightRecovery: Promise<WslMountRecoveryResult> | null = null;
let lastFailedAt = 0;

/** Test helper to clear module-level cooldown and in-flight state. */
export function resetWslMountRecoveryStateForTests(): void {
  inFlightRecovery = null;
  lastFailedAt = 0;
}

/** True when running inside WSL on Linux. */
export function isWslEnvironment(
  deps: Pick<WslMountDeps, 'platform' | 'release' | 'env'> = {},
): boolean {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return false;
  const env = deps.env ?? process.env;
  if (env?.WSL_DISTRO_NAME) return true;
  const release = deps.release ?? os.release();
  return /microsoft/i.test(release);
}

/** True when the error message or stderr tail shows an EIO failure on `/mnt/c`. */
export function isClaudeWslMountEioError(
  message: unknown,
  stderrTail: unknown[] = [],
): boolean {
  if (CLAUDE_WSL_MOUNT_EIO_RE.test(String(message || ''))) return true;
  return Array.isArray(stderrTail)
    && stderrTail.some((line) => CLAUDE_WSL_MOUNT_EIO_RE.test(String(line || '')));
}

/** Appends the WSL remount hint when stderr or the error shows a `/mnt/c` EIO failure. */
export function withClaudeWslMountHint(
  message: string,
  stderrTail: string[] = [],
): string {
  const text = String(message || '');
  if (!text || text.includes(CLAUDE_WSL_MOUNT_HINT)) return text;
  if (!isClaudeWslMountEioError(text, stderrTail)) return text;
  return `${text} (${CLAUDE_WSL_MOUNT_HINT})`;
}

/**
 * Extracts `uid` and `gid` for `/mnt/c` from `/proc/mounts` (falling back to
 * the current process ids) and builds safe `drvfs` mount options.
 */
export async function buildDrvfsMountOptions(
  deps: Pick<WslMountDeps, 'readFile' | 'getuid' | 'getgid'> = {},
): Promise<string> {
  const readFile = deps.readFile ?? ((p, enc) => fs.readFile(p, enc));
  let uid: number | null = null;
  let gid: number | null = null;

  try {
    const mounts = await readFile('/proc/mounts', 'utf8');
    const line = mounts
      .split('\n')
      .find((entry) => entry.split(' ')[1] === WSL_WINDOWS_MOUNT_PATH);
    if (line) {
      const optsField = line.split(' ')[3] || '';
      const uidMatch = /(?:^|[,;])uid=(\d+)(?:$|[,;])/.exec(optsField);
      const gidMatch = /(?:^|[,;])gid=(\d+)(?:$|[,;])/.exec(optsField);
      if (uidMatch) uid = Number(uidMatch[1]);
      if (gidMatch) gid = Number(gidMatch[1]);
    }
  } catch {
    // Fall back to the current process uid/gid when `/proc/mounts` cannot be read.
  }

  if (uid === null) {
    const fn = deps.getuid ?? (typeof process.getuid === 'function' ? () => process.getuid!() : null);
    if (fn) uid = fn();
  }
  if (gid === null) {
    const fn = deps.getgid ?? (typeof process.getgid === 'function' ? () => process.getgid!() : null);
    if (fn) gid = fn();
  }

  const opts: string[] = [];
  if (Number.isInteger(uid) && (uid as number) >= 0) opts.push(`uid=${uid}`);
  if (Number.isInteger(gid) && (gid as number) >= 0) opts.push(`gid=${gid}`);
  opts.push('noatime');
  return opts.join(',');
}

function getErrnoCode(err: unknown): string {
  if (!err || typeof err !== 'object') return '';
  return String((err as { code?: unknown }).code || '');
}

function isSudoAuthOrMissingError(err: unknown): boolean {
  const code = getErrnoCode(err);
  if (code === 'ENOENT' || code === 'EACCES') return true;
  const text = `${(err as { message?: string })?.message || ''} ${(err as { stderr?: string })?.stderr || ''}`;
  return /password is required|a password is required|not in the sudoers|permission denied|not permitted/i.test(text);
}

function isNotMountedError(err: unknown): boolean {
  const text = `${(err as { message?: string })?.message || ''} ${(err as { stderr?: string })?.stderr || ''}`;
  return /not mounted|no mount point specified/i.test(text);
}

async function performRecovery(
  opts: { force?: boolean; deps?: WslMountDeps },
): Promise<WslMountRecoveryResult> {
  const deps = opts.deps || {};
  const stat = deps.stat ?? ((target) => fs.stat(target));
  const execFile = deps.execFile ?? ((file, args, options) => execFileAsync(file, args, options));
  const now = deps.now ?? (() => Date.now());
  const log = deps.log ?? console;

  if (!opts.force && lastFailedAt > 0 && now() - lastFailedAt < FAILURE_COOLDOWN_MS) {
    return { ok: false, repaired: false, reason: 'cooldown' };
  }

  try {
    const mountOpts = await buildDrvfsMountOptions(deps);
    try {
      await execFile('sudo', ['-n', 'umount', '-l', WSL_WINDOWS_MOUNT_PATH], {
        timeout: REMOUNT_COMMAND_TIMEOUT_MS,
      });
    } catch (umountErr) {
      // Proceed to mount only when `/mnt/c` was already unmounted; fail fast on sudo/auth errors.
      if (isSudoAuthOrMissingError(umountErr) || !isNotMountedError(umountErr)) {
        throw umountErr;
      }
    }

    await execFile(
      'sudo',
      ['-n', 'mount', '-t', 'drvfs', WSL_WINDOWS_MOUNT_SOURCE, WSL_WINDOWS_MOUNT_PATH, '-o', mountOpts],
      { timeout: REMOUNT_COMMAND_TIMEOUT_MS },
    );

    // Verify that `/mnt/c` is actually readable again.
    await stat(WSL_WINDOWS_MOUNT_PATH);
    lastFailedAt = 0;
    log.info?.(`[${new Date().toISOString()}] [claude] Recovered stale WSL ${WSL_WINDOWS_MOUNT_PATH} mount (EIO -> healthy).`);
    return { ok: true, repaired: true, reason: 'repaired' };
  } catch (err) {
    lastFailedAt = now();
    const message = (err as { stderr?: string; message?: string })?.stderr?.trim()
      || (err as { message?: string })?.message
      || String(err);
    log.warn?.(`[${new Date().toISOString()}] [claude] Failed to auto-recover stale WSL ${WSL_WINDOWS_MOUNT_PATH} mount: ${message}`);
    return { ok: false, repaired: false, reason: 'remount_failed', error: message };
  }
}

/**
 * Ensures `/mnt/c` is not in a stale `EIO` state on WSL2 before Claude Code runs.
 * Concurrent callers share a single in-flight recovery attempt. Never throws.
 */
export async function ensureWslWindowsMountHealthy(
  options: { force?: boolean; deps?: WslMountDeps } = {},
): Promise<WslMountRecoveryResult> {
  const deps = options.deps || {};
  if (!isWslEnvironment(deps)) {
    return { ok: true, repaired: false, reason: 'not_wsl' };
  }

  const stat = deps.stat ?? ((target) => fs.stat(target));
  try {
    await stat(WSL_WINDOWS_MOUNT_PATH);
    return { ok: true, repaired: false, reason: 'healthy' };
  } catch (err) {
    if (getErrnoCode(err) !== 'EIO') {
      return { ok: true, repaired: false, reason: 'not_eio' };
    }
  }

  if (inFlightRecovery) return inFlightRecovery;
  const promise = performRecovery(options).finally(() => {
    if (inFlightRecovery === promise) inFlightRecovery = null;
  });
  inFlightRecovery = promise;
  return promise;
}
