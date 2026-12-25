/**
 * Background delivery of decision answers. An answer is stored on this device before its first
 * request and is retried until the server gives a definite reply, also after a reload.
 *
 * The server applies an answer with compare-and-swap on the card revision, so sending the same
 * answer again can never apply it twice. After an attempt with an unknown outcome a refusal is
 * therefore checked against the card before it is reported.
 */
import { cretliApiFetch } from '../../lib/cretliApiRequest.js';
import { readStoredAnswers, writeStoredAnswer } from './decisionAnswerStore.js';
import { DISMISS_OPTION_ID, decisionRequestInit } from './decisionLogic.js';
import { MULTI_OPTION_ID } from './decisionOptionsModel.js';

/** An older answer is not sent any more: the human may no longer expect it to take effect. */
export const ANSWER_MAX_AGE_MS = 60 * 60 * 1000;
export const ANSWER_REQUEST_TIMEOUT_MS = 20_000;
const RETRY_DELAYS_MS = [2000, 4000, 8000, 15_000, 30_000];
/** Replies of a proxy or a stopping server; the answer itself was not judged. */
const TRANSIENT_STATUSES = new Set([408, 502, 503, 504]);

/** @typedef {{ status: number, ok: boolean, body: any }} AnswerReply */
/** @typedef {{ id: string, phase: 'started' | 'deferred' | 'settled', ok?: boolean, decision?: any }} AnswerEvent */

/** @type {Map<string, { deferred: boolean, promise: Promise<AnswerReply> }>} */
const active = new Map();
/** @type {Set<(event: AnswerEvent) => void>} */
const listeners = new Set();
/** @type {Set<() => void>} */
const sleepers = new Set();
let wakeBound = false;

/** @param {AnswerEvent} event */
function emit(event) {
  for (const listener of [...listeners]) listener(event);
}

/** @param {(event: AnswerEvent) => void} listener @returns {() => void} unsubscribe */
export function onDecisionAnswerDelivery(listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** @returns {string[]} cards whose answer is on its way */
export function deliveringDecisionIds() {
  return [...active.keys()];
}

/** @param {string} id @returns {boolean} the first attempt failed and the answer waits on this device */
export function isDecisionAnswerDeferred(id) {
  return active.get(id)?.deferred === true;
}

function wake() {
  for (const resolve of [...sleepers]) resolve();
}

function bindWake() {
  if (wakeBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  wakeBound = true;
  window.addEventListener('online', wake);
  if (typeof document !== 'undefined') {
    document.addEventListener?.('visibilitychange', () => { if (document.visibilityState === 'visible') wake(); });
  }
}

/** Waits for the next attempt; a returning network or tab ends the wait early. */
function pause(attempt) {
  bindWake();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); sleepers.delete(done); resolve(undefined); };
    const timer = setTimeout(done, RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length) - 1]);
    sleepers.add(done);
  });
}

