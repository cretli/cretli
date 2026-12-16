/**
 * GET /api/harness/versions — read-only CLI/SDK version inventory per harness.
 *
 * The payload comes from local package manifests plus, only when a harness
 * resolves its CLI outside Cretli's own npm trees (env, settings or PATH), one
 * cached `<bin> --version` probe. Nothing here reaches a vendor network and
 * nothing is applied.
 *
 * POST /api/harness/packages/update and POST /api/harness/packages/update-all
 * are the mutating routes: explicit Settings actions that run `npm install`
 * for the behind packages of one harness or all updatable harnesses in a
 * sequential background job.
 *
 * Upstream checks are opt-in and read-only:
 * - `?check=1` consults the registry only when the cached snapshot is stale
 *   (~6 h); a fresh snapshot is returned untouched with `updateFromCache: true`.
 * - `?force=1` (used together with `check=1`) bypasses the cache TTL and the
 *   failure backoff so the caller gets a guaranteed network round trip.
 */

import {
  getHarnessVersionInventoryWithUpdates,
  isDockerLikeEnvironment,
  isTermuxLikeEnvironment,
} from '../harness-updates.js';
import {
  planHarnessPackageUpdate,
  runNpmCommand,
} from '../harness-package-update.js';
import { createHarnessUpdateJobManager } from '../harness-update-job.js';
import { broadcastHarnessUpdateJob } from '../chat-list-updates.js';
import { countActiveDelegationRuns } from '../delegation-service.js';
import { msg } from '../messages.js';
import { spawn } from 'child_process';

/**
 * Widget and MCP bearer tokens clear `requireAuth` before the CSRF gate, so a
 * session-only route has to reject them itself (same guard as the catalog routes).
 *
 * @param {import('express').Request} req
 * @returns {boolean}
 */
function isRestrictedCaller(req) {
  return Boolean(req?.widgetAccess || req?.mcpIntegration);
}

/**
 * Safely reads active delegation count; returns 0 if the store is unavailable.
 *
 * @param {(() => number) | undefined} counter
 * @returns {number}
 */
function readActiveDelegationsCount(counter) {
  const fn = typeof counter === 'function' ? counter : countActiveDelegationRuns;
  try {
    const value = Number(fn());
    return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  } catch {
    return 0;
  }
}

/**
 * @param {import('express').Express} app
 * @param {{
 *   inventory?: typeof getHarnessVersionInventoryWithUpdates,
 *   projectRoot?: string,
 *   runNpm?: typeof runNpmCommand,
 *   isManagedInstall?: () => boolean,
 *   jobManager?: ReturnType<typeof createHarnessUpdateJobManager>,
 *   broadcastJob?: (job: import('../harness-update-job.js').HarnessUpdateJobSnapshot) => void,
 *   countActiveDelegations?: () => number,
 * }} [ctx]
 */
