/**
 * Desktop accessibility for the time of an agent session with window access.
 *
 * Qt and GTK applications publish the names and positions of their controls only while
 * `org.a11y.Status.IsEnabled` is true. Running applications react to the change at once. The desktop
 * keeps the value across logins, so a marker file records that Cretli changed it: a crash or restart is
 * cleaned up at the next server start or at the end of the next session.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveDataPath } from '../runtime-paths.js';
import { linuxDesktopEnv } from './linux-env.js';

const execute = promisify(execFile);
const OBJECT = ['call', '--session', '--dest', 'org.a11y.Bus', '--object-path', '/org/a11y/bus', '--method'];

async function gdbus(method, ...args) {
  const { stdout } = await execute('gdbus', [...OBJECT, `org.freedesktop.DBus.Properties.${method}`, 'org.a11y.Status', ...args],
    { env: linuxDesktopEnv(), timeout: 2000, maxBuffer: 8192 });
  return stdout;
}

/**
 * @param {{ file?: string, call?: (method: string, ...args: string[]) => Promise<string>, log?: any }} [options]
 */
export function createAccessibilitySwitch({ file, call = gdbus, log = console } = {}) {
  // Resolved on use, so that importing the service never touches the data directory.
  const marker = () => file || resolveDataPath('desktop', 'accessibility-enabled');
  let chain = Promise.resolve();
  const read = async (name) => /<true>/.test(await call('Get', name));

  /** Changes run one after the other: a session may end while its start is still switching. */
  function queue(step) {
    chain = chain.then(step).catch((error) => { log.warn?.(`[desktop] accessibility switch failed: ${error?.message || error}`); });
    return chain;
  }

  return {
    enable: () => queue(async () => {
      // Already on: either the user's own setting, or left on by Cretli and then the marker is still there.
      if (await read('IsEnabled')) return;
      fs.mkdirSync(path.dirname(marker()), { recursive: true, mode: 0o700 });
      fs.writeFileSync(marker(), '', { mode: 0o600 });
      await call('Set', 'IsEnabled', '<true>');
    }),
    restore: () => queue(async () => {
      if (!fs.existsSync(marker())) return;
      // A screen reader started meanwhile needs the setting; it now belongs to the user.
      if (!await read('ScreenReaderEnabled')) await call('Set', 'IsEnabled', '<false>');
      fs.rmSync(marker(), { force: true });
    }),
  };
}

/** @type {ReturnType<typeof createAccessibilitySwitch> | null} */
let shared = null;
export function getAccessibilitySwitch() {
  shared ??= createAccessibilitySwitch();
  return shared;
}
