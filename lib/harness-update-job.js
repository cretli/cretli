/**
 * Background job manager for sequential harness npm package updates.
 *
 * Keeps a single active job in memory (plus the last finished job snapshot) so
 * page reloads and other connected devices can observe live progress. Shares
 * one mutual-exclusion lock with single-harness updates and the optional
 * Mistral SDK installer so two npm installs never run concurrently.
 */

import { randomUUID } from 'node:crypto';

import {
  applyHarnessPackageUpdate,
  runNpmCommand,
} from './harness-package-update.js';

const MAX_ERROR_TAIL_LENGTH = 4000;

/**
 * @typedef {'queued' | 'running' | 'done' | 'failed'} HarnessUpdateStepStatus
 *
 * @typedef {{
 *   name: string,
 *   from: string,
 *   to: string,
 * }} HarnessUpdateStepTarget
 *
 * @typedef {{
 *   harness: string,
 *   status: HarnessUpdateStepStatus,
 *   targets: HarnessUpdateStepTarget[],
 *   error: string | null,
 * }} HarnessUpdateStep
 *
 * @typedef {{
 *   jobId: string,
 *   startedAt: string,
 *   steps: HarnessUpdateStep[],
 *   finishedAt: string | null,
 * }} HarnessUpdateJobSnapshot
 */

/**
 * Extracts a concise stderr/error tail safe to store in job state and send over WS.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function formatUpdateErrorTail(error) {
  const raw = error instanceof Error
    ? (error.message || String(error))
    : String(error ?? '');
  const trimmed = raw.trim();
  if (!trimmed) return 'npm install failed';
  return trimmed.length > MAX_ERROR_TAIL_LENGTH
    ? trimmed.slice(-MAX_ERROR_TAIL_LENGTH)
    : trimmed;
}

/**
 * Deep-clones a job snapshot so external callers or broadcasts cannot mutate
 * internal manager state.
 *
 * @param {HarnessUpdateJobSnapshot | null} job
 * @returns {HarnessUpdateJobSnapshot | null}
 */
function cloneJobSnapshot(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    startedAt: job.startedAt,
    steps: job.steps.map((step) => ({
      harness: step.harness,
      status: step.status,
      targets: step.targets.map((target) => ({
        name: target.name,
        from: target.from,
        to: target.to,
      })),
      error: step.error,
    })),
    finishedAt: job.finishedAt,
  };
}

/**
 * Creates an isolated harness update job manager. Production uses one instance
 * per Express app registration; tests can instantiate separate managers.
 *
 * @param {{
 *   broadcast?: (job: HarnessUpdateJobSnapshot) => void,
 *   applyUpdate?: typeof applyHarnessPackageUpdate,
 *   now?: () => Date,
 *   idFactory?: () => string,
 * }} [deps]
 */
