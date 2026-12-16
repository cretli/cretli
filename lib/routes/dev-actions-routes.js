import path from 'path';
import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { msg } from '../messages.js';
import { canRestartServer, isSupervised, resolveServerRestartGate } from '../server-restart-policy.js';
import { countActiveDelegationRuns } from '../delegation-service.js';
import { normalizeRestartMode, readFastRestartParticipants } from '../restart-fast.js';
import { getRecoveryStoreDatabase } from '../recovery/recovery-store.ts';
import { listRoomsAwaitingHuman } from '../agent-harness/pending-prompt-resume.ts';
import { listLiveChatRuns, getChatRunAdapterCapabilities, getChatRunAdapter } from '../chat-run-service.js';
import { getIndexedChatRow } from '../chat-row-index.js';
import { loadSettings } from '../persist/settings.js';
import { resolveChatRestartRecoveryMode } from '../recovery/recovery-policy.ts';
import { isHarnessEnabled } from '../harness-enabled.js';

/** Preview only; no session identifiers or private workspace paths leave the server. */
export function listRestartChats() {
  const settings = loadSettings() || {};
  return listLiveChatRuns().filter((run) => run.busy).map((run) => {
    const row = getIndexedChatRow(run.chatId);
    const caps = getChatRunAdapterCapabilities(run.transport);
    const canInterrupt = !run.waitingForInput && typeof getChatRunAdapter(run.transport)?.interruptForRestart === 'function';
    return {
      chatId: run.chatId,
      title: String(row?.title || row?.name || run.chatId),
      harness: run.transport,
      waitingForInput: run.waitingForInput === true,
      canResume: canInterrupt && caps.canResumeSession === true && caps.recoverySupported === true
        && isHarnessEnabled(run.transport, settings.enabledHarnesses)
        && resolveChatRestartRecoveryMode(settings, row?.workspaceFolder || row?.workspace || '') !== 'off',
      canInterrupt,
    };
  });
}

/** Durable outcome for the chat reconnect notice after a planned restart. */
export function listRestartOutcomes(deps = {}) {
  try {
    const record = readFastRestartParticipants((deps.getDb || getRecoveryStoreDatabase)());
    return (record?.participants || []).map((p) => ({
      chatId: p.chatId,
      interruptStatus: p.interruptStatus || 'unconfirmed',
    }));
  } catch { return []; }
}

/**
 * One log line per restart request (granted or refused), so a later "what restarted the server"
 * has an answer: who asked, in which mode, and what the gate saw.
 *
 * @param {Record<string, unknown>} source
 * @param {Record<string, unknown>} outcome
 */
