/**
 * Agent desktop control: consent registry, agent session on `DesktopService`, Stop / Pause /
 * Resume / Takeover, command pipeline and the self-approval lock state (stage 1).
 *
 * - One consent at a time, in memory only (a server restart ends it). It binds a chat, the host
 *   and the monitor chosen when the session starts, and carries a random id.
 * - The agent session has `owner = agent:<chatId>`, never uses the SYSTEM relay and is refused to
 *   every manual `start`/`resume` of the panel (`desktop-busy`).
 * - Commands go to the helper one at a time. Before each one the manager re-checks the consent id,
 *   state, time, limit, owner login and policy, so a stop/pause/takeover leaves at most the one
 *   command that was already sent, followed by `release`.
 * - The lock (see agent-lock.js) is `active` while a `control` consent runs, `releasing` from the
 *   cut until the helper confirmed `release` (or its process ended) plus `lockGraceMs`.
 * - Stage 2 adds `capture` / `perform` for the MCP tools: screenshots as private files, pixel
 *   coordinates tied to the last screenshot (`shot_id`), a wait for "Resume" of at most 20 s and a
 *   25 s budget per call, both measured from acceptance on a monotonic clock, and cancellation on
 *   disconnect that never lets a late input reach the helper.
 */

import { hasHandoff } from '../browser/handoff.js';
import { changedFrame, readWords, cropFrame, targetNode, targetRegion, validateRegion } from './agent-vision.js';
import { randomBytes } from 'node:crypto';
import { failure, validateInput } from './service.js';
import { setDesktopLockProvider } from './agent-lock.js';

export const DESKTOP_AGENT_CONSENT_KIND = 'desktop_agent';
export const DESKTOP_AGENT_LEVELS = Object.freeze(['view', 'control']);
export const DESKTOP_AGENT_MINUTES = Object.freeze([5, 15, 30]);
export const DESKTOP_AGENT_ACTIONS = Object.freeze([50, 200, 500]);
export const DESKTOP_AGENT_DECISIONS = Object.freeze(['grant', 'deny']);
export const DESKTOP_AGENT_CARD_TIMEOUT_MS = 30 * 60 * 1000;
/** Where a consent request may come from; delegations, Watcher, Scout, widgets and external clients never qualify. */
export const DESKTOP_AGENT_ORIGINS = Object.freeze(['interactive-chat']);
export const MAX_AGENT_TEXT_CHUNK = 64;
/** A paused session lets a call wait this long for "Resume" (the bridge gives up on a silent call after 30 s). */
export const DESKTOP_PAUSE_WAIT_MS = 20000;
/** Total server-side budget of a screenshot or input call: acceptance, waiting, queue and execution. */
export const DESKTOP_CALL_BUDGET_MS = 25000;
/** A screenshot older than this can no longer anchor pixel coordinates. */
export const DESKTOP_SHOT_MAX_AGE_MS = 60000;
/** Longest edge of an agent screenshot in pixels. */
export const DESKTOP_SHOT_MAX_EDGE = 1920;
export const MAX_AGENT_TEXT = 2000;
/** A screenshot that used the last unit stays readable this long (longer than the 25 s call budget) before the consent ends. */
export const DESKTOP_LIMIT_GRACE_MS = 30000;
/** The owner's answer waits this long for the Admin ticket (its socket gives up after 3 s). */
const UNLOCK_TICKET_WAIT_MS = 8000;
const POINTER_OPS = new Set(['click', 'move', 'drag', 'scroll']);

const text = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const BUTTONS = { left: 0, right: 2 };

/**
 * @typedef {{ type: 'create' | 'settle', id: string, chatId: string, outcome?: string, entry: Record<string, any> }} ConsentEvent
 */

/**
 * @param {{
 *   service: ReturnType<typeof import('./service.js').createDesktopService>,
 *   audit?: { record: (entry: Record<string, unknown>) => boolean },
 *   policy?: (workspaceKey: string) => boolean,
 *   isOwnerActive?: (sessionId: string) => boolean,
 *   now?: () => number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   lockGraceMs?: number,
 *   releaseTimeoutMs?: number,
 *   unlockWaitMs?: number,
 *   cardTimeoutMs?: number,
 *   shots?: ReturnType<typeof import('./agent-shots.js').createShotStore>,
 *   monotonic?: () => number,
 *   pauseWaitMs?: number,
 *   budgetMs?: number,
 *   limitGraceMs?: number,
 *   maxShotAgeMs?: number,
 *   apps?: (workspaceKey: string) => string[],
 *   probeUnlock?: () => Promise<any>,
 *   requestUnlock?: (entry: any, valid: () => boolean) => Promise<any>,
 *   canAsk?: (key: string) => boolean,
 *   remember?: (key: string) => void,
 *   idFactory?: () => string,
 * }} options
 */