export function registerHarnessVersionsRoutes(app, ctx = {}) {
  const inventory = ctx.inventory || getHarnessVersionInventoryWithUpdates;
  const broadcastJob = typeof ctx.broadcastJob === 'function' ? ctx.broadcastJob : broadcastHarnessUpdateJob;
  const jobManager = ctx.jobManager || createHarnessUpdateJobManager({ broadcast: broadcastJob });

  /** `?persist=0` answers without rewriting the snapshot file; `?force=1` skips the update cache. */
  app.get('/api/harness/versions', async (req, res) => {
    if (isRestrictedCaller(req)) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    const persist = !(req.query?.persist === '0' || req.query?.persist === 'false');
    const check = req.query?.check === '1' || req.query?.check === 'true';
    const force = req.query?.force === '1' || req.query?.force === 'true';
    try {
      const result = await inventory({ persist, check, force });
      return res.json({ ok: true, ...result });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err?.message || String(err) });
    }
  });

  app.get('/api/harness/packages/update-job', (req, res) => {
    if (isRestrictedCaller(req)) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    return res.json({
      ok: true,
      job: jobManager.getSnapshot(),
      activeDelegations: readActiveDelegationsCount(ctx.countActiveDelegations),
    });
  });

  app.post('/api/harness/packages/update-all', async (req, res) => {
    if (isRestrictedCaller(req)) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    const isManagedInstall = ctx.isManagedInstall
      || (() => isDockerLikeEnvironment() || isTermuxLikeEnvironment());
    if (isManagedInstall()) {
      return res.status(409).json({ ok: false, error: 'Package updates are not applied in this environment.' });
    }
    if (!jobManager.tryAcquireLock()) {
      return res.status(409).json({ ok: false, error: 'A package installation is already running.' });
    }
    let handedOff = false;
    try {
      const currentInventory = await inventory({ persist: false, check: false, force: false });
      const rows = Array.isArray(currentInventory?.harnesses) ? currentInventory.harnesses : [];
      const plans = [];
      for (const entry of rows) {
        const plan = planHarnessPackageUpdate(currentInventory, entry?.harness);
        if (plan && plan.targets.length > 0) plans.push(plan);
      }
      if (!plans.length) {
        return res.status(409).json({ ok: false, error: 'No package updates are available.' });
      }
      const projectRoot = String(ctx.projectRoot || process.cwd());
      const runNpm = ctx.runNpm || runNpmCommand;
      const started = jobManager.startJob({
        plans,
        projectRoot,
        runNpm,
        inventory,
        lockAlreadyHeld: true,
      });
      if (!started.ok) {
        // Without strictNullChecks the literal `ok` flag does not narrow the union.
        const failure = /** @type {{ status: number, error: string }} */ (started);
        return res.status(failure.status).json({ ok: false, error: failure.error });
      }
      handedOff = true;
      const activeDelegations = readActiveDelegationsCount(ctx.countActiveDelegations);
      return res.json({
        ok: true,
        jobId: started.job.jobId,
        job: started.job,
        activeDelegations,
      });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    } finally {
      if (!handedOff) jobManager.releaseLock();
    }
  });

  app.post('/api/harness/packages/update', async (req, res) => {
    if (isRestrictedCaller(req)) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    const isManagedInstall = ctx.isManagedInstall
      || (() => isDockerLikeEnvironment() || isTermuxLikeEnvironment());
    if (isManagedInstall()) {
      return res.status(409).json({ ok: false, error: 'Package updates are not applied in this environment.' });
    }
    if (!jobManager.tryAcquireLock()) {
      return res.status(409).json({ ok: false, error: 'A package installation is already running.' });
    }
    let handedOff = false;
    try {
      const plan = planHarnessPackageUpdate(
        await inventory({ persist: false, check: false, force: false }),
        req.body?.harness,
      );
      if (!plan) return res.status(400).json({ ok: false, error: 'Unknown harness.' });
      if (!plan.targets.length) {
        return res.status(409).json({ ok: false, error: 'No package update is available for this harness.' });
      }
      const projectRoot = String(ctx.projectRoot || process.cwd());
      const runNpm = ctx.runNpm || runNpmCommand;
      const started = jobManager.startJob({
        plans: [plan],
        projectRoot,
        runNpm,
        inventory,
        lockAlreadyHeld: true,
      });
      if (!started.ok) {
        // Without strictNullChecks the literal `ok` flag does not narrow the union.
        const failure = /** @type {{ status: number, error: string }} */ (started);
        return res.status(failure.status).json({ ok: false, error: failure.error });
      }
      handedOff = true;
      const outcome = await started.done;
      const step = outcome.job?.steps?.[0];
      if (!step || step.status !== 'done') {
        return res.status(500).json({ ok: false, error: step?.error || 'Package update failed.' });
      }
      const result = outcome.inventory || await inventory({ persist: true, check: true, force: true });
      return res.json({
        ok: true,
        ...result,
        restartRequired: true,
        updated: plan.targets.map(({ name, from, to }) => ({ name, from, to })),
      });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    } finally {
      if (!handedOff) jobManager.releaseLock();
    }
  });

  app.post('/api/harness/mistral/install', async (req, res) => {
    if (isRestrictedCaller(req)) {
      return res.status(403).json({ ok: false, error: msg(req, 'widget.endpointUnavailable') });
    }
    if (!jobManager.tryAcquireLock()) {
      return res.status(409).json({ ok: false, error: 'A Mistral package installation is already running.' });
    }
    const projectRoot = String(ctx.projectRoot || process.cwd());
    try {
      await new Promise(/** @type {(resolve: (value?: any) => void, reject: (reason?: any) => void) => void} */ ((resolve, reject) => {
        const child = spawn('npm', ['install', '--no-save', '--package-lock=false', '@mistralai/mistralai'], {
          cwd: projectRoot,
          env: process.env,
          stdio: ['ignore', 'ignore', 'pipe'],
        });
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-4000); });
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `npm install exited with code ${code}`));
        });
      }));
      return res.json({ ok: true, restartRequired: true });
    } catch (error) {
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    } finally {
      jobManager.releaseLock();
    }
  });
}
