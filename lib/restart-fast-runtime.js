/**
 * Runtime wiring for the fast restart (`lib/restart-fast.js` stays pure):
 * - `createFastRestartRunner` builds `ctx.runFastRestart` for the dev-actions route
 *   (live rooms + steer, Watcher pause, participant record in the recovery store);
 * - `planFastRestartContinuations` / `dispatchFastRestartContinuations` run at boot:
 *   plan gates every participant fail-closed (before the Watcher reconcile),
 *   dispatch sends the continuation turn once the runtime is up.
 *
 * Every collaborator is injectable so the module is unit-tested without a server.
 */
import {
  FAST_RESTART_NOTICE, runFastRestart, writeFastRestartParticipants, readFastRestartParticipants,
  setFastRestartParticipantState, setFastRestartContinuationRunId, confirmFastRestartInterrupt, clearFastRestartParticipants, RESTART_GRACE_DEFAULT_MS,
  readFastRestartPausedWorkspaces, markFastRestartWatchersResumed, extendFastRestartDispatchedHold,
} from './restart-fast.js';
import { listLiveChatRuns, steerLiveChatRun, interruptLiveChatRunForRestart, startChatRun, probeChatRunLivenessAsync, getChatRunAdapterCapabilities, markPlannedRestartChatRuns } from './chat-run-service.js';
import { getRecoveryStoreDatabase, listRuns } from './recovery/recovery-store.ts';
import { loadSettings } from './persist/settings.js';
import { resolveChatRestartRecoveryMode } from './recovery/recovery-policy.ts';
import { isHarnessEnabled } from './harness-enabled.js';
import { getChatByIdAsync } from './persist/chats-persist.js';
import { loadWorkspaceWatchers } from './persist/workspace-watchers-persist.js';
import { applyWorkspaceWatcherPatch } from './workspace-watcher-control.js';

export const FAST_RESTART_CONTINUATION_PROMPT = 'Cretli restarted and interrupted your turn. Continue the last request from where you stopped; '
  + 'if you wrote a note before the restart, use it. Do not redo work that is already on disk.';
export const FAST_RESTART_UNCONFIRMED_PROMPT = 'Cretli restarted after your run could not be interrupted cleanly. '
  + 'The server may have force-stopped the process. Inspect the work already on disk before continuing; do not redo completed steps.';

/** Harnesses whose live rooms can be steered and resumed in the same model session. */
const FAST_RESTART_HARNESSES = new Set(['claude', 'codex']);

/** @returns {any} */
function defaultDb() { return getRecoveryStoreDatabase(); }

function stoppedByUser(run) {
  return run?.runStoppingAt || run?.keptStopped === true || run?.cancelReason === 'user_stop';
}

function matchesParticipantRun(run, participant) {
  return !participant.runId || !run?.acceptance?.adapterRunId
    || run.acceptance.adapterRunId === participant.runId;
}

export function markFastRestartRunsStopping() {
  try { markPlannedRestartChatRuns(readFastRestartParticipants(defaultDb())?.participants || []); }
  catch { /* no durable planned-restart evidence */ }
}

/**
 * @param {{ dataDir: string, deps?: Record<string, any> }} input
 * @returns {(request: { trigger: () => void, graceMs?: number, source?: 'restart' | 'external_stop' }) => Promise<object>}
 */