export function createDesktopAgent(options) {
  const { service } = options;
  const audit = options.audit || { record: () => true };
  const policy = options.policy || (() => false);
  const canAsk = options.canAsk || (() => false);
  const permitted = (item) => policy(item.workspaceKey) || (item.askOnce && canAsk(item.workspaceKey));
  const isOwnerActive = options.isOwnerActive || (() => false);
  const now = options.now || Date.now;
  const setT = options.setTimeoutFn || setTimeout;
  const clearT = options.clearTimeoutFn || clearTimeout;
  const lockGraceMs = options.lockGraceMs ?? 1000;
  const releaseTimeoutMs = options.releaseTimeoutMs ?? 5000;
  const unlockWaitMs = options.unlockWaitMs ?? 15000;
  const cardTimeoutMs = options.cardTimeoutMs ?? DESKTOP_AGENT_CARD_TIMEOUT_MS;
  const nextId = options.idFactory || (() => `dag-${randomBytes(12).toString('hex')}`);
  const shots = options.shots || null;
  const monotonic = options.monotonic || (() => performance.now());
  const pauseWaitMs = options.pauseWaitMs ?? DESKTOP_PAUSE_WAIT_MS;
  const budgetMs = options.budgetMs ?? DESKTOP_CALL_BUDGET_MS;
  const limitGraceMs = options.limitGraceMs ?? DESKTOP_LIMIT_GRACE_MS;
  const maxShotAgeMs = options.maxShotAgeMs ?? DESKTOP_SHOT_MAX_AGE_MS;
  const apps = options.apps || (() => []);
  /** Outcome of the last consent request per chat, so a tool can report a card that is no longer pending. */
  const lastRequests = new Map();
  /** Ended or failed consents, so the owner can ask for a new card. @type {Map<string, any>} */
  const ended = new Map();

  /** @type {Map<string, any>} */
  const pending = new Map();
  /** @type {Set<(event: ConsentEvent) => void>} */
  const observers = new Set();
  /** @type {any} the one live consent, or null */
  let grant = null;
  let lockState = 'inactive';
  /** Chat that holds (or just held) the lock; kept until the lock is lifted so `releasing` still names it. */
  let lockChatId = '';
  /** @type {any} */
  let unlockTimer = null;
  /** @type {Array<() => void>} */
  let unlockWaiters = [];
  /** Commands of the live grant run strictly one after the other. */
  let chain = Promise.resolve();
  /** The cut currently running (release + helper close), so a second Stop does not start another one. */
  let ending = null;

  const emit = (event) => { for (const observer of observers) { try { observer(event); } catch { /* An observer never fails the flow. */ } } };
  /** @param {any} entry */
  const describe = ({ id, chatId, createdAt, expiresAt, requestedLevel, workspaceLabel, askOnce, target, stage, unlock }) => ({
    id, chatId, createdAt, expiresAt, requestedLevel, workspaceLabel,
    ...(target ? { locked: true } : {}),
    ...(stage ? { stage } : {}),
    ...(stage === 'sign' && unlock ? { unlock } : {}),
    ...(askOnce ? { askOnce: true } : {}),
    ...(service.status('agent:probe').platform === 'linux' ? { canChooseSource: true } : {}) });

  function setLock(next) {
    lockState = next;
    if (next === 'inactive') {
      lockChatId = '';
      const waiters = unlockWaiters; unlockWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
  setDesktopLockProvider(() => ({
    state: lockState,
    chatId: grant?.chatId || lockChatId,
    consentId: grant?.id || '',
    retryAfterMs: lockState === 'releasing' ? lockGraceMs : Math.max(1000, Math.min(30000, grant ? grant.until - now() : 1000)),
  }));

  /**
   * Every cut and every resume takes a new generation. A release confirmation (or its timer) of an older
   * generation must not lower a lock that a later resume has raised again.
   */
  let lockGen = 0;
  function scheduleUnlock(gen) {
    if (gen !== lockGen) return;
    clearT(unlockTimer);
    unlockTimer = setT(() => {
      unlockTimer = null;
      if (gen !== lockGen || lockState !== 'releasing') return;
      if (!grant || grant.paused || grant.ending) setLock('inactive');
    }, lockGraceMs);
    unlockTimer?.unref?.();
  }

  // ---- consent registry -------------------------------------------------------------------

  function settleCard(entry, outcome, error = '') {
    const cleanup = typeof entry.relockConfirmed === 'boolean' ? { locked: entry.relockConfirmed } : {};
    if (!pending.delete(entry.id)) {
      // The card can time out while the signed operation is still completing.
      if (entry.settledResult && cleanup.locked !== undefined) entry.settledResult.locked = cleanup.locked;
      return;
    }
    clearT(entry.timer);
    entry.settledResult = { outcome, ...(error ? { error } : {}), ...cleanup, at: now() };
    lastRequests.set(entry.chatId, entry.settledResult);
    if (lastRequests.size > 64) lastRequests.delete(lastRequests.keys().next().value);
    for (const resolve of entry.waiters) resolve(outcome);
    emit({ type: 'settle', id: entry.id, chatId: entry.chatId, outcome, entry: { ...describe(entry), ...(entry.grantSummary ? { summary: entry.grantSummary } : {}) } });
    if (outcome === 'error') reportEnd(entry, error || 'desktop-failed', cleanup.locked);
  }

  /** Reports how a granted (or failed) consent ended; `locked` is set only when Cretli had unlocked the screen. */
  function reportEnd({ id, chatId, workspaceKey, workspaceLabel, requestedLevel }, reason, locked) {
    ended.set(id, { chatId, workspaceKey, workspaceLabel, requestedLevel, origin: DESKTOP_AGENT_ORIGINS[0] });
    if (ended.size > 64) ended.delete(ended.keys().next().value);
    emit({ type: 'end', id, chatId, reason, ...(typeof locked === 'boolean' ? { locked } : {}) });
  }

  /** Why a new request is refused right now, or '' when it may proceed. */
  function requestBlocker(chatId, workspaceKey) {
    if (hasHandoff()) return 'desktop-agent-active';
    if (!service.status('agent:probe').enabled) return 'desktop-disabled';
    if (!policy(workspaceKey) && !canAsk(workspaceKey)) return 'desktop-policy-off';
    if (lockState !== 'inactive') return 'desktop-agent-active';
    if (grant) return 'desktop-consent-active';
    if ([...pending.values()].some((entry) => entry.chatId === chatId)) return 'desktop-consent-pending';
    return '';
  }

  const api = {
    async requestWithProbe(input) {
      if (!options.probeUnlock || service.status('agent:probe').platform !== 'linux' ||
          !DESKTOP_AGENT_ORIGINS.includes(input.origin) || requestBlocker(input.chatId, input.workspaceKey)) return api.request(input);
      return api.request(input, await options.probeUnlock());
    },

    /**
     * A new card for a consent that ended, asked for by the owner. The usual checks and the owner's answer apply.
     * @param {string} id
     * @param {string} chatId
     * @returns {Promise<{ ok: boolean, error?: string, id?: string, entry?: Record<string, any> }>}
     */
    requestAgain(id, chatId) {
      const previous = ended.get(id);
      if (!previous || previous.chatId !== chatId) return Promise.resolve({ ok: false, error: 'desktop-request-unknown' });
      return api.requestWithProbe(previous);
    },

    /**
     * Raises the consent card of an interactive chat. Never grants anything by itself.
     * @param {{ chatId: string, workspaceKey: string, workspaceLabel?: string, requestedLevel?: string, origin?: string }} input
     * @returns {{ ok: true, id: string, entry: Record<string, any>, outcome: Promise<string> } | { ok: false, error: string }}
     */
    request(input, target = null) {
      const chatId = text(input?.chatId, 128);
      const workspaceKey = typeof input?.workspaceKey === 'string' ? input.workspaceKey : '';
      if (!DESKTOP_AGENT_ORIGINS.includes(input?.origin)) return { ok: false, error: 'desktop-origin-denied' };
      if (!chatId || !workspaceKey) return { ok: false, error: 'invalid-input' };
      const blocker = requestBlocker(chatId, workspaceKey);
      if (blocker) return { ok: false, error: blocker };
      const createdAt = now();
      const entry = {
        id: nextId(), target, chatId, workspaceKey, askOnce: !policy(workspaceKey), workspaceLabel: text(input.workspaceLabel),
        requestedLevel: DESKTOP_AGENT_LEVELS.includes(input.requestedLevel) ? input.requestedLevel : 'control',
        createdAt, expiresAt: createdAt + cardTimeoutMs, waiters: [], timer: null,
      };
      const outcome = new Promise((resolve) => { entry.waiters.push(resolve); });
      entry.timer = setT(() => settleCard(entry, 'timeout'), cardTimeoutMs);
      entry.timer?.unref?.();
      pending.set(entry.id, entry);
      emit({ type: 'create', id: entry.id, chatId, entry: describe(entry) });
      return { ok: true, id: entry.id, entry: describe(entry), outcome };
    },

    /**
     * The owner's answer (owner-authenticated, CSRF-checked route only).
     * @param {string} id
     * @param {{ decision?: string, level?: string, minutes?: number, actions?: number, remember?: boolean, keepAwake?: boolean, wireframe?: boolean, chooseSource?: boolean, allMonitors?: boolean }} answer
     * @param {{ chatId?: string, ownerSessionId?: string }} scope
     */
    async resolve(id, answer, { chatId = '', ownerSessionId = '' } = /** @type {{ chatId?: string, ownerSessionId?: string }} */ ({})) {
      const entry = pending.get(String(id || ''));
      if (!entry) return { ok: false, status: 404, error: 'consent-not-found' };
      if (entry.chatId !== chatId) return { ok: false, status: 403, error: 'forbidden-chat' };
      if (!ownerSessionId || !isOwnerActive(ownerSessionId)) return { ok: false, status: 403, error: 'forbidden' };
      if (lockState !== 'inactive') return { ok: false, status: 423, error: 'desktop-agent-active' };
      const decision = answer?.decision;
      if (!DESKTOP_AGENT_DECISIONS.includes(decision)) return { ok: false, status: 400, error: 'invalid-decision' };
      if (decision === 'deny') { settleCard(entry, 'deny'); return { ok: true, decision: 'deny' }; }
      const level = answer?.level;
      const minutes = Number(answer?.minutes);
      const actions = Number(answer?.actions);
      if (!DESKTOP_AGENT_LEVELS.includes(level) || !DESKTOP_AGENT_MINUTES.includes(minutes) || !DESKTOP_AGENT_ACTIONS.includes(actions)) {
        return { ok: false, status: 400, error: 'invalid-grant' };
      }
      if (grant || hasHandoff()) return { ok: false, status: 409, error: 'desktop-consent-active' };
      if (!service.status('agent:probe').enabled || !permitted(entry)) {
        settleCard(entry, 'deny');
        return { ok: false, status: 403, error: 'desktop-policy-off' };
      }
      // Wayland cannot tell which application has the focus, so an allow-list can only be enforced on Windows.
      if (level === 'control' && appsGuarded(entry.workspaceKey)) return { ok: false, status: 400, error: 'desktop-apps-unsupported' };
      if (entry.target && service.status('agent:probe').session !== 'none') return { ok: false, status: 409, error: 'desktop-busy' };
      if (entry.askOnce && answer.remember === true && !policy(entry.workspaceKey)) {
        options.remember?.(entry.workspaceKey);
        if (!policy(entry.workspaceKey)) return { ok: false, status: 409, error: 'desktop-policy-off' };
        entry.askOnce = false;
      }
      entry.keepAwake = answer.keepAwake !== false;
      let ticketReady;
      if (entry.target) {
        entry.stage = 'preparing';
        ticketReady = new Promise((done) => {
          entry.onUnlockTicket = (ticket) => { entry.unlock = ticket; entry.stage = 'sign'; done(null); };
        });
      }
      const result = startGrant(entry, { level, minutes, actions, ownerSessionId, wireframe: answer.wireframe === true, chooseSource: answer.chooseSource === true, allMonitors: answer.allMonitors === true });
      // Answer as soon as the unlock can be signed, so the same card opens the signing step at once.
      if (entry.target) {
        const finished = result.catch(() => {
          settleCard(entry, 'error', 'desktop-unavailable');
          return { ok: false, status: 502, error: 'desktop-unavailable' };
        });
        let timer;
        const late = new Promise((done) => { timer = setT(() => done(null), UNLOCK_TICKET_WAIT_MS); timer?.unref?.(); });
        const early = await Promise.race([ticketReady, finished, late]);
        clearT(timer);
        return early || { ok: true, decision: 'pending', ...(entry.unlock ? { unlock: entry.unlock } : {}) };
      }
      return result;
    },

    /** @returns {Record<string, any> | null} */
    getCard(id) { const entry = pending.get(String(id || '')); return entry ? describe(entry) : null; },
    get(id) { return api.getCard(id); },
    list(chatId = '') { return [...pending.values()].filter((entry) => entry.chatId === chatId).map(describe); },
    observe(observer) {
      if (typeof observer !== 'function') return () => {};
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    /** Pending cards of a chat that went away, plus a live consent of it. */
    clearChat(chatId, reason = 'chat-closed') {
      for (const entry of [...pending.values()]) if (entry.chatId === chatId) settleCard(entry, 'deny');
      if (grant?.starting && grant.chatId === chatId) grant.abort = reason;
      else if (grant?.chatId === chatId) return api.endGrant(reason);
      return Promise.resolve();
    },

    // ---- live grant ---------------------------------------------------------------------

    /** Snapshot for the banner and for tools (no secrets: ids are random, never the helper session id). */
    busyForHandoff: () => !!grant || lockState !== 'inactive',
    state(chatId = '') {
      const g = grant && !grant.starting ? grant : null;
      return {
        active: !!g,
        lock: lockState,
        consent: g && (!chatId || g.chatId === chatId) ? {
          id: g.id, chatId: g.chatId, level: g.level, paused: g.paused, ending: g.ending,
          ...(g.paused ? { pausedBy: g.pausedBy } : {}),
          startedAt: g.startedAt, until: g.until, remainingMs: Math.max(0, g.until - now()),
          actionsUsed: g.used, actionsLimit: g.actions, actionsLeft: Math.max(0, g.actions - g.used),
          workspaceLabel: g.workspaceLabel, relock: !!g.relock, needsScreenshot: g.needScreenshot,
          shotAgeMs: g.shot ? Math.max(0, Math.round(monotonic() - g.shot.takenAt)) : null,
          appsRestricted: apps(g.workspaceKey).length > 0,
        } : null,
        otherChat: !!g && !!chatId && g.chatId !== chatId,
        lastRequest: chatId ? lastRequests.get(chatId) || null : null,
      };
    },
    lockState: () => lockState,

    /** Ends the live consent: cut commands, release, close the helper. Resolves when the cut finished. */
    endGrant(reason = 'stopped') {
      if (!grant || grant.starting) return ending || Promise.resolve();
      if (grant.ending) return ending || Promise.resolve();
      return (ending = cut(grant, reason, true).finally(() => { ending = null; }));
    },

    /** Pause: keep consent and session, stop the agent's input and captures, release held input. */
    async pause({ ownerSessionId } = /** @type {{ ownerSessionId?: string }} */ ({})) {
      const g = liveGrant(ownerSessionId);
      // The owner's pause outranks the agent's own: from now on only the owner resumes.
      if (g.paused) { g.pausedBy = 'owner'; return api.state(); }
      g.paused = true;
      g.pausedBy = 'owner';
      g.revision += 1;
      audit.record({ chatId: g.chatId, consentId: g.id, op: 'pause', result: 'ok' });
      void cut(g, 'paused', false);
      return api.state();
    },

    async resume({ ownerSessionId } = /** @type {{ ownerSessionId?: string }} */ ({})) {
      const g = liveGrant(ownerSessionId);
      if (!g.paused) return api.state();
      g.pausedBy = 'resuming';
      await resumeGrant(g);
      return api.state();
    },

    /**
     * The agent steps aside to use other Cretli tools: input is released and the lock comes off, while the
     * consent, its clock and the unlocked screen stay. The next screenshot resumes. An owner pause is kept.
     * @param {string} chatId
     */
    async suspend(chatId) {
      const g = precheck(chatId, 'view');
      if (!g.paused) {
        g.paused = true;
        g.pausedBy = 'agent';
        g.revision += 1;
        audit.record({ chatId: g.chatId, consentId: g.id, op: 'pause', result: 'ok', reason: 'agent' });
        await cut(g, 'paused', false);
      }
      await api.whenUnlocked();
      if (grant !== g || g.ending) throw failure('desktop-no-consent', 409);
      return api.state(chatId);
    },

    /** Waits until the pending card of the chat is settled, the time is up or the caller is gone. */
    whenSettled(chatId, timeoutMs, signal) {
      const entry = [...pending.values()].find((item) => item.chatId === chatId);
      if (!entry || signal?.aborted) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearT(timer);
          signal?.removeEventListener('abort', done);
          entry.waiters = entry.waiters.filter((waiter) => waiter !== done);
          resolve(undefined);
        };
        const timer = setT(done, timeoutMs);
        timer?.unref?.();
        signal?.addEventListener('abort', done, { once: true });
        entry.waiters.push(done);
      });
    },

    /** Stop button. */
    async stop({ ownerSessionId } = /** @type {{ ownerSessionId?: string }} */ ({})) {
      liveGrant(ownerSessionId);
      void api.endGrant('stopped');
      return api.state();
    },

    /** Takeover: ends the consent and answers only after the lock came off, so the owner can open a session at once. */
    async takeover({ ownerSessionId } = /** @type {{ ownerSessionId?: string }} */ ({})) {
      liveGrant(ownerSessionId);
      await api.endGrant('takeover');
      await api.whenUnlocked();
      return api.state();
    },

    /** Resolves when the lock is `inactive`; rejects with `desktop-release-unconfirmed` after the wait limit. */
    whenUnlocked(timeoutMs = unlockWaitMs) {
      if (lockState === 'inactive') return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setT(() => {
          unlockWaiters = unlockWaiters.filter((w) => w !== done);
          reject(failure('desktop-release-unconfirmed', 504));
        }, timeoutMs);
        timer?.unref?.();
        const done = () => { clearT(timer); resolve(undefined); };
        unlockWaiters.push(done);
      });
    },

    // ---- signals ------------------------------------------------------------------------

    /** Owner login ended (logout, expiry). */
    sessionRevoked(sessionId) {
      if (!grant || grant.ownerSessionId !== sessionId) return Promise.resolve();
      if (grant.starting) { grant.abort = 'logout'; return Promise.resolve(); }
      return api.endGrant('logout');
    },
    chatArchived(chatId) { return api.clearChat(chatId, 'chat-archived'); },
    chatDeleted(chatId) { return api.clearChat(chatId, 'chat-deleted'); },
    /** The workspace flag may have changed; re-evaluate the live consent and pending cards. */
    policyChanged() {
      for (const entry of [...pending.values()]) if (!permitted(entry)) settleCard(entry, 'deny');
      if (grant?.starting && !permitted(grant)) grant.abort = 'policy-off';
      else if (grant && !permitted(grant)) return api.endGrant('policy-off');
      return Promise.resolve();
    },
    /** Display layout changed on the host: the consent was given for another picture. */
    monitorChanged() { return grant ? api.endGrant('monitor-changed') : Promise.resolve(); },

    // ---- agent commands (used by the stage 2 tools) ------------------------------------------

    /**
     * One JPEG capture. Needs `view` or `control`, a running unpaused consent of this chat.
     * @param {string} chatId
     * @param {{ quality?: number, maxSize?: number }} [frameOptions]
     */
    screenshot(chatId, frameOptions = {}) {
      return enqueue(chatId, async (g) => {
        gate(g, chatId, 'view');
        await checkMonitor(g);
        gate(g, chatId, 'view');
        const frame = await service.frame(g.owner, g.sessionId, { ...frameOptions, force: true });
        g.needScreenshot = false;
        audit.record({ chatId, consentId: g.id, op: 'screenshot', result: 'ok' });
        return frame;
      });
    },

    /**
     * One composite input action of the agent; counted once against the action limit.
     * @param {string} chatId
     * @param {{ op: string, x?: number, y?: number, x2?: number, y2?: number, button?: string, double?: boolean, delta?: number, text?: string, key?: number, modifiers?: number[] }} action
     */
    act(chatId, action) {
      return enqueue(chatId, async (g) => {
        gate(g, chatId, 'control');
        const steps = planAction(action);
        await checkMonitor(g);
        gate(g, chatId, 'control');
        if (g.used + 1 > g.actions) { void api.endGrant('limit'); throw failure('desktop-limit', 429); }
        g.used += 1;
        const row = auditRow(g, action);
        try {
          for (const event of steps) {
            // Re-check before every helper command: a Stop, pause or expiry cuts the rest of the action.
            gate(g, chatId, 'control');
            await service.input(g.owner, g.sessionId, event);
          }
          audit.record({ ...row, result: 'ok' });
        } catch (err) {
          audit.record({ ...row, result: text(err?.code, 64) || 'error' });
          throw err;
        }
        if (g.used >= g.actions) void api.endGrant('limit');
        return { ok: true, actionsLeft: Math.max(0, g.actions - g.used) };
      });
    },

    // ---- stage 2: calls of the MCP tools --------------------------------------------------------

    /**
     * One screenshot for the `desktop_screenshot` tool: a JPEG of at most 1920 px written to the private
     * temp directory. Waits up to 20 s for "Resume" of a paused consent and never longer than the 25 s budget.
     * @param {string} chatId
     * @param {{ signal?: AbortSignal, maxSize?: number, mode?: string, ocr?: boolean, since?: string, region?: number[], target?: any }} [callOptions]
     * @returns {Promise<{ id: string, path?: string, unchanged?: boolean, ocr?: any, nodes?: any[], delta?: any, region?: number[], width: number, height: number, actionsLeft: number }>}
     */
    capture(chatId, callOptions = {}) {
      const call = openCall(callOptions.signal);
      return runCall(call, async () => {
        if (!shots) throw failure('desktop-failed', 500);
        const first = precheck(chatId, 'view');
        if (first.paused && first.pausedBy === 'agent') await resumeAgent(first);
        await waitResumed(first, call);
        call.check();
        return enqueue(chatId, async (g) => {
          call.check();
          // Paused while this call waited in the queue: it gets the same wait for Resume as a call admitted during the pause.
          if (g.paused) { await waitResumed(g, call); call.check(); }
          gate(g, chatId, 'view');
          limitReached(g);
          await checkMonitor(g);
          call.check();
          gate(g, chatId, 'view');
          const { mode = 'image', target, since, ocr = false } = callOptions;
          const revision = g.revision;
          const checkCapture = () => {
            call.check();
            gate(g, chatId, 'view');
            if (revision !== g.revision) throw failure('screenshot-required', 409);
          };
          let region = callOptions.region;
          if (!['auto', 'wireframe', 'image'].includes(mode) || (region && target) || ((region || target) && mode !== 'image')) throw failure('invalid-input');
          if (region !== undefined) validateRegion(region);
          if (typeof ocr !== 'boolean' || (ocr && mode === 'wireframe')) throw failure('invalid-input');
          if ((mode === 'wireframe' || ocr) && !g.wireframe) throw failure('wireframe-disabled', 409);
          let base;
          if (since !== undefined) {
            if (mode === 'wireframe') currentTree(g, since);
            else {
              if (mode !== 'image' || region || target) throw failure('invalid-input');
              base = imageBase(g, since);
            }
          }
          if (target) region = resolveTarget(g, target);
          const maxSize = Math.min(callOptions.maxSize ?? base?.maxSize ?? (mode === 'auto' ? 960 : DESKTOP_SHOT_MAX_EDGE), DESKTOP_SHOT_MAX_EDGE);
          g.used += 1;
          let frame, baseline, recognition;
          try {
            if (target) await verifyTarget(g, target);
            if (mode !== 'image') {
              const tree = g.wireframe ? await service.wireframe(g.owner, g.sessionId) : null;
              checkCapture();
              if (tree?.nodes?.length > (mode === 'auto' ? 1 : 0)) {
                const id = randomBytes(16).toString('hex');
                const previous = since !== undefined ? currentTree(g, since) : null;
                let nodes = tree.nodes.map((node, i) => ({ id: i + 1, ...node }));
                let delta;
                if (previous && previous.identity === tree.identity && previous.pid === tree.pid &&
                    previous.width === tree.width && previous.height === tree.height) {
                  nodes = nodes.filter(({ id, ...node }) => JSON.stringify(previous.nodes[id - 1]) !== JSON.stringify(node));
                  delta = { base: since, count: tree.nodes.length };
                }
                g.shot = { id, tree, takenAt: monotonic() };
                g.needScreenshot = false;
                audit.record({ chatId, consentId: g.id, op: 'wireframe', result: 'ok' });
                if (g.used >= g.actions) scheduleLimitEnd(g);
                return { id, width: tree.width, height: tree.height, nodes, delta, actionsLeft: g.actions - g.used };
              }
              if (mode === 'wireframe') throw failure('wireframe-unavailable', 409);
            }
            checkCapture();
            frame = await service.frame(g.owner, g.sessionId, { quality: region ? 90 : 75, maxSize: region ? 2560 : maxSize, force: true });
            if (region && frame.jpeg) {
              const crop = await cropFrame(frame.jpeg, region, maxSize);
              frame = crop;
              region = crop.region;
            } else if (frame.jpeg) {
              baseline = frame.jpeg;
              if (base) {
                checkCapture();
                frame = await changedFrame(base.baseline, baseline, maxSize);
                checkCapture();
                imageBase(g, since);
                if (frame.unchanged) {
                  audit.record({ chatId, consentId: g.id, op: 'screenshot', result: 'ok' });
                  if (g.used >= g.actions) scheduleLimitEnd(g);
                  return { id: since, unchanged: true, width: base.width, height: base.height, actionsLeft: g.actions - g.used };
                }
                region = frame.region;
              }
            }
            if (ocr && frame.jpeg) {
              checkCapture();
              recognition = await readWords(frame.jpeg);
            }
          } catch (err) {
            if (g.used >= g.actions && !g.ending) void api.endGrant('limit');
            audit.record({ chatId, consentId: g.id, op: mode === 'wireframe' ? 'wireframe' : 'screenshot', result: text(err?.code, 64) || 'error' });
            if (err?.code === 'desktop-unavailable') {
              g.needScreenshot = true;
              await protectiveRelease(g);
            }
            throw err;
          }
          // A frame that arrives after a cancel, a deadline or the end of the consent is dropped unwritten.
          checkCapture();
          if (!frame?.jpeg) throw failure('capture-failed', 502);
          const saved = shots.save({ chatId, consentId: g.id, jpeg: frame.jpeg });
          g.shot = { baseline, maxSize, region, id: saved.id, width: saved.width, height: saved.height, takenAt: monotonic() };
          g.needScreenshot = false;
          audit.record({ chatId, consentId: g.id, op: 'screenshot', result: 'ok' });
          // The last unit of the limit ends the consent after a short grace, so the image can still be read.
          if (g.used >= g.actions) scheduleLimitEnd(g);
          return { ...saved, ...(ocr ? { ocr: recognition } : {}), ...(region ? { region } : {}), actionsLeft: Math.max(0, g.actions - g.used) };
        }, first);
      });
    },

    /**
     * One input action of the tools. Pointer actions carry pixel coordinates of the screenshot `shotId`
     * names; the screenshot must be the latest one, taken after the last resume and at most 60 s ago.
     * @param {string} chatId
     * @param {{ op: string, shotId?: string, x?: number, y?: number, x2?: number, y2?: number, button?: string, double?: boolean, delta?: number, text?: string, key?: number, modifiers?: number[] }} input
     * @param {{ signal?: AbortSignal }} [callOptions]
     * @returns {Promise<{ ok: true, actionsLeft: number }>}
     */
    perform(chatId, input, callOptions = {}) {
      const action = parseAgentAction(input);
      const call = openCall(callOptions.signal);
      return runCall(call, async () => {
        const first = precheck(chatId, 'control');
        // Coordinates and focus from before the agent's own pause are stale.
        if (first.paused && first.pausedBy === 'agent') throw failure('screenshot-required', 409);
        await waitResumed(first, call);
        call.check();
        return enqueue(chatId, async (g) => {
          call.check();
          if (g.paused) { await waitResumed(g, call); call.check(); }
          gate(g, chatId, 'control');
          const planned = resolveAction(g, action);
          limitReached(g);
          const lead = service.announce(g.owner, g.sessionId, describeAction(g, action, planned));
          // The person sees where the agent goes before anything happens; everything below is checked after that.
          if (lead) { await new Promise((resolve) => { setT(() => resolve(undefined), lead); }); call.check(); gate(g, chatId, 'control'); }
          await checkMonitor(g);
          call.check();
          gate(g, chatId, 'control');
          // Re-evaluated after the awaits above: the screenshot may have aged out or a resume may have intervened.
          if ('target' in action && action.target) {
            await verifyTarget(g, action.target);
            call.check();
            gate(g, chatId, 'control');
          }
          const resolved = resolveAction(g, action);
          const steps = planAction(resolved);
          const list = apps(g.workspaceKey);
          const row = auditRow(g, resolved);
          let sent = 0;
          let ended = false;
          // Input that was already sent when the call is cancelled or times out has an unknown outcome: release it
          // and end the consent right away, without waiting for the (possibly hung) helper to answer that command.
          const uncertain = (why) => {
            if (ended) return;
            ended = true;
            audit.record({ ...row, result: 'uncertain', reason: why });
            void api.endGrant('uncertain');
          };
          call.hooks.add(() => { if (sent > 0) uncertain(text(call.error?.code, 32)); });
          // With an allow-list the foreground window is checked before the first step of any kind, so a denied
          // click or drag neither moves the cursor nor spends a unit of the limit.
          if (list.length) {
            const name = await service.foreground(g.owner, g.sessionId);
            call.check();
            gate(g, chatId, 'control');
            if (!list.includes(name)) { audit.record({ ...row, result: 'app-not-allowed' }); throw failure('app-not-allowed', 403); }
          }
          try {
            for (const event of steps) {
              call.check();
              gate(g, chatId, 'control');
              if (list.length && isStateChanging(event)) {
                const name = await service.foreground(g.owner, g.sessionId);
                call.check();
                gate(g, chatId, 'control');
                if (!list.includes(name)) throw failure('app-not-allowed', 403);
              }
              if (sent === 0) g.used += 1;
              sent += 1;
              // No await between the checks above and this write.
              await service.input(g.owner, g.sessionId, event);
            }
          } catch (err) {
            if (sent > 0 && call.error) { uncertain(text(call.error.code, 32)); throw err; }
            if (ended) throw err;
            audit.record({ ...row, result: text(err?.code, 64) || 'error' });
            if (err?.code === 'desktop-unavailable') g.needScreenshot = true;
            // Anything that was sent may have left a key or button down.
            if (sent > 0) await protectiveRelease(g);
            throw err;
          }
          // Everything was sent, but the caller was already told "timeout" or "cancelled": the outcome is unknown.
          if (call.error) { uncertain(text(call.error.code, 32)); throw call.error; }
          audit.record({ ...row, result: 'ok' });
          if (g.used >= g.actions) void api.endGrant('limit');
          return { ok: true, actionsLeft: Math.max(0, g.actions - g.used) };
        }, first);
      });
    },

    dispose() {
      clearT(unlockTimer);
      shots?.purgeAll();
      for (const entry of [...pending.values()]) settleCard(entry, 'deny');
      setDesktopLockProvider(null);
    },
  };

  // ---- internals ----------------------------------------------------------------------------

  function liveGrant(ownerSessionId) {
    if (!grant || grant.starting || grant.ending) throw failure('desktop-no-consent', 409);
    if (!ownerSessionId || !isOwnerActive(ownerSessionId)) throw failure('forbidden', 403);
    return grant;
  }

  async function confirmRelock(entry, relock) {
    let locked = false;
    try { locked = (await relock()) === true; } catch { /* Release the agent even on lock failure. */ }
    audit.record({ chatId: entry.chatId, consentId: entry.id, op: 'relock', result: locked ? 'ok' : 'unconfirmed' });
    return locked;
  }

  async function startGrant(entry, { level, minutes, actions, ownerSessionId, wireframe, chooseSource, allMonitors }) {
    let startedAt = now();
    const owner = `agent:${entry.chatId}`;
    let until = startedAt + minutes * 60000;
    let relock = null;
    let started;
    let starting = null;
    try {
      // Reserve the slot first, so a second answer cannot start another session.
      grant = { id: entry.id, askOnce: entry.askOnce, starting: true, chatId: entry.chatId, workspaceKey: entry.workspaceKey, ownerSessionId, abort: '' };
      starting = grant;
      if (entry.target) {
        const valid = () => grant === starting && !starting.abort && pending.has(entry.id) && entry.expiresAt > now()
          && lockState === 'inactive' && isOwnerActive(ownerSessionId) && permitted(entry)
          && service.status('agent:probe').enabled && service.status('agent:probe').session === 'none';
        relock = await options.requestUnlock?.(entry, valid);
        if (typeof entry.relockConfirmed === 'boolean') {
          audit.record({ chatId: entry.chatId, consentId: entry.id, op: 'relock', result: entry.relockConfirmed ? 'ok' : 'unconfirmed' });
        }
        if (!relock || !valid()) throw failure(entry.unlockExpired ? 'desktop-unlock-expired' : 'desktop-unavailable', 423);
        entry.stage = 'starting';
        startedAt = now();
        until = startedAt + minutes * 60000;
      }
      started = await service.start(owner, { agent: true, agentUntil: until, keepAwake: entry.keepAwake, chooseSource, wireframe, view: level === 'view',
        // A screen picked in the system dialog is already the owner's choice.
        mainMonitor: !allMonitors && !chooseSource });
    } catch (err) {
      if (relock) entry.relockConfirmed = await confirmRelock(entry, relock);
      grant = null;
      if (entry.unlockDenied) settleCard(entry, 'deny');
      else settleCard(entry, 'error', text(err?.code, 64) || 'desktop-failed');
      return { ok: false, status: err?.status || 502, error: text(err?.code, 64) || 'desktop-failed' };
    }
    // A chat delete/archive, logout or policy change that arrived while the helper was starting.
    if (!starting.abort && (!pending.has(entry.id) || !isOwnerActive(ownerSessionId) || !permitted(starting))) starting.abort = 'revoked';
    if (starting.abort) {
      await service.stopOwner(owner, 'aborted').catch(() => {});
      if (relock) entry.relockConfirmed = await confirmRelock(entry, relock);
      grant = null;
      settleCard(entry, 'deny');
      audit.record({ chatId: entry.chatId, consentId: entry.id, op: 'end', result: 'ok', reason: starting.abort });
      return { ok: false, status: 409, error: 'desktop-no-consent' };
    }
    const g = {
      id: entry.id, chatId: entry.chatId, workspaceKey: entry.workspaceKey, workspaceLabel: entry.workspaceLabel, requestedLevel: entry.requestedLevel,
      relock, askOnce: entry.askOnce, owner, sessionId: started.id, ownerSessionId, level, startedAt, until, actions, used: 0,
      wireframe, revision: 0, paused: false, pausedBy: '', ending: false, monitor: '', needScreenshot: true, timer: null, unsubscribe: null,
      waiters: new Set(), shot: null, limitTimer: null,
    };
    grant = g;
    if (level === 'control') {
      lockChatId = entry.chatId;
      setLock('active');
      try { await service.control(owner, g.sessionId, true); } catch (err) { void cut(g, 'helper-lost', true); settleCard(entry, 'error', text(err?.code, 64) || 'desktop-failed'); return { ok: false, status: 502, error: text(err?.code, 64) || 'desktop-failed' }; }
    }
    // Bind the monitor chosen at session start (best effort: a helper without a catalog binds nothing).
    try { g.monitor = monitorSignature(await service.displays(owner, g.sessionId)); } catch {
      // Without a readable picture the consent could not be tied to a monitor: do not run it.
      void cut(g, 'monitor-unverified', true); settleCard(entry, 'error', 'desktop-monitor-unverified');
      return { ok: false, status: 502, error: 'desktop-monitor-unverified' };
    }
    if (grant !== g || g.ending || !pending.has(entry.id) || !service.holds(owner, g.sessionId) || !permitted(g) || !isOwnerActive(ownerSessionId)) {
      if (grant === g) await api.endGrant('revoked');
      settleCard(entry, 'deny');
      return { ok: false, status: 409, error: 'desktop-no-consent' };
    }
    g.timer = setT(() => { void api.endGrant('expired'); }, Math.max(0, until - now()));
    g.timer?.unref?.();
    g.unsubscribe = service.onSessionEnd((info) => {
      if (info.owner === g.owner && info.id === g.sessionId && grant === g && !g.ending) void api.endGrant(info.reason === 'helper-lost' ? 'helper-lost' : info.reason || 'helper-lost');
    });
    entry.grantSummary = `${level} · ${minutes} min · ${actions}`;
    audit.record({ chatId: g.chatId, consentId: g.id, op: 'grant', level, count: actions, result: 'ok' });
    settleCard(entry, 'grant');
    return { ok: true, decision: 'grant', state: api.state() };
  }

  /** Gives input back to a paused consent. An owner pause that arrives meanwhile wins. */
  async function resumeGrant(g) {
    if (now() >= g.until) { void api.endGrant('expired'); throw failure('desktop-consent-expired', 410); }
    // The lock comes back before the agent gets any input.
    if (g.level === 'control') { lockGen += 1; clearT(unlockTimer); unlockTimer = null; setLock('active'); }
    try {
      if (g.level === 'control') await service.control(g.owner, g.sessionId, true);
    } catch (err) {
      void api.endGrant('helper-lost');
      throw err;
    }
    if (grant !== g || g.ending) throw failure('desktop-no-consent', 409);
    if (g.pausedBy === 'owner') { void cut(g, 'paused', false); throw failure('desktop-paused', 423); }
    g.paused = false;
    g.pausedBy = '';
    service.announcePause(g.owner, g.sessionId, false);
    g.needScreenshot = true;
    g.shot = null;
    wakeWaiters(g);
    audit.record({ chatId: g.chatId, consentId: g.id, op: 'resume', result: 'ok' });
  }

  /** Ends the agent's own pause; parallel calls share one resume. */
  function resumeAgent(g) {
    g.resuming ??= resumeGrant(g).finally(() => { g.resuming = null; });
    return g.resuming;
  }

  /**
   * Cuts the agent off. `full` ends the consent and the helper; otherwise only the input is released (pause).
   * New commands are refused from the first line (`paused` / `ending` are set synchronously by the callers).
   */
  async function cut(g, reason, full) {
    if (full) {
      g.ending = true;
      clearT(g.timer); clearT(g.limitTimer); g.unsubscribe?.();
      // The image files live exactly as long as the consent.
      shots?.purgeConsent(g.id);
      wakeWaiters(g);
      audit.record({ chatId: g.chatId, consentId: g.id, op: 'end', result: 'ok', reason, count: g.used });
    }
    if (!full) service.announcePause(g.owner, g.sessionId, true);
    const control = g.level === 'control';
    let gen = control ? (lockGen += 1) : lockGen;
    if (control) { clearT(unlockTimer); unlockTimer = null; lockChatId = g.chatId; setLock('releasing'); }
    let confirmed = false;
    // `release` may never be answered by a hung helper: after the limit the process is closed instead.
    const release = service.holds(g.owner, g.sessionId)
      ? service.control(g.owner, g.sessionId, false).then(() => { confirmed = true; }, (err) => { confirmed = !['helper-timeout', 'helper-unavailable', 'helper-exited', 'session-expired'].includes(err?.code); })
      : Promise.resolve();
    const timedOut = new Promise((resolve) => { const t = setT(() => resolve('timeout'), releaseTimeoutMs); t?.unref?.(); release.then(() => { clearT(t); resolve('released'); }); });
    const outcome = await timedOut;
    // A release that timed out or failed because the helper is gone cannot be repeated: end the consent and close
    // the process, so the lock comes off deterministically (the owner can then answer a permission).
    if ((outcome === 'timeout' || !confirmed) && !full) { full = true; g.ending = true; clearT(g.timer); clearT(g.limitTimer); g.unsubscribe?.(); shots?.purgeConsent(g.id); wakeWaiters(g); reason = 'helper-lost'; audit.record({ chatId: g.chatId, consentId: g.id, op: 'end', result: 'ok', reason }); }
    if (full) {
      // Lock comes off only after the helper confirmed `release` or its process is gone.
      await service.stopOwner(g.owner, reason).catch(() => {});
      let locked;
      const terminal = reason === 'sharing-ended' || reason === 'screen-locked';
      if (g.relock && reason !== 'takeover') {
        const relock = g.relock;
        g.relock = null;
        locked = await confirmRelock(g, relock);
        lastRequests.set(g.chatId, { outcome: 'ended', locked, ...(terminal ? { reason } : {}), at: now() });
      } else if (terminal) {
        lastRequests.set(g.chatId, { outcome: 'ended', reason, at: now() });
      }
      confirmed = true;
      if (grant === g) { grant = null; }
      // A consent that ended (also by escalation of a pause, after a resume raised the lock again) always
      // releases the lock for the CURRENT generation: no live grant must ever leave the lock up.
      if (control) { gen = (lockGen += 1); lockChatId = g.chatId; if (lockState !== 'inactive') setLock('releasing'); }
      reportEnd(g, reason, locked);
    }
    if (control && confirmed) scheduleUnlock(gen);
    else if (!control && full) setLock('inactive');
  }

  /**
   * Queues one task. `bound` is the consent the task was admitted under: when it starts, only that very consent
   * (same object and id) may run it, so a task that waited behind a blocked one can never execute on a consent
   * that was granted after Stop.
   */
  function enqueue(chatId, fn, bound = null) {
    const run = chain.then(() => {
      const g = grant;
      if (!g || g.starting) throw failure('desktop-no-consent', 409);
      if (bound && (g !== bound || g.id !== bound.id || g.ending)) throw failure('desktop-no-consent', 409);
      return fn(g);
    });
    chain = run.catch(() => {});
    return run;
  }

  /** Throws unless the consent of `chatId` may act right now. */
  function gate(g, chatId, needs) {
    if (grant !== g || g.ending || g.chatId !== chatId) throw failure('desktop-no-consent', 409);
    if (now() >= g.until) { void api.endGrant('expired'); throw failure('desktop-consent-expired', 410); }
    if (!isOwnerActive(g.ownerSessionId)) { void api.endGrant('logout'); throw failure('desktop-no-consent', 409); }
    if (!service.status('agent:probe').enabled || !permitted(g)) { void api.endGrant('policy-off'); throw failure('desktop-policy-off', 403); }
    if (g.paused) throw failure('desktop-paused', 423);
    if (needs === 'control' && g.level !== 'control') throw failure('control-disabled', 403);
    if (!service.holds(g.owner, g.sessionId)) { void api.endGrant('helper-lost'); throw failure('desktop-no-consent', 409); }
  }

  /** Picture the consent is tied to: selected monitor id plus its size. */
  function monitorSignature(display) {
    const list = Array.isArray(display?.displays) ? display.displays : [];
    const selected = text(display?.selected, 128);
    const entry = list.find((d) => d?.id === selected) || list.find((d) => d?.primary) || null;
    return `${selected || text(entry?.id, 128)}|${Number(entry?.width) || 0}x${Number(entry?.height) || 0}`;
  }

  /** Fail-closed: an unreadable or different picture ends the consent. */
  async function checkMonitor(g) {
    let signature = '';
    try { signature = monitorSignature(await service.displays(g.owner, g.sessionId)); } catch {
      void api.endGrant('monitor-unverified'); throw failure('desktop-monitor-unverified', 409);
    }
    if (signature !== g.monitor) { void api.endGrant('monitor-changed'); throw failure('desktop-monitor-changed', 409); }
  }

  const auditRow = (g, a) => ({
    chatId: g.chatId, consentId: g.id, op: text(a?.op, 16), level: g.level,
    ...(Number.isFinite(a?.x) ? { x: a.x } : {}), ...(Number.isFinite(a?.y) ? { y: a.y } : {}),
    ...(Number.isFinite(a?.x2) ? { x2: a.x2 } : {}), ...(Number.isFinite(a?.y2) ? { y2: a.y2 } : {}),
    ...(Number.isInteger(a?.key) ? { key: a.key } : {}),
    ...(typeof a?.text === 'string' ? { textLength: a.text.length } : {}),
    ...(Number.isFinite(a?.delta) ? { delta: a.delta } : {}),
  });

  // ---- stage 2 internals ----------------------------------------------------------------------

  function wakeWaiters(g) { for (const waiter of [...(g.waiters || [])]) waiter.wake(); }

  /** True when an allow-list is set on a platform that cannot enforce it. */
  function appsGuarded(workspaceKey) {
    return apps(workspaceKey).length > 0 && service.status('agent:probe').platform === 'linux';
  }

  /**
   * Starts the clock of one tool call: cancellation signal and the total budget. `call.error` is set exactly
   * once (the first of cancel and deadline), `call.dead` rejects with it, and `check()` throws it. Everything
   * that can still send input calls `check()` directly before the write.
   */
  function openCall(signal) {
    const started = monotonic();
    /** @type {any} */
    const call = { started, deadlineAt: started + budgetMs, error: null, hooks: new Set(), timer: null, onAbort: null, reject: null, dead: null };
    call.dead = new Promise((_, reject) => { call.reject = reject; });
    call.dead.catch(() => {});
    call.fail = (err) => {
      if (call.error) return;
      call.error = err;
      for (const hook of [...call.hooks]) { try { hook(); } catch { /* A hook never fails the call. */ } }
      call.reject(err);
    };
    call.check = () => {
      if (!call.error && monotonic() >= call.deadlineAt) call.fail(failure('desktop-timeout', 504));
      if (call.error) throw call.error;
    };
    call.close = () => {
      clearT(call.timer);
      call.hooks.clear();
      if (signal && call.onAbort) signal.removeEventListener('abort', call.onAbort);
    };
    call.timer = setT(() => call.fail(failure('desktop-timeout', 504)), budgetMs);
    call.timer?.unref?.();
    if (signal) {
      call.onAbort = () => call.fail(failure('desktop-cancelled', 499));
      if (signal.aborted) call.onAbort(); else signal.addEventListener('abort', call.onAbort, { once: true });
    }
    return call;
  }

  /** Runs the work and answers at the first of its result, a cancel or the deadline (never waiting for the helper). */
  async function runCall(call, work) {
    try { return await Promise.race([work(), call.dead]); } finally { call.close(); }
  }

  /** The consent of `chatId` as seen before queueing; a paused one is still returned (the caller may wait for it). */
  function precheck(chatId, needs) {
    const g = grant;
    if (!g || g.starting || g.ending || g.chatId !== chatId) throw failure('desktop-no-consent', 409);
    if (needs === 'control' && g.level !== 'control') throw failure('control-disabled', 403);
    if (needs === 'control' && appsGuarded(g.workspaceKey)) throw failure('desktop-apps-unsupported', 403);
    return g;
  }

  /**
   * A paused consent keeps a call waiting for "Resume" until 20 s after the call was accepted (monotonic, never
   * reset). Resume, the end of the consent, a cancel and the timer race for ONE outcome; the loser does nothing.
   */
  function waitResumed(g, call) {
    if (!g.paused) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const waiter = { wake: () => finish(resolve) };
      const onFail = () => finish(() => reject(call.error));
      const timer = setT(() => finish(() => reject(failure('desktop-paused', 423))), Math.max(0, call.started + pauseWaitMs - monotonic()));
      timer?.unref?.();
      function finish(settle) {
        if (done) return;
        done = true;
        clearT(timer);
        g.waiters.delete(waiter);
        call.hooks.delete(onFail);
        settle();
      }
      g.waiters.add(waiter);
      call.hooks.add(onFail);
      if (call.error) onFail();
    });
  }

  function limitReached(g) {
    if (g.used + 1 > g.actions) { void api.endGrant('limit'); throw failure('desktop-limit', 429); }
  }

  function scheduleLimitEnd(g) {
    if (g.limitTimer) return;
    g.limitTimer = setT(() => { void api.endGrant('limit'); }, limitGraceMs);
    g.limitTimer?.unref?.();
  }

  /** Releases held keys and buttons after a failure; never cancelled by a call's signal. */
  async function protectiveRelease(g) {
    try { await service.input(g.owner, g.sessionId, { type: 'release' }); } catch { /* The session may be gone already. */ }
  }

  const isStateChanging = (event) => (event.type === 'pointer' && ['down', 'wheel'].includes(event.action))
    || event.type === 'text' || (event.type === 'key' && event.down === true);

  function imageBase(g, id) {
    const shot = g.shot;
    if (!shot?.baseline || shot.id !== id || g.needScreenshot || monotonic() - shot.takenAt > maxShotAgeMs || !shots?.get(id)) {
      throw failure('screenshot-required', 409);
    }
    return shot;
  }

  function currentTree(g, id) {
    const shot = g.shot;
    if (!shot?.tree || !g.wireframe || shot.id !== id || g.needScreenshot || monotonic() - shot.takenAt > maxShotAgeMs) {
      throw failure('screenshot-required', 409);
    }
    return shot.tree;
  }

  function resolveTarget(g, target) {
    return targetRegion(currentTree(g, target.shot_id), target);
  }

  /** What the markers on the real screen show: positions, the control's name and outline, never typed text or keys. */
  function describeAction(g, action, resolved) {
    const { op, x, y, x2, y2, button, double } = resolved;
    const named = action.target ? { box: resolveTarget(g, action.target), name: text(targetNode(g.shot.tree, action.target).name, 60) } : {};
    return { op, x, y, x2, y2, button, double, ...named };
  }

  async function verifyTarget(g, target) {
    resolveTarget(g, target);
    const tree = await service.wireframe(g.owner, g.sessionId);
    resolveTarget(g, target);
    if (!tree || JSON.stringify(tree) !== JSON.stringify(g.shot.tree)) {
      g.shot = null;
      g.needScreenshot = true;
      throw failure('element-changed', 409);
    }
  }

  /**
   * Pixel coordinates of a screenshot become the 0..1 coordinates of the helper. The screenshot has to be the
   * latest one of this consent, taken after the last resume and at most `maxShotAgeMs` ago; anything else
   * (old, foreign, unknown) is `screenshot-required`.
   */
  function resolveAction(g, action) {
    if (!POINTER_OPS.has(action.op)) return action;
    if (action.target) {
      const [x, y, w, h] = resolveTarget(g, action.target);
      return { ...action, x: x + w / 2, y: y + h / 2 };
    }
    const shot = g.shot;
    if (!shot || shot.tree || shot.id !== action.shotId || g.needScreenshot || monotonic() - shot.takenAt > maxShotAgeMs || !shots?.get(shot.id)) {
      throw failure('screenshot-required', 409);
    }
    const x = (value, size) => {
      if (!Number.isFinite(value) || value < 0 || value > size - 1) throw failure('invalid-input');
      return value / size;
    };
    const [left, top, width, height] = shot.region || [0, 0, 1, 1];
    const out = { ...action, x: left + width * x(action.x, shot.width), y: top + height * x(action.y, shot.height) };
    if (action.op === 'drag') { out.x2 = left + width * x(action.x2, shot.width); out.y2 = top + height * x(action.y2, shot.height); }
    return out;
  }

  service.onDisplayChange?.(() => { void api.monitorChanged(); });

  return api;
}

