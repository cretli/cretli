/**
 * Settings → Background jobs API over the shared periodic job runner
 * (`lib/periodic-job-runner.js`).
 *
 *  GET   /api/periodic-jobs               bounded status of every registered job
 *                                         plus read-only external timing samples
 *  POST  /api/periodic-jobs/:id/run       one manual run (human session only)
 *  PATCH /api/periodic-jobs/:id/enabled   { enabled } for allowlisted jobs only
 *
 * Mutations are human-only: requireAuth already enforces the session cookie and
 * the CSRF header; this module additionally refuses widget, MCP integration,
 * companion and agent (browser preview / agent session) callers. The enable
 * toggle never accepts a config path from the client: the job id selects one
 * fixed setting through TOGGLES and reuses that setting's existing validation.
 */

import { loadSettings, saveSettings } from '../persist/settings.js';
import { getExternalJobTimings } from '../periodic-job-runner.js';
import { resolveDelegationAckActorFromRequest } from '../delegation-ack-actor.js';
import { getChatRetentionSettings } from '../chat-retention.js';
import { applySettingsPatch } from './settings-routes.js';

/** Max serialized size of `lastResult` in the API; larger results become a preview. */
export const MAX_RESULT_CHARS = 500;
/** How long POST /run waits for the job before answering 202 `running`. */
export const RUN_WAIT_MS = 15_000;

/**
 * @typedef {(settings: Record<string, any>, enabled: boolean) => Promise<{ error?: string }>} ToggleApply
 */

/** Applies one top-level settings patch through the shared PATCH /api/settings validation. */
function viaSettingsPatch(body) {
  return async (settings) => {
    const result = await applySettingsPatch(/** @type {any} */ ({ body, headers: {} }), settings);
    return result.error ? { error: result.error.message } : {};
  };
}

/**
 * Jobs whose `enabled` switch can be flipped from this panel. The job's
 * `isEnabled()` reads settings on every tick, so a saved change takes effect
 * at runtime without a restart. Anything not listed here is read-only.
 *
 * @type {Readonly<Record<string, { settingKey: string, apply: ToggleApply }>>}
 */
export const TOGGLES = Object.freeze({
  chat_auto_archive: Object.freeze({
    settingKey: 'chatAutoArchive',
    apply: (settings, enabled) => viaSettingsPatch({ chatAutoArchive: { enabled } })(settings),
  }),
  server_audit_daily: Object.freeze({
    settingKey: 'serverAudit',
    apply: (settings, enabled) => viaSettingsPatch({ serverAudit: { enabled } })(settings),
  }),
  uploads_retention: Object.freeze({
    settingKey: 'uploadsRetention',
    apply: (settings, enabled) => viaSettingsPatch({ uploads: { retentionEnabled: enabled } })(settings),
  }),
  chat_retention: Object.freeze({
    settingKey: 'chatRetention',
    // Same normalisation as updateChatRetentionSettings (lib/chat-retention.js).
    apply: async (settings, enabled) => {
      settings.chatRetention = { ...getChatRetentionSettings(settings), enabled };
      return {};
    },
  }),
});

/**
 * Bounded, JSON-safe copy of a job result: plain data only, and a truncated
 * preview string when the serialized form is too large.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function boundResult(value) {
  if (value === null || value === undefined) return null;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    return null;
  }
  if (typeof text !== 'string') return null;
  if (text.length <= MAX_RESULT_CHARS) return JSON.parse(text);
  return { truncated: true, preview: `${text.slice(0, MAX_RESULT_CHARS)}…` };
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** @param {Record<string, any>} job runner status row */
export function toApiJob(job) {
  const id = String(job.id || '');
  return {
    id,
    label: String(job.label || id),
    intervalMs: num(job.intervalMs),
    settingKey: String(job.settingKey || ''),
    enabled: job.enabled === true,
    running: job.running === true,
    lastRunAt: typeof job.lastRunAt === 'string' ? job.lastRunAt : null,
    lastDurationMs: num(job.lastDurationMs),
    maxDurationMs: num(job.maxDurationMs) ?? 0,
    runs: num(job.runs) ?? 0,
    skipped: num(job.skipped) ?? 0,
    lastError: typeof job.lastError === 'string' ? job.lastError : null,
    lastResult: boundResult(job.lastResult),
    canRun: true,
    canToggle: Object.hasOwn(TOGGLES, id),
  };
}

/** @param {Record<string, any>} row external timing sample */
function toApiMeasurement(row) {
  return {
    id: String(row.id || ''),
    runs: num(row.runs) ?? 0,
    skipped: num(row.skipped) ?? 0,
    lastRunAt: typeof row.lastRunAt === 'string' ? row.lastRunAt : null,
    lastDurationMs: num(row.lastDurationMs),
    maxDurationMs: num(row.maxDurationMs) ?? 0,
    canRun: false,
    canToggle: false,
  };
}

/** Reads are denied to embedded widgets, MCP tokens and companion devices. */
function isReadForbidden(req) {
  return Boolean(req.widgetAccess || req.mcpIntegration || req.companionDevice);
}