export function logRestartRequest(source, outcome) {
  const fields = { ...source, ...outcome };
  const text = Object.entries(fields)
    .filter(([, value]) => value !== undefined && value !== '' && value !== null)
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, ' ').slice(0, 160)}`)
    .join(' ');
  console.log(`[restart] ${new Date().toISOString()} ${text}`);
}

/**
 * @typedef {Object} DevActionsRoutesContext
 * @property {string} serverInstanceToken
 * @property {string} projectRoot
 * @property {() => boolean} getServerRestartScheduled
 * @property {(scheduled: boolean) => void} setServerRestartScheduled
 * @property {(input: { trigger: () => void }) => Promise<unknown>} [runFastRestart] fast-mode orchestrator (optional)
 */

/**
 * @param {DevActionsRoutesContext} ctx
 * @param {string} restartRequestId
 * @param {{ env?: NodeJS.ProcessEnv, ppid?: number, kill?: typeof process.kill, spawn?: typeof spawn }} [deps]
 */
export function scheduleServerRestart(ctx, restartRequestId, deps = {}) {
  const env = deps.env || process.env;
  const ppid = deps.ppid ?? process.ppid;
  if (isSupervised(env, ppid)) {
    try {
      (deps.kill || process.kill)(ppid, 'SIGUSR2');
    } catch (err) {
      ctx.setServerRestartScheduled(false);
      console.error('[dev-actions] Failed to signal restart supervisor:', err);
    }
    return;
  }
  const helperPath = path.join(ctx.projectRoot, 'scripts', 'restart-server-helper.js');
  const child = (deps.spawn || spawn)(process.execPath, [helperPath], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      RESTART_PID: String(process.pid),
      RESTART_CWD: ctx.projectRoot,
      RESTART_REQUEST_ID: restartRequestId,
    },
    cwd: ctx.projectRoot,
  });
  child.once('error', (err) => {
    ctx.setServerRestartScheduled(false);
    console.error('[dev-actions] Failed to start restart helper:', err);
  });
  child.unref();
}

/** Context of the registered routes, shared with the operator restart tool. */
let registeredCtx = null;

/**
 * Gate and start a restart for one request. Shared by the HTTP route and the
 * operator MCP tool. Fast mode implies `force`: its whole purpose is restarting
 * under running work, after the grace window.
 *
 * @param {DevActionsRoutesContext} ctx
 * @param {{ action?: unknown, mode?: unknown, force?: unknown }} body
 * @param {Record<string, unknown>} [source] who asked (logged with the outcome)
 * @param {{ listAwaiting?: () => Array<{ chatId: string, pending: number }> }} [deps]
 * @returns {{ ok: false, status: number, gate?: Record<string, any>, error?: string }
 *   | { ok: true, restartRequestId: string, mode: string, gate: Record<string, any>, begin: () => void }}
 */
export function requestServerRestart(ctx, body = {}, source = { via: 'unknown' }, deps = {}) {
  const result = decideServerRestart(ctx, body, deps);
  const awaiting = /** @type {any} */ (result).gate?.awaitingChatIds;
  logRestartRequest(source, {
    mode: body.mode || 'drain', force: body.force === true,
    outcome: result.ok ? 'granted' : `refused:${/** @type {any} */ (result).gate?.errorKey || result.status}`,
    activeDelegations: /** @type {any} */ (result).gate?.activeDelegations,
    awaitingHumanChats: /** @type {any} */ (result).gate?.awaitingHumanChats,
    awaitingChats: Array.isArray(awaiting) && awaiting.length ? awaiting.join(',') : undefined,
    requestId: result.ok ? result.restartRequestId : undefined,
  });
  return result;
}

/**
 * @param {DevActionsRoutesContext} ctx
 * @param {{ action?: unknown, mode?: unknown, force?: unknown }} body
 * @param {{ listAwaiting?: () => Array<{ chatId: string, pending: number }> }} deps
 * @returns {{ ok: false, status: number, gate?: Record<string, any>, error?: string }
 *   | { ok: true, restartRequestId: string, mode: string, gate: Record<string, any>, begin: () => void }}
 */
function decideServerRestart(ctx, body, deps) {
  let restartMode = 'drain';
  try {
    restartMode = normalizeRestartMode(body.mode);
  } catch (err) {
    return { ok: false, status: 400, error: err.message };
  }
  if (restartMode === 'fast' && typeof ctx.runFastRestart !== 'function') {
    return { ok: false, status: 501, error: 'fast restart is not available on this server' };
  }
  let activeDelegations = 0;
  let activeDelegationsUnknown = false;
  try {
    activeDelegations = countActiveDelegationRuns();
  } catch {
    // A store read failure fails closed: the restart may not pass under
    // possibly-live delegations when the count is unknown.
    activeDelegationsUnknown = true;
  }
  /** @type {Array<{ chatId: string, pending: number }>} */
  let awaiting = [];
  try { awaiting = (deps.listAwaiting || listRoomsAwaitingHuman)(); } catch { awaiting = []; }
  const gate = {
    ...resolveServerRestartGate({
      action: body.action,
      isRestartScheduled: ctx.getServerRestartScheduled(),
      activeDelegations,
      activeDelegationsUnknown,
      awaitingHumanChats: awaiting.length,
      force: body.force === true || restartMode === 'fast',
    }),
    awaitingChatIds: awaiting.map((entry) => entry.chatId).filter(Boolean),
  };
  if (!gate.allowed) return { ok: false, status: gate.status, gate };
  const restartRequestId = randomUUID();
  ctx.setServerRestartScheduled(true);
  return {
    ok: true,
    restartRequestId,
    mode: restartMode,
    gate,
    begin: () => {
      if (typeof ctx.runFastRestart === 'function') {
        // Both modes protect ordinary chats; the drain gate still guards delegations and Watcher cycles.
        Promise.resolve(ctx.runFastRestart({ trigger: () => scheduleServerRestart(ctx, restartRequestId) }))
          .catch((err) => {
            ctx.setServerRestartScheduled(false);
            console.error('[dev-actions] Fast restart failed:', err);
          });
        return;
      }
      setTimeout(() => scheduleServerRestart(ctx, restartRequestId), 300);
    },
  };
}

/**
 * Operator / agent entry point (MCP `operator_restart`, `server_restart`); uses the routes' own context.
 * @param {{ mode?: unknown, source?: Record<string, unknown> }} input
 */
export function requestOperatorServerRestart(input = {}) {
  if (!registeredCtx) return { ok: false, status: 503, error: 'restart is not available yet' };
  const result = /** @type {any} */ (requestServerRestart(registeredCtx, { action: 'restart-server', mode: input.mode }, input.source || { via: 'mcp' }));
  if (result.ok) result.begin();
  return result.ok
    ? { ok: true, restartRequestId: result.restartRequestId, mode: result.mode, previousServerInstanceToken: registeredCtx.serverInstanceToken, activeDelegations: result.gate.activeDelegations }
    : { ok: false, status: result.status, error: result.error || (result.gate && result.gate.errorKey) || 'restart_refused',
      activeDelegations: result.gate ? result.gate.activeDelegations : undefined,
      awaitingHumanChats: result.gate ? result.gate.awaitingHumanChats : undefined,
      awaitingChatIds: result.gate ? result.gate.awaitingChatIds : undefined };
}

/**
 * @param {import('express').Express} app
 * @param {DevActionsRoutesContext} ctx
 */
export function registerDevActionsRoutes(app, ctx) {
  registeredCtx = ctx;
  app.get('/api/dev-actions/restart-chats', (_req, res) => res.json({ ok: true, chats: listRestartChats() }));
  app.get('/api/dev-actions/restart-outcomes', (_req, res) => res.json({ ok: true, participants: listRestartOutcomes() }));
  app.post('/api/dev-actions', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = /** @type {any} */ (requestServerRestart(ctx, body, {
      via: 'http', client: typeof body.source === 'string' ? body.source : '', ip: req.ip || '',
      ua: String(req.get?.('user-agent') || '').slice(0, 120),
    }));
    if (!result.ok && !result.gate) return res.status(result.status).json({ ok: false, error: result.error });
    if (!result.ok) {
      const gate = result.gate;
      return res.status(result.status).json({
        ok: false,
        error: msg(req, gate.errorKey),
        canRestartServer: canRestartServer(),
        activeDelegations: gate.activeDelegations,
        awaitingHumanChats: gate.awaitingHumanChats,
        canForce: gate.canForce === true,
      });
    }
    res.status(202).json({
      ok: true,
      action: 'restart-server',
      restartRequestId: result.restartRequestId,
      previousServerInstanceToken: ctx.serverInstanceToken,
      canRestartServer: true,
      activeDelegations: result.gate.activeDelegations,
    });
    result.begin();
  });
}
