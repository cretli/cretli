import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectFirmware, otaError, MAX_FIRMWARE_BYTES } from './image.js';

const addresses = { 'bootloader.bin': 0x1000, 'partitions.bin': 0x8000, 'boot_app0.bin': 0xe000, 'firmware.bin': 0x10000 };
const projectName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
function inside(base, target) {
  const relative = path.relative(base, target);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}
function workspaceRoot(workspace) {
  if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) throw otaError('workspace-required', 400);
  return fs.realpathSync(workspace);
}
function releaseFolder(workspace, project) {
  if (!projectName.test(project || '')) throw otaError('firmware-project-required', 400);
  const root = workspaceRoot(workspace);
  const folder = fs.realpathSync(path.join(root, 'firmware/esp32', project, 'release'));
  if (!inside(root, folder)) throw otaError('firmware-outside-workspace', 403);
  return folder;
}
function releaseFile(folder, name, maxSize) {
  const file = fs.realpathSync(path.join(folder, name));
  if (!inside(folder, file)) throw otaError('firmware-outside-workspace', 403);
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > maxSize) throw otaError('invalid-starter', 503);
  return fs.readFileSync(file);
}

/**
 * Projects own source/build/release. Only inert fixed-name artifacts are read.
 * @param {string} file
 * @param {{ workspace?: string, project?: string }} [target]
 */
export function readStarter(file, { workspace, project } = {}) {
  const folder = releaseFolder(workspace, project);
  const manifest = JSON.parse(releaseFile(folder, 'manifest.json', 32768).toString('utf8'));
  if (manifest.board !== 'esp32' || manifest.parts?.length !== 4 || new Set(manifest.parts.map((p) => p.file)).size !== 4) throw otaError('invalid-starter', 503);
  for (const part of manifest.parts) {
    if (!Object.hasOwn(addresses, part.file) || part.address !== addresses[part.file]) throw otaError('invalid-starter', 503);
    const bytes = releaseFile(folder, part.file, MAX_FIRMWARE_BYTES);
    if (bytes.length !== part.size || createHash('sha256').update(bytes).digest('hex') !== part.sha256) throw otaError('starter-checksum-mismatch', 503);
  }
  if (!file || file === 'manifest.json') return manifest;
  if (!Object.hasOwn(addresses, file)) throw otaError('starter-file-not-found', 404);
  return releaseFile(folder, file, MAX_FIRMWARE_BYTES);
}

export function listFirmwareProjects(workspace) {
  const root = workspaceRoot(workspace);
  const folder = path.join(root, 'firmware/esp32');
  if (!fs.existsSync(folder)) return [];
  if (!inside(root, fs.realpathSync(folder))) throw otaError('firmware-outside-workspace', 403);
  const entries = fs.readdirSync(folder, { withFileTypes: true });
  if (entries.length > 100) throw otaError('firmware-project-limit', 400);
  return entries.filter((entry) => entry.isDirectory() && projectName.test(entry.name)).flatMap((entry) => {
    try {
      const manifest = readStarter(null, { workspace: root, project: entry.name });
      return [{ id: entry.name, name: String(manifest.name || entry.name).slice(0, 80), version: String(manifest.version || '').slice(0, 64), board: 'esp32' }];
    } catch { return []; } // An unbuilt project is not an installable release.
  });
}

export function starterApplication(options) {
  const bytes = readStarter('firmware.bin', options);
  return { bytes, image: inspectFirmware(bytes) };
}
