/**
 * Installs, reinstalls or removes the Windows helper (cretli-netd) from the UI.
 *
 * Threat model: the endpoint never elevates by itself. It stages the repository
 * scripts in the Windows %TEMP% and asks Windows to run them with
 * `Start-Process -Verb RunAs`, which shows a UAC prompt on the Windows desktop.
 * Nothing happens without that click. The PowerShell command line is built here
 * from a fixed allow list; the client supplies only the action, never a path,
 * user or argument. See docs/apps-and-ports.md#windows-helper.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CLIENT_PATH, isWslHost, isWslInteropError, runProcess } from './netd-client.js';

export const INSTALL_ACTIONS = Object.freeze(['install', 'reinstall', 'uninstall']);
export const INSTALL_TIMEOUT_MS = 5 * 60_000;
/** Exit code Windows reports when the user declines the UAC prompt (ERROR_CANCELLED). */
export const UAC_CANCELLED_CODE = 1223;

const SCRIPT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'windows');
const STAGED_FILES = Object.freeze([
  'install-cretli-netd.ps1', 'cretli-netd.ps1', 'cretli-netctl.ps1', 'cretli-netd-common.ps1', 'cretli-netd-rule-spec.json',
]);
const INSTALLER = 'install-cretli-netd.ps1';
/** Written by the installer next to itself: the elevated window's output cannot be read from here. */
const INSTALL_ERROR_LOG = 'install-error.log';
/** Step-by-step progress written by the installer; the UI polls it while the elevated window runs. */
const INSTALL_PROGRESS_LOG = 'install-progress.log';
const PROGRESS_MAX_LINES = 30;
const ACTION_FLAGS = Object.freeze({ install: [], reinstall: ['-Reinstall'], uninstall: ['-Uninstall'] });

/**
 * Argument list of the elevated installer, from the action only. `stagingWin` is
 * a server-generated Windows path (random directory name), never client input.
 * @param {string} action
 * @param {string} stagingWin
 * @returns {string[]}
 */
export function buildInstallerArgs(action, stagingWin, installer = INSTALLER, extra = []) {
  const flags = ACTION_FLAGS[/** @type {keyof typeof ACTION_FLAGS} */ (action)];
  if (!flags) throw new Error('unknown action');
  // Extra arguments are server-generated (never client input) and limited to plain tokens.
  if (extra.some((a) => !/^-?[A-Za-z0-9]{1,128}$/.test(a))) throw new Error('invalid installer argument');
  return ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `${stagingWin}\\${installer}`, '-Pause', '-Yes', ...flags, ...extra];
}

/**
 * Full powershell.exe argument vector that triggers the UAC prompt and relays the
 * elevated process exit code.
 * @param {string} action
 * @param {string} stagingWin
 * @param {string} [installer]
 * @param {string[]} [extra]
 * @returns {string[]}
 */
export function buildElevationCommand(action, stagingWin, installer = INSTALLER, extra = []) {
  const inner = buildInstallerArgs(action, stagingWin, installer, extra).map((a) => `'${a.replace(/'/g, "''")}'`).join(',');
  const script = `$p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList ${inner}; exit $p.ExitCode`;
  return ['-NoProfile', '-NonInteractive', '-Command', script];
}

/** Files the installer copies into the helper directory (the installer itself is not installed). */
export const INSTALLED_FILES = Object.freeze(['cretli-netd.ps1', 'cretli-netctl.ps1', 'cretli-netd-common.ps1', 'cretli-netd-rule-spec.json']);