export function createHarnessUpdateJobManager(deps = {}) {
  const broadcast = typeof deps.broadcast === 'function' ? deps.broadcast : () => {};
  const applyUpdate = typeof deps.applyUpdate === 'function' ? deps.applyUpdate : applyHarnessPackageUpdate;
  const now = typeof deps.now === 'function' ? deps.now : () => new Date();
  const idFactory = typeof deps.idFactory === 'function' ? deps.idFactory : () => randomUUID();

  /** @type {HarnessUpdateJobSnapshot | null} */
  let currentJob = null;
  /** @type {Promise<{ job: HarnessUpdateJobSnapshot, inventory: Record<string, any> | null }> | null} */
  let activeRunPromise = null;
  /** True while planning a job or running an external install (e.g. Mistral SDK). */
  let externalLockHeld = false;

  /**
   * @returns {boolean}
   */
  function isRunning() {
    return Boolean(currentJob && currentJob.finishedAt === null);
  }

  /**
   * @returns {boolean}
   */
  function isBusy() {
    return externalLockHeld || isRunning();
  }

  /**
   * Acquires the shared install lock synchronously before any async planning or
   * external install begins. Prevents TOCTOU races between concurrent requests.
   *
   * @returns {boolean} true when acquired, false when another install is active
   */
  function tryAcquireLock() {
    if (isBusy()) return false;
    externalLockHeld = true;
    return true;
  }

  /**
   * Releases the external/planning lock. Safe to call in a `finally` block.
   *
   * @returns {void}
   */
  function releaseLock() {
    externalLockHeld = false;
  }

  /**
   * @returns {HarnessUpdateJobSnapshot | null}
   */
  function getSnapshot() {
    return cloneJobSnapshot(currentJob);
  }

  /**
   * @returns {void}
   */
  function emitUpdate() {
    const snap = getSnapshot();
    if (!snap) return;
    try {
      broadcast(snap);
    } catch {
      // Broadcast errors must never abort the update queue.
    }
  }

  /**
   * Starts a background update job for the given non-empty list of plans.
   *
   * If `lockAlreadyHeld` is true, the caller already acquired the lock via
   * `tryAcquireLock()` and ownership transfers to the job (externalLockHeld is
   * cleared atomically as `currentJob` becomes active).
   *
   * @param {{
   *   plans: Array<{
   *     harness: string,
   *     installPrefix: string,
   *     targets: Array<{ name: string, from: string, to: string, exact: boolean }>,
   *   }>,
   *   projectRoot: string,
   *   runNpm?: typeof runNpmCommand,
   *   inventory?: (options: { persist: boolean, check: boolean, force: boolean }) => Promise<Record<string, any>>,
   *   lockAlreadyHeld?: boolean,
   * }} options
   * @returns {{
   *   ok: true,
   *   job: HarnessUpdateJobSnapshot,
   *   done: Promise<{ job: HarnessUpdateJobSnapshot, inventory: Record<string, any> | null }>,
   * } | {
   *   ok: false,
   *   status: number,
   *   error: string,
   * }}
   */
  function startJob(options) {
    const plans = Array.isArray(options?.plans)
      ? options.plans.filter((plan) => plan && Array.isArray(plan.targets) && plan.targets.length > 0)
      : [];
    const lockAlreadyHeld = options?.lockAlreadyHeld === true;
    if (!lockAlreadyHeld && isBusy()) {
      return { ok: false, status: 409, error: 'A package installation is already running.' };
    }
    if (lockAlreadyHeld && isRunning()) {
      return { ok: false, status: 409, error: 'A package installation is already running.' };
    }
    if (!plans.length) {
      if (lockAlreadyHeld) externalLockHeld = false;
      return { ok: false, status: 409, error: 'No package updates are available.' };
    }

    /** @type {HarnessUpdateJobSnapshot} */
    const job = {
      jobId: idFactory(),
      startedAt: now().toISOString(),
      steps: plans.map((plan) => ({
        harness: String(plan.harness),
        status: 'queued',
        targets: plan.targets.map(({ name, from, to }) => ({ name, from, to })),
        error: null,
      })),
      finishedAt: null,
    };

    // Atomically transfer ownership from planning lock to active job.
    currentJob = job;
    externalLockHeld = false;
    emitUpdate();

    const projectRoot = String(options.projectRoot || process.cwd());
    const runNpm = options.runNpm || runNpmCommand;
    const refreshInventory = typeof options.inventory === 'function' ? options.inventory : null;

    // Snapshot before the async runner starts: it runs synchronously up to its first await.
    const initialSnapshot = cloneJobSnapshot(job);

    const runPromise = (async () => {
      /** @type {Record<string, any> | null} */
      let finalInventory = null;
      try {
        for (let i = 0; i < plans.length; i += 1) {
          const plan = plans[i];
          const step = job.steps[i];
          step.status = 'running';
          emitUpdate();
          try {
            await applyUpdate(plan, projectRoot, runNpm);
            step.status = 'done';
          } catch (error) {
            step.status = 'failed';
            step.error = formatUpdateErrorTail(error);
          }
          emitUpdate();
        }
        if (refreshInventory) {
          try {
            finalInventory = await refreshInventory({ persist: true, check: true, force: true });
          } catch {
            // Inventory refresh failure is non-fatal for the job completion state.
            finalInventory = null;
          }
        }
      } finally {
        job.finishedAt = now().toISOString();
        emitUpdate();
        if (activeRunPromise === runPromise) {
          activeRunPromise = null;
        }
      }
      return { job: cloneJobSnapshot(job), inventory: finalInventory };
    })();

    activeRunPromise = runPromise;
    return {
      ok: true,
      job: initialSnapshot,
      done: runPromise,
    };
  }

  return {
    isBusy,
    isRunning,
    tryAcquireLock,
    releaseLock,
    getSnapshot,
    startJob,
  };
}
