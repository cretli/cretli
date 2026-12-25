import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Allow for a fresh 12 GiB data image. A sparse image may grow after launch.
export function emulatorStorageRoot(home = os.homedir(), fsModule = fs) {
  const root = path.join(home, '.cache', 'cretli-avd');
  fsModule.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fsModule.lstatSync(root);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) {
    throw Object.assign(new Error('emulator-storage-unsafe'), { code: 'emulator-storage-unsafe', status: 500 });
  }
  const { type, bavail, bsize } = fsModule.statfsSync(root);
  if (type === 0x01021994 || type === 0x858458f6 || bavail * bsize < 12 * 1024 ** 3) {
    throw Object.assign(new Error('emulator-storage-unavailable'), { code: 'emulator-storage-unavailable', status: 507 });
  }
  return root;
}
