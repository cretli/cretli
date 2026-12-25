import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';

/**
 * Storage of the portal restore token (`data/desktop/linux-portal.json`, mode 0600).
 * The token is single-use: each portal start yields a new one, or none, which removes the file.
 * @param {{ file?: string }} [options]
 */
export function createLinuxPortalTokenStore({ file } = {}) {
  // Resolved on use, so that importing the service never touches the data directory.
  const target = () => file || resolveDataPath('desktop', 'linux-portal.json');
  const read = () => {
    try {
      const value = JSON.parse(fs.readFileSync(target(), 'utf8'));
      return typeof value?.token === 'string' && value.token ? value.token : null;
    } catch { return null; }
  };
  const write = (token) => {
    const destination = target();
    if (!token) { fs.rmSync(destination, { force: true }); return; }
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    const temporary = `${destination}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ token }) + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, destination);
  };
  return { read, write };
}