/**
 * Splits an agent action into validated helper events. Compound actions and text are chunked so a
 * Stop can cut them between events; text goes out in chunks of at most MAX_AGENT_TEXT_CHUNK characters.
 * @param {Record<string, any>} action
 * @returns {Array<Record<string, any>>}
 */
export function planAction(action) {
  const op = action?.op;
  const pointer = (x, y, act, button = 0, delta = 0) => validateInput({ type: 'pointer', x, y, action: act, button, ...(delta ? { delta } : {}) });
  const button = BUTTONS[action?.button ?? 'left'];
  if (button === undefined) throw failure('invalid-input');
  if (op === 'move') return [pointer(action.x, action.y, 'move')];
  if (op === 'click') {
    const once = [pointer(action.x, action.y, 'move'), pointer(action.x, action.y, 'down', button), pointer(action.x, action.y, 'up', button)];
    return action.double === true ? [...once, pointer(action.x, action.y, 'down', button), pointer(action.x, action.y, 'up', button)] : once;
  }
  if (op === 'drag') {
    return [pointer(action.x, action.y, 'move'), pointer(action.x, action.y, 'down', button),
      pointer(action.x2, action.y2, 'move'), pointer(action.x2, action.y2, 'up', button)];
  }
  if (op === 'scroll') {
    const clicks = Math.max(1, Math.min(10, Math.trunc(Math.abs(Number(action.delta))) || 1));
    const sign = Number(action.delta) < 0 ? -1 : 1;
    return [pointer(action.x, action.y, 'move'), ...Array.from({ length: clicks }, () => pointer(action.x, action.y, 'wheel', 0, sign))];
  }
  if (op === 'type') {
    if (typeof action.text !== 'string' || !action.text.length) throw failure('invalid-input');
    const chars = Array.from(action.text);
    const events = [];
    for (let i = 0; i < chars.length; i += MAX_AGENT_TEXT_CHUNK) events.push(validateInput({ type: 'text', text: chars.slice(i, i + MAX_AGENT_TEXT_CHUNK).join('') }));
    return events;
  }
  if (op === 'key') {
    const mods = Array.isArray(action.modifiers) ? action.modifiers.slice(0, 4) : [];
    const down = (key, isDown) => validateInput({ type: 'key', key, down: isDown });
    return [...mods.map((m) => down(m, true)), down(action.key, true), down(action.key, false), ...mods.slice().reverse().map((m) => down(m, false))];
  }
  throw failure('invalid-input');
}

