/**
 * Local install mirror for Cretli's Chrome extension.
 *
 * Chrome never updates an unpacked extension by itself. When the owner sets an
 * install folder (Settings, `chromeExtInstallDir`), the server copies the
 * published extension files into it; the extension then sees `localInstall`
 * in the update feed and reloads itself from that folder (pairing and Chrome
 * permissions survive a reload of the same folder).
 *
 * Only the published version is mirrored: the files are copied from
 * `extensions/cretli-chrome/` and only when its manifest version equals the
 * version in `public/extensions/cretli-chrome-update.json`. The target must be
 * empty, missing, or already hold a Cretli extension; nothing outside the
 * fixed file list is written or removed.
 */
import fs from 'node:fs';
import path from 'node:path';

/** Files shipped in the extension package (kept in sync with scripts/package-chrome-extension.py). */
export const CHROME_EXT_PACKAGE_FILES = Object.freeze([
  'manifest.json', 'human-login.js', 'service-worker.js', 'agent-tabs.js', 'content-script.js', 'page-read.js', 'domains.js',
  'fetch-document.js', 'lifecycle.js', 'updates.js', 'messaging.js', 'glow.js', 'agent-cursor.js', 'blob-hook.js', 'click-download.js', 'diagnostics.js',
  'advanced.js', 'recorder.html', 'recorder.js', 'theme.css', 'popup.html', 'popup.js', 'options.html', 'options.js',
  'phone-pair.js', 'qrcode.min.js', 'pair-qr.js', 'jsQR.min.js', 'jsQR.LICENSE.txt',
]);
export const LOCAL_INSTALL_MARKER = '.cretli-install.json';
export const CHROME_EXT_INSTALL_DIR_SETTING = 'chromeExtInstallDir';
const VERSION_RE = /^\d+(?:\.\d+){0,3}$/;

/**
 * Normalizes an owner-entered folder: a Windows path (`C:\Users\me\Cretli\cretli-chrome`)
 * maps to its WSL mount (`/mnt/c/...`) when `wsl` is true; an absolute POSIX path is kept.
 * @param {unknown} raw
 * @param {{ wsl?: boolean }} [options]
 * @returns {string} absolute local path, or '' when invalid
 */
export function resolveLocalInstallDir(raw, { wsl = isWsl() } = {}) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value || value.length > 400 || value.includes('\0')) return '';
  const win = /^([A-Za-z]):[\\/](.*)$/.exec(value);
  let resolved = '';
  if (win) {
    if (!wsl) return '';
    const rest = win[2].split(/[\\/]+/).filter(Boolean);
    resolved = path.posix.join('/mnt', win[1].toLowerCase(), ...rest);
  } else if (path.posix.isAbsolute(value)) {
    resolved = path.posix.normalize(value);
  } else {
    return '';
  }
  const segments = resolved.split('/').filter(Boolean);
  // Refuse a drive root, a mount root or any path with traversal left after normalizing.
  if (segments.length < 3 || segments.includes('..')) return '';
  return resolved.replace(/\/+$/, '');
}

export function isWsl() {
  if (process.platform !== 'linux') return false;
  if (process.env.WSL_DISTRO_NAME) return true;
  try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

/**
 * @param {{
 *   sourceDir: string,
 *   feedFile: string,
 *   getTargetDir: () => string,
 *   fsImpl?: typeof fs,
 *   now?: () => number,
 * }} options
 */
export function createChromeExtLocalInstall(options) {
  const fsx = options.fsImpl || fs;
  const now = options.now || (() => Date.now());

  const readJson = (file) => {
    try { return JSON.parse(fsx.readFileSync(file, 'utf8')); } catch { return null; }
  };
  const publishedVersion = () => {
    const version = readJson(options.feedFile)?.version;
    return typeof version === 'string' && VERSION_RE.test(version) ? version : '';
  };
  const target = () => String(options.getTargetDir() || '');
  const installedVersion = (dir) => {
    const version = dir ? readJson(path.join(dir, LOCAL_INSTALL_MARKER))?.version : '';
    return typeof version === 'string' && VERSION_RE.test(version) ? version : '';
  };

  /** A folder we may write into: missing, empty, or already a Cretli extension. */
  function safeTarget(dir) {
    let entries;
    try { entries = fsx.readdirSync(dir); } catch (error) { return /** @type {any} */ (error)?.code === 'ENOENT'; }
    if (!entries.length) return true;
    if (entries.includes(LOCAL_INSTALL_MARKER)) return true;
    return readJson(path.join(dir, 'manifest.json'))?.name === 'Cretli';
  }

  return {
    status() {
      const dir = target();
      return { configured: Boolean(dir), dir, publishedVersion: publishedVersion(), installedVersion: installedVersion(dir) };
    },

    /**
     * Copies the published files when the folder lags behind (or always with `force`).
     * @param {{ force?: boolean }} [opts]
     * @returns {{ ok: boolean, code?: string, version?: string, copied?: boolean }}
     */
    sync({ force = false } = {}) {
      const dir = target();
      if (!dir) return { ok: false, code: 'not-configured' };
      const version = publishedVersion();
      if (!version) return { ok: false, code: 'no-release' };
      const manifest = readJson(path.join(options.sourceDir, 'manifest.json'));
      if (manifest?.version !== version) return { ok: false, code: 'source-not-published' };
      if (!force && installedVersion(dir) === version
          && CHROME_EXT_PACKAGE_FILES.every(name => fsx.existsSync(path.join(dir, name)))) {
        return { ok: true, version, copied: false };
      }
      if (!safeTarget(dir)) return { ok: false, code: 'target-not-cretli' };
      try {
        fsx.mkdirSync(dir, { recursive: true });
        for (const name of CHROME_EXT_PACKAGE_FILES) {
          const data = fsx.readFileSync(path.join(options.sourceDir, name));
          const tmp = path.join(dir, `.${name}.tmp`);
          fsx.writeFileSync(tmp, data);
          fsx.renameSync(tmp, path.join(dir, name));
        }
        fsx.writeFileSync(path.join(dir, LOCAL_INSTALL_MARKER), JSON.stringify({ version, syncedAt: new Date(now()).toISOString() }));
      } catch {
        return { ok: false, code: 'write-failed' };
      }
      return { ok: true, version, copied: true };
    },

    /**
     * Update-feed body for the extension: syncs first, then adds `localInstall`
     * when the folder holds the published version. Any failure returns the body unchanged.
     * @param {Buffer} body
     * @returns {Buffer}
     */
    decorateFeed(body) {
      if (!target()) return body;
      try {
        const result = this.sync();
        const feed = JSON.parse(body.toString('utf8'));
        if (result.ok && result.version === feed.version) {
          return Buffer.from(JSON.stringify({ ...feed, localInstall: result.version }));
        }
      } catch { /* Serve the published feed untouched. */ }
      return body;
    },
  };
}
