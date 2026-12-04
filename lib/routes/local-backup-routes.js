import path from 'node:path';
import { getSessionIdFromRequest, isBrowserOwnerSessionActive } from '../auth.js';
import { resolveDataPath } from '../runtime-paths.js';
import { getAutoBackupStatus, requestAutoBackup } from '../backup/auto-backup.js';
import { listLocalBackups, readLocalBackupPage, resolveLocalBackupFile } from '../backup/local-backup-catalog.js';

/** Local data snapshots can contain credentials; only the signed-in human UI may access them. */
export function registerLocalBackupRoutes(app, deps = {}) {
  const dataDir = deps.dataDir || resolveDataPath();
  const status = deps.status || getAutoBackupStatus;
  const run = deps.run || requestAutoBackup;
  const isHuman = deps.isHuman || ((req) => isBrowserOwnerSessionActive(getSessionIdFromRequest(req)));
  const guard = (fn) => async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.widgetAccess || req.mcpIntegration || !isHuman(req)) {
      return res.status(403).json({ ok: false, code: 'FORBIDDEN' });
    }
    try { return await fn(req, res); }
    catch (error) { return res.status(error.status || 500).json({ ok: false, code: error.status ? error.code : 'BACKUP_UNAVAILABLE' }); }
  };
  app.get('/api/local-backups', guard(async (_req, res) => {
    const state = status();
    return res.json({ ok: true, ...await listLocalBackups(dataDir), service: {
      available: state.available === true, running: state.running === true,
      lastSuccessAt: state.lastSuccessAt, hasError: Boolean(state.lastError),
    } });
  }));
  app.post('/api/local-backups/run', guard((_req, res) => {
    if (status().running) return res.status(409).json({ ok: false, code: 'BACKUP_RUNNING' });
    if (!run()) return res.status(503).json({ ok: false, code: 'BACKUP_UNAVAILABLE' });
    return res.status(202).json({ ok: true });
  }));
  app.get('/api/local-backups/:id', guard(async (req, res) => res.json({
    ok: true, ...await readLocalBackupPage(dataDir, req.params.id, Number(req.query.offset || 0)),
  })));
  app.get('/api/local-backups/:id/file', guard(async (req, res) => {
    const file = await resolveLocalBackupFile(dataDir, req.params.id, req.query.path);
    res.download(file, path.basename(file));
  }));
}