export function createFastRestartRunner({ dataDir, deps = {} }) {
  const live = deps.listLive || listLiveChatRuns;
  const steer = deps.steer || steerLiveChatRun;
  const interrupt = deps.interrupt || interruptLiveChatRunForRestart;
  const readSettings = deps.loadSettings || loadSettings;
  const getDb = deps.getDb || defaultDb;
  const listWatchers = deps.loadWatchers || ((opts) => loadWorkspaceWatchers(opts));
  const patchWatcher = deps.patchWatcher || applyWorkspaceWatcherPatch;
  const run = deps.runFastRestart || runFastRestart;
  return async function runFast({ trigger, graceMs: requestedGraceMs, source = 'restart' }) {
    // Refuse a degraded restart before pausing Watchers or steering live chats.
    deps.prepareStore?.();
    const settings = readSettings();
    const graceMs = requestedGraceMs ?? (settings && settings.restartGraceMs !== undefined ? settings.restartGraceMs : RESTART_GRACE_DEFAULT_MS);
    /** @type {string[]} */
    const pausedByUs = [];
    let recordWritten = false;
    const enabledRows = () => (listWatchers({ dataDir }) || []).filter((row) => row && row.enabled !== false && row.mode !== 'off');
    const resumeOurs = () => {
      for (const folder of pausedByUs.splice(0)) {
        try { patchWatcher({ dataDir, workspaceFolder: folder, patch: { paused: false } }); } catch { /* best effort */ }
      }
    };
    try {
    return await run({
      graceMs,
      deadlineAt: source === 'external_stop' ? deps.deadlineAt : undefined,
      now: deps.now,
      sleep: deps.sleep,
      pollMs: deps.pollMs,
      steerTimeoutMs: deps.steerTimeoutMs,
      pauseTimeoutMs: deps.pauseTimeoutMs,
      listTimeoutMs: deps.listTimeoutMs,
      noteTimeoutMs: deps.noteTimeoutMs,
      persistTimeoutMs: deps.persistTimeoutMs,
      interruptTimeoutMs: deps.interruptTimeoutMs,
      listAgents: () => live()
        .filter((r) => FAST_RESTART_HARNESSES.has(r.transport))
        .map((r) => ({ chatId: r.chatId, harness: r.transport, sessionId: r.sessionId, runId: r.runId, busy: r.busy, canSteer: r.canSteer, waitingForInput: r.waitingForInput })),
      steer: (agent, notice, signal) => steer({ transport: agent.harness, chatId: agent.chatId, runId: agent.runId, text: notice, signal }),
      interrupt: (agent, signal) => interrupt({ transport: agent.harness, chatId: agent.chatId, runId: agent.runId, signal }),
      // The agent's note lives in its own session; the continuation prompt points at it.
      readNote: () => '',
      getWatcherPaused: () => enabledRows().every((row) => row.paused === true),
      setWatcherPaused: (paused) => {
        for (const row of enabledRows()) {
          if (paused && row.paused !== true) {
            patchWatcher({ dataDir, workspaceFolder: row.workspaceFolder, patch: { paused: true } });
            pausedByUs.push(String(row.workspaceFolder));
          }
        }
      },
      writeRecord: ({ participants, previouslyPaused }) => {
        const db = getDb();
        const previous = readFastRestartParticipants(db);
        const alreadyDispatched = new Map((previous?.participants || [])
          .filter((p) => p.state === 'dispatched').map((p) => [p.chatId, p.continuationRunId || '']));
        writeFastRestartParticipants(db, {
          participants: participants.map((p) => {
            const oldRun = alreadyDispatched.get(p.chatId);
            return oldRun !== undefined && (!oldRun || !p.runId || oldRun === p.runId)
              ? { ...p, state: 'failed' } : p;
          }),
          previouslyPaused,
          source,
          pausedWorkspaces: [...new Set([...(previous?.pausedWorkspaces || []), ...pausedByUs])],
        });
        recordWritten = true;
        deps.onRecordWritten?.();
      },
      confirmInterrupt: (agent) => confirmFastRestartInterrupt(getDb(), agent.chatId),
      triggerRestart: trigger,
    });
    } catch (err) {
      if (source === 'external_stop' && recordWritten) err.externalStopPrepared = true;
      // The restart never happened: do not leave the Watchers this run paused stuck on pause.
      if (!(source === 'external_stop' && recordWritten)) resumeOurs();
      throw err;
    }
  };
}

/**
 * Gate every pending participant (fail closed). Ineligible ones are marked `failed`
 * immediately; the returned eligible list is dispatched later by
 * `dispatchFastRestartContinuations`. Never throws.
 *
 * @param {{ deps?: Record<string, any> }} [input]
 * @returns {Promise<{ eligible: Array<Record<string, any>>, skipped: Array<{ chatId: string, reason: string }> }>}
 */
