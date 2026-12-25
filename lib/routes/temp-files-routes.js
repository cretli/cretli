/**
 * Settings → Diagnostics → Performance → Temporary files.
 *
 *  GET   /api/temp-files           usage, limits, last scan and last cleanup
 *  PATCH /api/temp-files           { cleanupEnabled } automatic cleanup on or off
 *  POST  /api/temp-files/cleanup   remove the leftovers now
 *
 * Both mutations lead to deleted files, so only a signed-in person may call them.
 */
import { loadSettings, saveSettings } from '../persist/settings.js';
import { tempFilesMonitor } from '../temp-files/temp-files-job.js';
import { isBrowserAgentPageRequest } from '../local-login.js';
import { isHumanMutationRequest } from './periodic-jobs-routes.js';

/** The agent-driven Browser carries a normal session cookie, so its page marker must be refused explicitly. */
export function isTempFilesHumanRequest(req) {
  return !isBrowserAgentPageRequest(req) && isHumanMutationRequest(req);
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   monitor?: Pick<typeof tempFilesMonitor, 'status' | 'cleanupNow'>,
 *   loadSettings?: () => Record<string, any>, saveSettings?: (settings: Record<string, any>) => void,
 *   isHumanRequest?: (req: any) => boolean,
 * }} [ctx]
 */
export function registerTempFilesRoutes(app, ctx = {}) {
  const monitor = ctx.monitor || tempFilesMonitor;
  const readConfig = ctx.loadSettings || loadSettings;
  const writeConfig = ctx.saveSettings || saveSettings;
  const isHuman = ctx.isHumanRequest || isTempFilesHumanRequest;
  const forbid = (res) => res.status(403).json({ ok: false, error: 'Forbidden', code: 'forbidden' });

  // Directory names may reveal what other projects do, so reading needs a person too.
  app.get('/api/temp-files', (req, res) => {
    if (!isHuman(req)) return forbid(res);
    return res.json({ ok: true, ...monitor.status() });
  });

  app.patch('/api/temp-files', (req, res) => {
    if (!isHuman(req)) return forbid(res);
    if (typeof req.body?.cleanupEnabled !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'cleanupEnabled must be a boolean', code: 'invalid' });
    }
    const settings = readConfig();
    settings.tempFiles = { ...settings.tempFiles, cleanupEnabled: req.body.cleanupEnabled };
    writeConfig(settings);
    return res.json({ ok: true, ...monitor.status() });
  });

  app.post('/api/temp-files/cleanup', async (req, res) => {
    if (!isHuman(req)) return forbid(res);
    try {
      const result = await monitor.cleanupNow();
      return res.json({ ok: true, removed: result.removed, freedBytes: result.freedBytes, failed: result.failed, ...monitor.status() });
    } catch (error) {
      console.warn('[temp-files] cleanup failed:', error?.message || error);
      return res.status(500).json({ ok: false, error: 'Cleanup failed', code: 'cleanup_failed' });
    }
  });
}
