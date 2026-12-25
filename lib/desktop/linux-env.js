import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const PORTAL_SERVICE = 'dbus-1/services/org.freedesktop.portal.Desktop.service';

const listDirectory = (directory) => {
  try { return fs.readdirSync(directory); } catch { return []; }
};

/**
 * Fill the session variables commonly missing when Cretli runs as a user service.
 * @param {{ env?: NodeJS.ProcessEnv, uid?: number, list?: (directory: string) => string[] }} [options]
 */
export function linuxDesktopEnv({ env = process.env, uid = process.getuid?.() ?? 0, list = listDirectory } = {}) {
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  /** @type {NodeJS.ProcessEnv} */
  const result = { ...env, XDG_RUNTIME_DIR: runtime };
  if (!result.WAYLAND_DISPLAY) result.WAYLAND_DISPLAY = list(runtime).filter((name) => /^wayland-\d+$/.test(name)).sort()[0] || 'wayland-0';
  if (!result.DBUS_SESSION_BUS_ADDRESS) result.DBUS_SESSION_BUS_ADDRESS = `unix:path=${runtime}/bus`;
  return result;
}

/**
 * Whether a Wayland compositor, the user bus and an installed desktop portal are present now.
 * The user bus and runtime directory exist before the graphical login; the Wayland socket does not.
 * @param {{ env?: NodeJS.ProcessEnv, uid?: number, list?: (directory: string) => string[], exists?: (file: string) => boolean }} [options]
 */
export function linuxSessionAvailable({ env = process.env, uid, list, exists = fs.existsSync } = {}) {
  const current = linuxDesktopEnv({ env, uid, list });
  const wayland = path.resolve(current.XDG_RUNTIME_DIR, current.WAYLAND_DISPLAY);
  const bus = current.DBUS_SESSION_BUS_ADDRESS.match(/^unix:path=([^,;]+)/)?.[1];
  const dataDirs = [...(current.XDG_DATA_DIRS || '').split(':'), '/usr/local/share', '/usr/share'].filter(Boolean);
  return exists(wayland) && (!bus || exists(bus)) && dataDirs.some((directory) => exists(path.join(directory, PORTAL_SERVICE)));
}

/** WSL counts as Windows: its desktop is reached through powershell.exe. */
export function linuxPlatform({ platform = process.platform, release = os.release() } = {}) {
  return platform === 'linux' && !/microsoft/i.test(release) ? 'linux' : 'windows';
}