export async function planFastRestartContinuations({ deps = {} } = {}) {
  const getDb = deps.getDb || defaultDb;
  const out = { eligible: [], skipped: [] };
  let db;
  let record;
  try {
    db = getDb();
    record = readFastRestartParticipants(db);
  } catch { return out; }
  if (!record) return out;
  if (record.source === 'external_stop' && (!Number.isFinite(Date.parse(record.resumeDeadlineAt))
    || (deps.now || Date.now)() > Date.parse(record.resumeDeadlineAt))) {
    for (const p of record.participants) {
      if (p.state === 'pending') {
        out.skipped.push({ chatId: p.chatId, reason: 'external_stop_resume_window_expired' });
        try { setFastRestartParticipantState(db, p.chatId, 'failed'); } catch { /* retained until expiry */ }
      }
    }
    return out;
  }
  const settings = (deps.loadSettings || loadSettings)() || {};
  const getChat = deps.getChat || getChatByIdAsync;
  const caps = deps.getCapabilities || getChatRunAdapterCapabilities;
  const runsFor = deps.listRunsForChat || ((chatId) => listRuns({ family: 'chat', chatIds: [chatId], order: 'desc', limit: 1 }));
  const skip = (p, reason) => {
    out.skipped.push({ chatId: p.chatId, reason });
    try { setFastRestartParticipantState(db, p.chatId, 'failed'); } catch { /* record stays pending until TTL */ }
  };
  for (const p of record.participants) {
    if (p.state !== 'pending') continue;
    try {
      const chat = await getChat(p.chatId);
      if (!chat) { skip(p, 'chat_not_found'); continue; }
      // `off` always wins; `manual` is overridden by the confirmed fast restart itself.
      if (resolveChatRestartRecoveryMode(settings, chat.workspaceFolder || chat.workspace || '') === 'off') { skip(p, 'recovery_mode_off'); continue; }
      if (!FAST_RESTART_HARNESSES.has(p.harness) || !isHarnessEnabled(p.harness, settings.enabledHarnesses)) { skip(p, 'harness_unsupported'); continue; }
      if (!caps(p.harness).canResumeSession) { skip(p, 'resume_unsupported'); continue; }
      const sessionId = String(chat.cursorSessionId || '').trim();
      if (!sessionId || sessionId !== p.sessionId) { skip(p, 'session_mismatch'); continue; }
      const last = runsFor(p.chatId)[0];
      if (!last) { skip(p, 'no_run_record'); continue; }
      if (last.family !== 'chat') { skip(p, 'family_blocked'); continue; }
      if (!matchesParticipantRun(last, p)) { skip(p, 'run_changed'); continue; }
      if (stoppedByUser(last) || (last.state === 'cancelled' && !p.interrupted)) { skip(p, 'stopped'); continue; }
      if (last.state === 'waiting') { skip(p, 'waiting'); continue; }
      if (last.state === 'completed') { skip(p, 'already_completed'); continue; }
      out.eligible.push(p);
    } catch (err) {
      skip(p, String(err && err.code || 'gate_error'));
    }
  }
  return out;
}

/**
 * Send the continuation turn to every eligible participant, then resume the
 * Watchers this restart paused and clear the record. A failure marks only that
 * participant `failed`; it never throws.
 *
 * @param {{ eligible: Array<Record<string, any>>, dataDir: string, deps?: Record<string, any> }} input
 */