/** Line endings and a UTF-8 BOM differ between the repo and the installed copy; content does not. */
function normalizedScript(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

/**
 * WSL path of a Windows path under the default automount root (`C:\\x` -> `/mnt/c/x`), or null.
 * @param {string} winPath
 */
export function windowsPathToWsl(winPath) {
  const match = /^([A-Za-z]):\\(.*)$/.exec(String(winPath || ''));
  return match ? `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}` : null;
}

/**
 * Compares the installed helper scripts with the repository copy. The helper's own `version` is
 * the protocol version and stays 1 across script changes, so this is what tells the UI that a
 * reinstall is needed. Read-only; any read failure answers `current: null` (unknown).
 *
 * @param {{ installedDir?: string | null, repoDir?: string, files?: readonly string[] }} [options]
 * @returns {{ current: boolean | null, outdated: string[] }}
 */
export function compareInstalledScripts(options = {}) {
  const installedDir = options.installedDir === undefined ? defaultInstalledDir() : options.installedDir;
  const repoDir = options.repoDir || SCRIPT_DIR;
  if (!installedDir) return { current: null, outdated: [] };
  try {
    const outdated = (options.files || INSTALLED_FILES).filter((file) => normalizedScript(path.join(installedDir, file)) !== normalizedScript(path.join(repoDir, file)));
    return { current: outdated.length === 0, outdated };
  } catch {
    return { current: null, outdated: [] };
  }
}

function defaultInstalledDir() {
  const client = process.env.CRETLI_NETD_CLIENT_PATH || DEFAULT_CLIENT_PATH;
  const wsl = windowsPathToWsl(client);
  return wsl ? path.posix.dirname(wsl) : null;
}

/** Hash of the installer shown in the confirmation dialog so the user can compare it with the UAC target. */
export function installerSha256(dir = SCRIPT_DIR, installer = INSTALLER) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, installer))).digest('hex');
}

/**
 * Default staging: copies the scripts to a random directory in the Windows %TEMP%.
 * @param {import('./netd-client.js').RunProcess} run
 * @param {{ files?: readonly string[], prefix?: string }} [what] staged files and the directory name prefix
 * @returns {Promise<{ ok: true, windowsDir: string, cleanup: () => void, readError?: () => string, readProgress?: () => string[] } | { ok: false, error: string }>}
 */
