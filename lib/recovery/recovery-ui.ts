/**
 * UI-facing view of persisted recovery runs (leaf R13).
 *
 * Maps the recovery lifecycle states onto the status keys the sidebar and the
 * delegation views render (`chat.delegationStatus.*`), and implements the
 * "Keep stopped" decision. Because the decision is a persisted CAS transition
 * (`interrupted|unknown -> cancelled`), a reload or a second device reads the
 * same state from the store; no client-side flag is involved.
 */

import { getRun, listRuns, transitionRun } from './recovery-store.ts';

/** Lifecycle states the UI surfaces (everything else is not a recovery item). */
const UI_STATES = Object.freeze(['interrupted', 'recovering', 'unknown', 'waiting']);

/**
 * @param {unknown} value
 * @returns {string}
 */
function text(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * Status key + allowed actions for one run. Pure.
 *
 * - `interrupted` + `server_restart` reason -> `interrupted_restart`
 * - `interrupted` (other reason)            -> `interrupted`
 * - `recovering`                            -> `resuming`
 * - `waiting`                               -> `waiting` (no actions)
 * - `unknown`                               -> `unknown` (resume needs confirmation)
 *
 * @param {Record<string, any>} run
 * @param {RecoveryCapabilities | null} [capabilities] live adapter capabilities of `run.harness`
 * @returns {RecoveryRunDescription}
 */
export function describeRecoveryRun(run: Record<string, any>, capabilities?: RecoveryCapabilities | null): RecoveryRunDescription {
  const state = text(run?.state);
  const none = { status: '', canResume: false, canKeepStopped: false, needsConfirm: false, resumeUnsupported: false };
  if (!UI_STATES.includes(state)) return none;
  if (state === 'recovering') return { ...none, status: 'resuming' };
  if (state === 'waiting') return { ...none, status: 'waiting' };
  // A harness that can neither reattach nor resume the persisted session would
  // only answer `unsupported` to a click: offer "Keep stopped" alone and let
  // the UI explain why there is no "Resume".
  const resumeUnsupported = isResumeUnsupported(run, capabilities);
  if (state === 'unknown') {
    return { status: 'unknown', canResume: !resumeUnsupported, canKeepStopped: true, needsConfirm: !resumeUnsupported, resumeUnsupported };
  }
  const restart = text(run?.reason) === 'server_restart';
  return {
    status: restart ? 'interrupted_restart' : 'interrupted',
    canResume: !resumeUnsupported,
    canKeepStopped: true,
    needsConfirm: false,
    resumeUnsupported,
  };
}

type RecoveryCapabilities = { canReattach?: boolean, canResumeSession?: boolean };
type RecoveryRunDescription = { status: string, canResume: boolean, canKeepStopped: boolean, needsConfirm: boolean, resumeUnsupported: boolean };

/**
 * Mirrors the path selection of `recovery-resume.ts`: without capabilities the
 * answer is unknown and the server stays the judge, so resume is offered.
 *
 * @param {Record<string, any>} run
 * @param {RecoveryCapabilities | null | undefined} capabilities
 * @returns {boolean}
 */
function isResumeUnsupported(run: Record<string, any>, capabilities?: RecoveryCapabilities | null): boolean {
  if (!capabilities || typeof capabilities !== 'object') return false;
  if (capabilities.canReattach === true) return false;
  return !(capabilities.canResumeSession === true && text(run?.sessionId));
}

/**
 * Secret-free projection of a run (never the prompt, session or request ids).
 *
 * @param {Record<string, any>} run
 * @param {RecoveryCapabilities | null} [capabilities]
 * @returns {Record<string, any>}
 */
export function toRecoveryRunView(run: Record<string, any>, capabilities?: RecoveryCapabilities | null): Record<string, any> {
  return {
    logicalRunId: text(run.logicalRunId),
    chatId: text(run.chatId),
    state: text(run.state),
    revision: Number(run.revision) || 0,
    reason: text(run.reason),
    keptStopped: run.keptStopped === true,
    updatedAt: run.updatedAt ?? null,
    ...describeRecoveryRun(run, capabilities),
  };
}

/**
 * Recovery item for the latest run of one chat.
 *
 * Read the latest run before filtering its state. Older interrupted turns
 * must not produce identical action rows or reappear after the latest turn
 * is completed or explicitly kept stopped. The store orders equal creation
 * timestamps by insertion order and applies the chat filter before the cap.
 *
 * @param {string} chatId
 * @param {Record<string, any>} [store]
 * @param {(harness: string) => RecoveryCapabilities | null} [getCapabilities]
 * @returns {Record<string, any>[]}
 */
export function listChatRecoveryViews(chatId: string, store?: Record<string, any>, getCapabilities?: ((harness: string) => RecoveryCapabilities | null) | null): Record<string, any>[] {
  const id = text(chatId);
  if (!id) return [];
  const [latest] = listRuns({ family: 'chat', chatIds: [id], order: 'desc', limit: 1 }, store);
  if (!latest || !UI_STATES.includes(text(latest.state))) return [];
  let capabilities: RecoveryCapabilities | null = null;
  if (typeof getCapabilities === 'function') {
    try { capabilities = getCapabilities(text(latest.harness)); } catch { capabilities = null; }
  }
  return [toRecoveryRunView(latest, capabilities)];
}

/**
 * Persist "Keep stopped": `interrupted|unknown -> cancelled` via one store CAS.
 * Idempotent: an already cancelled run returns `ok` with `replayed: true`.
 *
 * @param {{ chatId: string, logicalRunId: string, expectedState?: string, expectedRevision?: number }} input
 * @param {Record<string, any>} [store]
 * @returns {{ status: 'kept_stopped'|'not_found'|'conflict'|'not_resumable', replayed?: boolean, revision?: number, state?: string }}
 */
export function keepRunStopped(input: { chatId: string, logicalRunId: string, expectedState?: string, expectedRevision?: number }, store?: Record<string, any>): { status: 'kept_stopped'|'not_found'|'conflict'|'not_resumable', replayed?: boolean, revision?: number, state?: string } {
  const run = getRun(text(input?.logicalRunId), store);
  if (!run || text(run.chatId) !== text(input?.chatId)) return { status: 'not_found' };
  if (run.state === 'cancelled' && run.keptStopped === true) {
    return { status: 'kept_stopped', replayed: true, revision: run.revision, state: run.state };
  }
  if (run.state !== 'interrupted' && run.state !== 'unknown') return { status: 'not_resumable', state: run.state };
  const expectedRevision = Number(input?.expectedRevision);
  if (!Number.isFinite(expectedRevision) || expectedRevision !== run.revision) {
    return { status: 'conflict', revision: run.revision, state: run.state };
  }
  const moved = transitionRun(
    {
      logicalRunId: run.logicalRunId,
      expectedRevision: run.revision,
      expectedState: run.state,
      to: 'cancelled',
      infraOutcome: 'cancelled',
      patch: { keptStopped: true },
    },
    store
  );
  if (!moved.ok) return { status: 'conflict', revision: moved.run?.revision, state: moved.run?.state };
  return { status: 'kept_stopped', revision: moved.run?.revision, state: moved.run?.state };
}
