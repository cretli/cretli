import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { compareInstalledScripts, createHelperInstaller, windowsPathToWsl } from '../port-exposure/helper-installer.js';
import { resolveDataPath } from '../runtime-paths.js';

/**
 * Secure desktop service (cretli-desktopd): an optional Windows Scheduled Task running as SYSTEM
 * that starts the desktop helper in the user's session, so the preview also shows and controls UAC
 * prompts and the lock screen. Installing it needs one UAC confirmation on the PC
 * (scripts/windows/install-cretli-desktopd.ps1); see docs/desktop-preview.md.
 *
 * Only Cretli may use it: at install time Cretli creates a random token, keeps it in its data
 * directory (mode 0600) and hands the service only the SHA-256 of it. The service runs a helper only
 * for a connection that starts with that token. The Cretli-side switch `enabled` decides whether
 * Cretli sends the token at all.
 */

export const SECURE_INSTALLER = 'install-cretli-desktopd.ps1';
/** Files the installer copies into the service directory; the helper runs from that copy as SYSTEM. */
export const SECURE_FILES = Object.freeze(['cretli-desktopd.ps1', 'cretli-desktopd.cs', 'cretli-desktop.ps1', 'cretli-desktop-worker.cs', 'cretli-desktop-display.cs']);
const DEFAULT_DIR = 'C:\\ProgramData\\Cretli\\desktopd';
const CACHE_MS = 5000;

/** WSL path of the service directory (Windows path from CRETLI_DESKTOPD_DIR or the default). */
export function secureDir() {
  const win = process.env.CRETLI_DESKTOPD_DIR || DEFAULT_DIR;
  return process.platform === 'win32' ? win : windowsPathToWsl(win);
}

const statePath = () => resolveDataPath('desktop', 'desktopd.json');

/** @returns {{ enabled: boolean, token: string | null }} */
function readState() {
  try {
    const value = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    const token = typeof value?.token === 'string' && /^[0-9a-f]{64}$/.test(value.token) ? value.token : null;
    return { enabled: value?.enabled === true && Boolean(token), token };
  } catch { return { enabled: false, token: null }; }
}

/** @param {{ enabled: boolean, token: string | null }} state */
function writeState(state) {
  const file = statePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(temp, file);
  cached = null;
}

/** @type {{ at: number, value: { installed: boolean, current: boolean | null, outdated: string[] } } | null} */
let cached = null;

/**
 * installed = the service directory has its config; current = the installed helper equals the
 * repository copy (an outdated service is not used: its helper may not speak the current protocol);
 * enabled = Cretli holds a token and the user has not switched the service off.
 * @param {{ dir?: string | null, force?: boolean }} [options]
 */
export function secureStatus({ dir = secureDir(), force = false } = {}) {
  if (force || !cached || Date.now() - cached.at >= CACHE_MS) {
    let value = { installed: false, current: /** @type {boolean | null} */ (null), outdated: /** @type {string[]} */ ([]) };
    try {
      if (dir && fs.existsSync(path.join(dir, 'config.json')) && fs.existsSync(path.join(dir, 'cretli-desktopd.ps1'))) {
        const compared = compareInstalledScripts({ installedDir: dir, files: SECURE_FILES });
        value = { installed: true, current: compared.current, outdated: compared.outdated };
      }
    } catch { /* Unreadable: reported as not installed. */ }
    cached = { at: Date.now(), value };
  }
  return { ...cached.value, enabled: readState().enabled };
}

/** Token for the relay, only while the switch is on. */
export function secureToken() {
  const state = readState();
  return state.enabled ? state.token : null;
}

/** Cretli-side switch; turning it on needs a token from a previous install. */
export function setSecureEnabled(enabled) {
  const state = readState();
  if (enabled && !state.token) return false;
  writeState({ enabled: enabled === true, token: state.token });
  return true;
}

export function forgetSecureStatus() { cached = null; }

/** @type {ReturnType<typeof createHelperInstaller> | null} */
let installer = null;
function getInstaller() {
  if (!installer) installer = createHelperInstaller({ installer: SECURE_INSTALLER, files: [SECURE_INSTALLER, ...SECURE_FILES], prefix: 'cretli-desktopd' });
  return installer;
}

/**
 * Elevated install/reinstall/uninstall through a UAC prompt on the PC (same flow as cretli-netd).
 * Install and reinstall issue a fresh token; the previous one stops working with the new config.
 */
export function getSecureInstaller() {
  const base = getInstaller();
  return {
    describe: base.describe,
    progress: base.progress,
    /** @param {string} action */
    async execute(action) {
      if (action === 'uninstall') {
        const result = await base.execute(action);
        if (result.ok) writeState({ enabled: false, token: null });
        return result;
      }
      const token = crypto.randomBytes(32).toString('hex');
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      const result = await base.execute(action, { extraArgs: ['-TokenSha256', hash] });
      if (result.ok) writeState({ enabled: true, token });
      return result;
    },
  };
}
