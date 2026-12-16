import { isUpdateOperationActive } from './update-gate.js';

export const SERVER_RESTART_ACTION = 'restart-server';

/** A child inheriting the marker is not supervised unless its parent matches. */
export function isSupervised(env = process.env, ppid = process.ppid) {
  return Number.isSafeInteger(ppid) && ppid > 0 && env.CRETLI_SUPERVISOR_PID === String(ppid);
}

/**
 * In-process restart helper is for local `npm start` only.
 * A supervisor handles restart requests in production too.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function canRestartServer(env = process.env) {
  return isSupervised(env) || env.NODE_ENV !== 'production';
}

/**
 * @typedef {Object} ServerRestartGateInput
 * @property {unknown} action
 * @property {boolean} [isRestartScheduled]
 * @property {number} [activeDelegations]
 * @property {boolean} [activeDelegationsUnknown]
 * @property {number} [awaitingHumanChats] chats whose agent waits for a human answer
 * @property {boolean} [force]
 * @property {NodeJS.ProcessEnv} [env]
 */

/**
 * @typedef {Object} ServerRestartGateResult
 * @property {boolean} allowed
 * @property {number} status
 * @property {string} [errorKey]
 * @property {number} [activeDelegations]
 * @property {number} [awaitingHumanChats]
 * @property {boolean} [canForce]
 */

/**
 * Decides whether POST /api/dev-actions may schedule a process restart.
 *
 * A restart SIGTERMs every harness child from the first shutdown phase, so a
 * restart under active delegations would end them as `interrupted`. The gate
 * refuses that by default (409, `dev.restartActiveDelegations`); an explicit
 * `force: true` overrides it — the shutdown flush then records every active
 * job as `interrupted` / `server_restart`, which is retryable exactly once.
 *
 * Chats waiting for a human answer (an open question or permission prompt) are
 * refused the same way (`dev.restartAwaitingHuman`): the restart ends their
 * session, the open question card goes stale and the answer is lost.
 *
 * @param {ServerRestartGateInput} input
 * @returns {ServerRestartGateResult}
 */
export function resolveServerRestartGate(input) {
  const action = input?.action;
  if (action !== SERVER_RESTART_ACTION) {
    return { allowed: false, status: 400, errorKey: 'generic.invalidAction' };
  }
  if (!canRestartServer(input.env || process.env)) {
    return { allowed: false, status: 403, errorKey: 'dev.restartDisabled' };
  }
  // Mutual exclusion with the shared update/install slot: restarting while an
  // install owns the files would kill the update mid-flight.
  if (isUpdateOperationActive()) {
    return { allowed: false, status: 409, errorKey: 'dev.restartInProgress' };
  }
  if (input.isRestartScheduled) {
    return { allowed: false, status: 409, errorKey: 'dev.restartInProgress' };
  }
  // Fail closed: a store read failure must not let a restart through under
  // possibly-live delegations (same rule as the update gate's unknown count).
  if (input.activeDelegationsUnknown === true) {
    return { allowed: false, status: 409, errorKey: 'dev.restartActiveDelegationsUnknown' };
  }
  const activeDelegations = Math.max(0, Math.floor(Number(input.activeDelegations) || 0));
  const awaitingHumanChats = Math.max(0, Math.floor(Number(input.awaitingHumanChats) || 0));
  if ((activeDelegations > 0 || awaitingHumanChats > 0) && input.force !== true) {
    return {
      allowed: false,
      status: 409,
      errorKey: activeDelegations > 0 ? 'dev.restartActiveDelegations' : 'dev.restartAwaitingHuman',
      activeDelegations,
      awaitingHumanChats,
      canForce: true,
    };
  }
  return { allowed: true, status: 202, activeDelegations, awaitingHumanChats };
}
