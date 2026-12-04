import express from 'express';
import { readStarter, listFirmwareProjects } from '../esp32-ota/starter.js';
import { requireAuth } from '../auth.js';
import { createOtaService } from '../esp32-ota/service.js';
import { inspectFirmware, MAX_FIRMWARE_BYTES } from '../esp32-ota/image.js';
import { createOtaStore } from '../esp32-ota/store.js';
import path from 'node:path';

/**
 * @param {import('express').Express} app
 * @param {{ dataDir?: string, service?: ReturnType<typeof createOtaService> }} [options]
 */
export function registerEsp32OtaRoutes(app, { dataDir, service } = {}) {
  let shared = service;
  const getService = () => shared ||= createOtaService({ store: dataDir ? createOtaStore({ file: path.join(dataDir, 'esp32-ota/state.json') }) : undefined });
  const scope = (req) => String(req.query.workspaceFolder || '');
  const access = [requireAuth, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration) return res.status(403).json({ ok: false, error: 'forbidden' });
    next();
  }];
  const handle = (fn) => async (req, res) => {
    try { res.json({ ok: true, ...await fn(req) }); }
    catch (err) { res.status(err.status || 500).json({ ok: false, error: err.code || 'ota-failed' }); }
  };
  const binary = express.raw({ type: 'application/octet-stream', limit: MAX_FIRMWARE_BYTES });
  app.get('/api/esp32-ota/firmwares', ...access, handle((req) => ({ projects: listFirmwareProjects(scope(req)) })));
  app.get('/api/esp32-ota/firmwares/:project/:file', ...access, (req, res, next) => {
    try {
      const value = readStarter(req.params.file, { workspace: scope(req), project: req.params.project });
      if (req.params.file === 'manifest.json') res.json(value);
      else res.type('application/octet-stream').send(value);
    } catch (err) { next(err); }
  });
  app.get('/api/esp32-ota/devices', ...access, handle((req) => ({ devices: getService().list(scope(req)) })));
  app.post('/api/esp32-ota/devices', ...access, handle((req) => ({ device: getService().create(req.body, scope(req)) })));
  app.delete('/api/esp32-ota/devices/:id', ...access, handle((req) => { getService().remove(req.params.id, scope(req)); return {}; }));
  app.get('/api/esp32-ota/devices/:id/status', ...access, handle(async (req) => ({ device: await getService().status(req.params.id, scope(req)) })));
  app.post('/api/esp32-ota/inspect', ...access, binary, handle((req) => ({ image: inspectFirmware(req.body) })));
  app.post('/api/esp32-ota/devices/:id/deploy', ...access, binary, handle(async (req) => {
    if (req.get('X-OTA-Confirm') !== 'true') return Promise.reject(Object.assign(new Error('confirmation-required'), { code: 'confirmation-required', status: 400 }));
    return getService().deploy(req.params.id, scope(req), req.body, req.get('X-Firmware-Sha256'));
  }));
  app.use('/api/esp32-ota', (err, _req, res, _next) => res.status(err.status || 400).json({ ok: false, error: err.type === 'entity.too.large' ? 'firmware-too-large' : 'invalid-request' }));
}