/** One request; `null` when its outcome is unknown. */
async function request(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_REQUEST_TIMEOUT_MS);
  try {
    const response = await cretliApiFetch(url, { ...init, signal: controller.signal });
    if (TRANSIENT_STATUSES.has(response.status)) return null;
    const body = await response.json().catch((error) => {
      if (controller.signal.aborted) throw error;
      return {};
    });
    return { status: response.status, ok: response.ok, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** @returns {boolean} whether the settled card holds exactly this answer */
function isOurAnswer(entry, decision) {
  if (entry.optionId === DISMISS_OPTION_ID) return decision.status === 'stale' && Boolean(decision.dismissedAt);
  if (decision.status !== 'decided' || decision.optionId !== entry.optionId) return false;
  if (entry.optionId === MULTI_OPTION_ID) {
    const key = (ids) => [...(ids || [])].sort().join('\n');
    return key(decision.response?.optionIds) === key(entry.optionIds);
  }
  const text = decision.response?.text;
  return entry.optionId !== '__other__' || typeof text !== 'string' || text.trim() === String(entry.reason || '').slice(0, 4000).trim();
}

/**
 * What the server recorded after an attempt with an unknown outcome.
 *
 * @returns {Promise<AnswerReply | 'wait' | 'open'>} `open`: the card still waits for this very answer
 */
async function readOutcome(entry) {
  const { card } = entry;
  const query = card.workspaceFolder ? `?${new URLSearchParams({ workspaceFolder: String(card.workspaceFolder) })}` : '';
  const reply = await request(`/api/decisions/${encodeURIComponent(card.id)}${query}`, { cache: 'no-store' });
  if (!reply || reply.status >= 500) return 'wait';
  const decision = reply.body?.decision;
  if (!reply.ok || !decision) return reply.ok ? 'wait' : reply;
  if (isOurAnswer(entry, decision)) return { status: 200, ok: true, body: { ok: true, decision } };
  if (decision.status === 'deciding') return 'wait';
  if (decision.status !== 'pending') return { status: 409, ok: false, body: { code: 'CONFLICT' } };
  return decision.revision === card.revision ? 'open' : { status: 409, ok: false, body: { code: 'ANSWER_NOT_RECORDED' } };
}

/** @returns {Promise<AnswerReply>} */
async function deliver(entry, keepalive, { savedAt, stored, resumed, onDeferred }) {
  const { card } = entry;
  const url = `/api/decisions/${encodeURIComponent(card.id)}${entry.optionId === DISMISS_OPTION_ID ? '/dismiss' : ''}`;
  // An earlier page may have sent this answer already.
  let uncertain = resumed;
  for (let attempt = 1; ; attempt += 1) {
    const expired = Date.now() - savedAt > ANSWER_MAX_AGE_MS;
    // Another tab settled the answer, or the session ended: only read what happened.
    const withdrawn = stored && !readStoredAnswers()[card.id];
    if (expired || withdrawn) {
      const outcome = await readOutcome(entry);
      if (typeof outcome === 'object') return outcome;
      if (outcome === 'open') return { status: 409, ok: false, body: { code: expired ? 'ANSWER_EXPIRED' : 'ANSWER_NOT_RECORDED' } };
    } else {
      const reply = await request(url, decisionRequestInit(entry, keepalive && attempt === 1));
      if (reply && !(uncertain && reply.status === 409)) return reply;
      if (reply) {
        const outcome = await readOutcome(entry);
        if (typeof outcome === 'object') return outcome;
      }
      uncertain = true;
    }
    const row = active.get(card.id);
    if (row && !row.deferred) {
      row.deferred = true;
      emit({ id: card.id, phase: 'deferred' });
      onDeferred?.();
    }
    await pause(attempt);
  }
}

/** Only the fields a resend needs; the card itself is not stored. */
function toRecord(entry, savedAt) {
  const { card, timer: _timer, enqueuedAt: _enqueuedAt, delay: _delay, ...answer } = entry;
  return { ...answer, savedAt, card: { id: card.id, revision: card.revision, workspaceFolder: card.workspaceFolder } };
}

function start(entry, keepalive, { savedAt, resumed, onDeferred = undefined }) {
  const { id } = entry.card;
  const running = active.get(id);
  if (running) return running.promise;
  const stored = writeStoredAnswer(id, toRecord(entry, savedAt));
  const row = { deferred: resumed, promise: /** @type {any} */ (null) };
  active.set(id, row);
  row.promise = deliver(entry, keepalive, { savedAt, stored, resumed, onDeferred }).then((reply) => {
    active.delete(id);
    writeStoredAnswer(id, null);
    emit({ id, phase: 'settled', ok: reply.ok, decision: reply.ok ? reply.body?.decision : undefined });
    return reply;
  });
  emit({ id, phase: 'started' });
  return row.promise;
}

/**
 * Sends an answer and resolves with the server's definite reply, however long that takes.
 *
 * @param {any} entry entry of the undo queue
 * @param {boolean} [keepalive]
 * @param {() => void} [onDeferred] the first attempt failed; the answer waits on this device
 * @returns {Promise<AnswerReply>}
 */
export function deliverDecisionAnswer(entry, keepalive = false, onDeferred = undefined) {
  return start(entry, keepalive, { savedAt: Date.now(), resumed: false, onDeferred });
}

/**
 * Continues answers left by an earlier page.
 *
 * @param {(id: string, reply: AnswerReply, entry: any) => void} onSettled
 * @returns {string[]} ids of the resumed cards
 */
export function resumeStoredDecisionAnswers(onSettled) {
  const ids = [];
  for (const [id, record] of Object.entries(readStoredAnswers())) {
    if (active.has(id)) continue;
    if (record?.card?.id !== id || typeof record.optionId !== 'string' || !Number.isFinite(record.savedAt)) {
      writeStoredAnswer(id, null);
      continue;
    }
    const { savedAt, ...entry } = record;
    ids.push(id);
    void start(entry, false, { savedAt, resumed: true }).then((reply) => onSettled(id, reply, entry));
  }
  return ids;
}