export async function dispatchFastRestartContinuations({ eligible, dataDir, deps = {} }) {
  const getDb = deps.getDb || defaultDb;
  const start = deps.startChatRun || startChatRun;
  const probe = deps.probeLiveness || probeChatRunLivenessAsync;
  const patchWatcher = deps.patchWatcher || applyWorkspaceWatcherPatch;
  const runsFor = deps.listRunsForChat || ((chatId) => listRuns({ family: 'chat', chatIds: [chatId], order: 'desc', limit: 1 }));
  const now = deps.now || Date.now;
  let db;
  try { db = getDb(); } catch { return { dispatched: 0, failed: 0 }; }
  let dispatched = 0;
  let failed = 0;
  for (const p of eligible) {
    try {
      const live = await probe({ chatId: p.chatId });
      // A busy room means someone already continued the chat: never run two turns.
      if (live.busy) { setFastRestartParticipantState(db, p.chatId, 'failed'); failed += 1; continue; }
      const current = readFastRestartParticipants(db);
      const row = current?.participants.find((candidate) => candidate.chatId === p.chatId);
      const deadline = Date.parse(current?.resumeDeadlineAt || '');
      const last = runsFor(p.chatId)[0];
      if (!row || row.state !== 'pending' || (current.source === 'external_stop' && (!Number.isFinite(deadline) || now() > deadline))
        || !last || last.family !== 'chat' || !matchesParticipantRun(last, p)
        || stoppedByUser(last) || last.state === 'waiting' || last.state === 'completed'
        || (last.state === 'cancelled' && !p.interrupted)) {
        setFastRestartParticipantState(db, p.chatId, 'failed'); failed += 1; continue;
      }
      setFastRestartParticipantState(db, p.chatId, 'dispatched');
      const started = await start({
        chatId: p.chatId,
        prompt: p.interruptStatus === 'confirmed' || p.interruptStatus === 'not_needed'
          ? FAST_RESTART_CONTINUATION_PROMPT : FAST_RESTART_UNCONFIRMED_PROMPT,
        requestId: `fast-restart-continuation:${p.chatId}:${p.sessionId}:${String(p.restartId || '')}`,
      });
      if (started && started.accepted === false) throw new Error('not_accepted');
      if (!started?.runId) throw new Error('continuation_run_id_missing');
      setFastRestartContinuationRunId(db, p.chatId, started.runId);
      // Stays `dispatched`: the Watcher keeps the leaf held while this chat is live
      // (see the restart_interrupted_worktree guard); the record is not cleared here.
      dispatched += 1;
    } catch {
      try { setFastRestartParticipantState(db, p.chatId, 'failed'); } catch { /* best effort */ }
      failed += 1;
    }
  }
  // Refresh the guard for as long as a dispatched continuation may run, whatever the Watchers' pause state was.
  if (dispatched > 0) { try { extendFastRestartDispatchedHold(db); } catch { /* guard keeps the original TTL */ } }
  resumeFastRestartWatchers({ dataDir, deps: { getDb: () => db, patchWatcher } });
  return { dispatched, failed };
}

/**
 * Resume the Watchers a fast restart paused. Runs at EVERY boot, also with zero
 * eligible participants, a failed plan or an expired/unusable record (TTL is
 * ignored on purpose), so autopilot is never left paused by this feature.
 * Idempotent: the record forgets the workspaces afterwards.
 *
 * @param {{ dataDir: string, deps?: Record<string, any> }} input
 * @returns {{ resumed: string[] }}
 */
export function resumeFastRestartWatchers({ dataDir, deps = {} }) {
  const getDb = deps.getDb || defaultDb;
  const patchWatcher = deps.patchWatcher || applyWorkspaceWatcherPatch;
  const resumed = [];
  try {
    const db = getDb();
    const folders = readFastRestartPausedWorkspaces(db);
    for (const folder of folders) {
      try { patchWatcher({ dataDir, workspaceFolder: folder, patch: { paused: false } }); resumed.push(folder); } catch { /* best effort */ }
    }
    if (readFastRestartParticipants(db) === null) {
      // Expired (or unusable) record: nobody will run its continuations, so drop it.
      // Its expiry is never extended, so it cannot hold a leaf again.
      clearFastRestartParticipants(db, { force: true });
    } else if (folders.length) {
      markFastRestartWatchersResumed(db);
      // Nothing left to hold: drop a record without pending/dispatched participants.
      clearFastRestartParticipants(db);
    }
  } catch { /* store unavailable: nothing to resume */ }
  return { resumed };
}

export { FAST_RESTART_NOTICE };
