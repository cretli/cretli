import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { isValidHostSyntax, isValidPort } from '../devices/endpoint-guard.js';
import { otaError } from './image.js';

export const OTA_STATE_FILE = 'esp32-ota/state.json';

/** Small private registry; firmware bytes are held for a request only, never persisted. */
export function createOtaStore({ file = resolveDataPath(OTA_STATE_FILE) } = {}) {
  let state;
  function read() {
    if (state) return state;
    try {
      state = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (state.schemaVersion !== 1 || !Array.isArray(state.devices)) throw otaError('invalid-ota-state', 500);
      for (const d of state.devices) for (const deployment of d.deployments) if (deployment.status === 'uploading') deployment.status = 'unknown';
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      state = { schemaVersion: 1, devices: [] };
    }
    return state;
  }
  function write(next) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.renameSync(tmp, file);
      state = next;
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const visible = (d, workspace) => d.workspace === String(workspace || '');
  const publicDevice = ({ token, ...d }) => ({ ...structuredClone(d), hasToken: Boolean(token) });
  function get(id, workspace) {
    const device = read().devices.find((d) => d.id === id && visible(d, workspace));
    if (!device) throw otaError('device-not-found', 404);
    return structuredClone(device);
  }
  return {
    list: (workspace) => read().devices.filter((d) => visible(d, workspace)).map(publicDevice),
    get,
    publicDevice,
    create(input, workspace) {
      const name = String(input?.name || '').trim(), host = String(input?.host || '').trim();
      const room = String(input?.room || '').trim(), token = String(input?.token || '');
      const port = Number(input?.port || 80);
      const hardwareId = String(input?.hardwareId || '').toLowerCase();
      if (hardwareId && !/^[a-f0-9]{12}$/.test(hardwareId)) throw otaError('invalid-hardware-id');
      if (!name || name.length > 80 || room.length > 80 || !isValidHostSyntax(host) || !isValidPort(port) || !/^[A-Za-z0-9_-]{24,128}$/.test(token)) throw otaError('invalid-device');
      const existing = hardwareId && read().devices.find((d) => visible(d, workspace) && d.hardwareId === hardwareId);
      if (existing) {
        const next = { ...existing, name, room, host, port, token, lastStatus: null };
        write({ ...read(), devices: read().devices.map((d) => d.id === existing.id ? next : d) });
        return publicDevice(next);
      }
      if (read().devices.length >= 100) throw otaError('device-limit', 409);
      const d = { id: randomUUID(), ...(hardwareId ? { hardwareId } : {}), name, room, host, port, token, workspace: String(workspace || ''), board: 'esp32', createdAt: new Date().toISOString(), lastStatus: null, deployments: [] };
      write({ ...read(), devices: [...read().devices, d] });
      return publicDevice(d);
    },
    patch(id, workspace, patch) {
      const d = get(id, workspace);
      const next = { ...d, ...patch };
      write({ ...read(), devices: read().devices.map((v) => v.id === id ? next : v) });
      return publicDevice(next);
    },
    remove(id, workspace) {
      get(id, workspace);
      write({ ...read(), devices: read().devices.filter((d) => d.id !== id) });
    },
  };
}
