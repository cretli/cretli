import { randomUUID } from 'node:crypto';
import { createOtaStore } from './store.js';
import { inspectFirmware, otaError, OTA_PROTOCOL } from './image.js';
import { requestOtaDevice } from './transport.js';

/** Request failures after upload starts are uncertain: only a later device report can confirm installation. */
export function createOtaService({ store = createOtaStore(), request = requestOtaDevice } = {}) {
  const busy = new Set();
  function checkReport(report, d) {
    if (report?.protocol !== OTA_PROTOCOL || report.board !== d.board || !/^[a-f0-9]{64}$/.test(report.appElfSha256 || '') || !Number.isInteger(report.freeSketchSpace) || report.freeSketchSpace < 0) throw otaError('incompatible-firmware', 409);
    return {
      protocol: OTA_PROTOCOL, board: report.board, appElfSha256: report.appElfSha256,
      version: String(report.version || '').slice(0, 64), project: String(report.project || '').slice(0, 64),
      freeSketchSpace: report.freeSketchSpace,
      rssi: Number.isFinite(report.rssi) ? report.rssi : null,
      uptimeSeconds: Number.isFinite(report.uptimeSeconds) ? report.uptimeSeconds : null,
      checkedAt: new Date().toISOString(),
    };
  }
  async function status(id, workspace) {
    if (busy.has(id)) throw otaError('device-busy', 409);
    const d = store.get(id, workspace);
    const report = checkReport(await request(d), d);
    const current = store.get(id, workspace);
    const deployments = current.deployments.map((entry, i) => i === 0 && ['awaiting-reboot', 'unknown'].includes(entry.status) && report.appElfSha256 === entry.image.appElfSha256 ? { ...entry, status: 'installed', verifiedAt: report.checkedAt } : entry);
    return store.patch(id, workspace, { lastStatus: report, deployments });
  }
  return {
    list: (workspace) => store.list(workspace),
    create: (input, workspace) => store.create(input, workspace),
    remove(id, workspace) { if (busy.has(id)) throw otaError('device-busy', 409); store.remove(id, workspace); },
    status,
    async deploy(id, workspace, bytes, expectedSha256) {
      const image = inspectFirmware(bytes);
      if (image.sha256 !== expectedSha256) throw otaError('firmware-changed', 409);
      if (busy.has(id)) throw otaError('device-busy', 409);
      const d = store.get(id, workspace);
      busy.add(id);
      try {
        const report = checkReport(await request(d), d);
        if (report.appElfSha256 === image.appElfSha256) return { device: store.patch(id, workspace, { lastStatus: report }), alreadyInstalled: true };
        if (image.size > report.freeSketchSpace) throw otaError('firmware-too-large', 409);
        const deployment = { id: randomUUID(), image, status: 'uploading', createdAt: new Date().toISOString() };
        store.patch(id, workspace, { lastStatus: report, deployments: [deployment, ...d.deployments].slice(0, 20) });
        let outcome;
        try {
          const ack = await request(d, { image, bytes });
          outcome = ack?.ok === true && ack.protocol === OTA_PROTOCOL && ack.md5 === image.md5 ? 'awaiting-reboot' : 'unknown';
        } catch { outcome = 'unknown'; }
        const device = store.patch(id, workspace, { deployments: [{ ...deployment, status: outcome, finishedAt: new Date().toISOString() }, ...d.deployments].slice(0, 20) });
        return { device, alreadyInstalled: false };
      } finally { busy.delete(id); }
    },
  };
}