/** Mutations additionally require the human browser channel (no agent session). */
export function isHumanMutationRequest(req) {
  if (isReadForbidden(req)) return false;
  return resolveDelegationAckActorFromRequest(req) === 'human';
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   getPeriodicJobRunner?: () => Record<string, any>|null,
 *   getExternalTimings?: () => Array<Record<string, any>>,
 *   loadSettings?: () => Record<string, any>,
 *   saveSettings?: (settings: Record<string, any>) => void,
 *   isHumanRequest?: (req: any) => boolean,
 *   runWaitMs?: number,
 * }} [ctx] `getPeriodicJobRunner` is read per request: the runner boots after the routes are registered
 */
export function registerPeriodicJobsRoutes(app, ctx = {}) {
  const runner = () => (typeof ctx.getPeriodicJobRunner === 'function' ? ctx.getPeriodicJobRunner() : null);
  const readConfig = ctx.loadSettings || loadSettings;
  const writeConfig = ctx.saveSettings || saveSettings;
  const externalTimings = ctx.getExternalTimings || getExternalJobTimings;
  const isHuman = ctx.isHumanRequest || isHumanMutationRequest;
  const runWaitMs = Number(ctx.runWaitMs) > 0 ? Number(ctx.runWaitMs) : RUN_WAIT_MS;
  const forbid = (res) => res.status(403).json({ ok: false, error: 'Forbidden', code: 'forbidden' });
  const unavailable = (res) => res.status(503).json({ ok: false, error: 'Periodic jobs are unavailable', code: 'unavailable' });

  const findJob = (live, id) => (live.getJobsStatus?.() || []).find((job) => job.id === id) || null;

  app.get('/api/periodic-jobs', (req, res) => {
    if (isReadForbidden(req)) return forbid(res);
    const live = runner();
    let measurements = [];
    try {
      measurements = (externalTimings() || []).map(toApiMeasurement);
    } catch {
      measurements = [];
    }
    const jobs = live ? (live.getJobsStatus?.() || []).map(toApiJob) : [];
    // Runner-backed ids are authoritative; drop a measurement that shadows one.
    const jobIds = new Set(jobs.map((job) => job.id));
    return res.json({
      ok: true,
      available: Boolean(live),
      jobs,
      measurements: measurements.filter((row) => row.id && !jobIds.has(row.id)),
    });
  });

  app.post('/api/periodic-jobs/:id/run', async (req, res) => {
    if (!isHuman(req)) return forbid(res);
    const live = runner();
    if (!live) return unavailable(res);
    const id = String(req.params?.id || '');
    if (!findJob(live, id)) return res.status(404).json({ ok: false, error: 'Not found', code: 'not_found' });
    const pending = Promise.resolve((live.runNowDetailed || live.runNow).call(live, id));
    let timer = null;
    // Not unref'd: it is always cleared in `finally`, and an unref'd timer
    // would let an otherwise idle process exit while the request waits.
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), runWaitMs);
    });
    let outcome;
    try {
      outcome = await Promise.race([pending, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (outcome === 'timeout') {
      // The run keeps going in the background; the overlap lock still holds.
      void pending.catch(() => {});
      const job = findJob(live, id);
      return res.status(202).json({ ok: true, status: 'running', job: job ? toApiJob(job) : null });
    }
    const job = findJob(live, id);
    const apiJob = job ? toApiJob(job) : null;
    if (!outcome) return res.status(404).json({ ok: false, error: 'Not found', code: 'not_found' });
    if (outcome.status === 'disabled') {
      return res.status(409).json({ ok: false, error: 'Job is disabled', code: 'disabled', job: apiJob });
    }
    if (outcome.status === 'already_running') {
      return res.status(409).json({ ok: false, error: 'Job is already running', code: 'already_running', job: apiJob });
    }
    if (outcome.status === 'error') {
      return res.status(500).json({ ok: false, error: String(outcome.error || 'Job failed'), code: 'job_failed', job: apiJob });
    }
    return res.json({ ok: true, status: 'ok', job: apiJob });
  });

  app.patch('/api/periodic-jobs/:id/enabled', async (req, res) => {
    if (!isHuman(req)) return forbid(res);
    const live = runner();
    if (!live) return unavailable(res);
    const id = String(req.params?.id || '');
    if (!findJob(live, id)) return res.status(404).json({ ok: false, error: 'Not found', code: 'not_found' });
    const toggle = Object.hasOwn(TOGGLES, id) ? TOGGLES[id] : null;
    if (!toggle) return res.status(400).json({ ok: false, error: 'This job has no runtime toggle', code: 'not_toggleable' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
    if (!body || typeof body.enabled !== 'boolean' || Object.keys(body).some((key) => key !== 'enabled')) {
      return res.status(400).json({ ok: false, error: 'Body must be { enabled: boolean }', code: 'invalid_body' });
    }
    try {
      const settings = readConfig();
      const applied = await toggle.apply(settings, body.enabled);
      if (applied.error) return res.status(400).json({ ok: false, error: applied.error, code: 'invalid_settings' });
      writeConfig(settings);
    } catch (error) {
      return res.status(500).json({ ok: false, error: String(/** @type {any} */ (error)?.message || error), code: 'save_failed' });
    }
    const job = findJob(live, id);
    return res.json({ ok: true, settingKey: toggle.settingKey, job: job ? toApiJob(job) : null });
  });
}