async function stageScripts(run, { files = STAGED_FILES, prefix = 'cretli-netd' } = {}) {
  const temp = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[Console]::Out.Write($env:TEMP)'], { timeout: 15_000, windowsHide: true, maxBuffer: 1 << 16 });
  if (isWslInteropError(temp)) return { ok: false, error: 'wsl_interop_broken' };
  const winTemp = String(temp.stdout || '').trim();
  if (temp.code !== 0 || !/^[A-Za-z]:\\/.test(winTemp)) return { ok: false, error: 'stage_failed' };
  const linuxTemp = await run('wslpath', ['-u', winTemp], { timeout: 5_000, windowsHide: true, maxBuffer: 1 << 16 });
  const base = String(linuxTemp.stdout || '').trim();
  if (linuxTemp.code !== 0 || !base.startsWith('/')) return { ok: false, error: 'stage_failed' };
  const name = `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
  const dir = path.join(base, name);
  try {
    fs.mkdirSync(dir, { recursive: false, mode: 0o700 });
    for (const file of files) fs.copyFileSync(path.join(SCRIPT_DIR, file), path.join(dir, file));
  } catch {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
    return { ok: false, error: 'stage_failed' };
  }
  return {
    ok: true,
    windowsDir: `${winTemp.replace(/\\+$/, '')}\\${name}`,
    readError: () => {
      try { return fs.readFileSync(path.join(dir, INSTALL_ERROR_LOG), 'utf8').replace(/^\uFEFF/, '').trim(); } catch { return ''; }
    },
    readProgress: () => {
      try {
        const lines = fs.readFileSync(path.join(dir, INSTALL_PROGRESS_LOG), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
        return lines.slice(-PROGRESS_MAX_LINES).map((l) => l.slice(0, 300));
      } catch { return []; }
    },
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } },
  };
}

/**
 * The defaults install cretli-netd; `installer`, `files` and `prefix` select another elevated
 * installer from scripts/windows (the desktop service uses the same flow).
 * @param {{ run?: import('./netd-client.js').RunProcess, isWsl?: () => boolean, stage?: typeof stageScripts, timeoutMs?: number, powershell?: string, getSha?: () => string,
 *   installer?: string, files?: readonly string[], prefix?: string }} [options]
 */
export function createHelperInstaller(options = {}) {
  const run = options.run || runProcess;
  const isWsl = options.isWsl || (() => isWslHost(process.platform, os.release()));
  const stage = options.stage || stageScripts;
  const timeoutMs = options.timeoutMs || INSTALL_TIMEOUT_MS;
  const powershell = options.powershell || 'powershell.exe';
  const installer = options.installer || INSTALLER;
  const files = options.files || STAGED_FILES;
  const prefix = options.prefix || 'cretli-netd';
  const getSha = options.getSha || (() => installerSha256(SCRIPT_DIR, installer));
  let busy = false;
  /** Staging of the running install; lets the progress endpoint read its log. */
  let activeStage = null;

  /** Static data for the confirmation dialog; carries no client input. */
  function describe() {
    const wsl = isWsl();
    let sha256 = null;
    try { sha256 = getSha(); } catch { /* scripts missing: the dialog shows no hash */ }
    return {
      supported: wsl, sha256,
      command: `powershell.exe -NoProfile -NonInteractive -Command "${buildElevationCommand('install', `%TEMP%\\${prefix}-<random>`, installer)[3]}"`,
      manualCommand: `.\\scripts\\windows\\${installer}`,
    };
  }

  /**
   * @param {string} action one of INSTALL_ACTIONS
   * @param {{ extraArgs?: string[] }} [options] server-generated installer arguments
   * @returns {Promise<{ ok: boolean, state: string, status: number, error?: string, message?: string }>}
   */
  async function execute(action, { extraArgs = [] } = {}) {
    if (!INSTALL_ACTIONS.includes(action)) return { ok: false, state: 'failed', status: 400, error: 'invalid-action' };
    if (!isWsl()) return { ok: false, state: 'unsupported', status: 409, error: 'not-wsl' };
    if (busy) return { ok: false, state: 'busy', status: 409, error: 'busy' };
    busy = true;
    activeStage = null;
    let staged = null;
    try {
      staged = await stage(run, { files, prefix });
      if (!staged.ok) return { ok: false, state: 'failed', status: 500, error: staged.error, message: staged.error };
      activeStage = staged;
      const result = await run(powershell, buildElevationCommand(action, staged.windowsDir, installer, extraArgs), { timeout: timeoutMs, windowsHide: false, maxBuffer: 1 << 20 });
      const text = `${result.stderr || ''}\n${result.stdout || ''}`;
      if (result.timedOut) return { ok: false, state: 'failed', status: 504, error: 'timeout', message: 'timeout' };
      if (Number(result.code) === UAC_CANCELLED_CODE || /canceled by the user|cancelled by the user/i.test(text)) {
        return { ok: false, state: 'cancelled', status: 200, error: 'cancelled' };
      }
      if (Number(result.code) !== 0) {
        const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const reason = staged.readError?.() || lines[lines.length - 1] || `exit ${result.code}`;
        return { ok: false, state: 'failed', status: 200, error: 'failed', message: reason.slice(0, 300) };
      }
      return { ok: true, state: 'success', status: 200 };
    } catch (err) {
      return { ok: false, state: 'failed', status: 500, error: 'failed', message: String(/** @type {any} */ (err)?.message || err).slice(0, 300) };
    } finally {
      busy = false;
      activeStage = null;
      try { staged?.ok && staged.cleanup(); } catch { /* best effort */ }
    }
  }

  /** Latest installer steps while an install runs; empty otherwise. Takes no input. */
  function progress() {
    return { installing: busy, lines: busy && activeStage?.readProgress ? activeStage.readProgress() : [] };
  }

  return { describe, execute, progress, isBusy: () => busy };
}

/** @type {ReturnType<typeof createHelperInstaller> | null} */
let defaultInstaller = null;
export function getDefaultHelperInstaller() {
  if (!defaultInstaller) defaultInstaller = createHelperInstaller();
  return defaultInstaller;
}