/**
 * Validates the input of the `perform` call (before anything is queued). Pointer actions need a `shotId`
 * and pixel coordinates; the conversion to 0..1 happens against that screenshot's size.
 * @param {Record<string, any>} input
 */
export function parseAgentAction(input) {
  const op = input?.op;
  if (!['click', 'move', 'drag', 'scroll', 'type', 'key'].includes(op)) throw failure('invalid-input');
  if (POINTER_OPS.has(op)) {
    const shotId = typeof input.shotId === 'string' ? input.shotId.trim() : '';
    if (!shotId || shotId.length > 64) throw failure('screenshot-required', 409);
    if (op === 'click' && input.target) {
      if (input.x !== undefined || input.y !== undefined || input.target.shot_id !== shotId) throw failure('invalid-input');
      return { op, shotId, target: input.target, ...(input.double === true ? { double: true } : {}) };
    }
    const fields = op === 'drag' ? ['x', 'y', 'x2', 'y2'] : ['x', 'y'];
    for (const field of fields) if (!Number.isFinite(input[field])) throw failure('invalid-input');
    if (op === 'scroll' && !(Number.isInteger(input.delta) && input.delta !== 0 && Math.abs(input.delta) <= 10)) throw failure('invalid-input');
    if (input.button !== undefined && !Object.hasOwn(BUTTONS, input.button)) throw failure('invalid-input');
    return { op, shotId, x: input.x, y: input.y, ...(op === 'drag' ? { x2: input.x2, y2: input.y2 } : {}),
      ...(input.button ? { button: input.button } : {}), ...(input.double === true ? { double: true } : {}),
      ...(op === 'scroll' ? { delta: input.delta } : {}) };
  }
  if (op === 'type') {
    if (typeof input.text !== 'string' || !input.text.length || Array.from(input.text).length > MAX_AGENT_TEXT) throw failure('invalid-input');
    return { op, text: input.text };
  }
  if (!Number.isInteger(input.key)) throw failure('invalid-input');
  const modifiers = Array.isArray(input.modifiers) ? input.modifiers : [];
  if (modifiers.length > 3 || !modifiers.every((m) => [16, 17, 18].includes(m))) throw failure('invalid-input');
  return { op, key: input.key, modifiers };
}
