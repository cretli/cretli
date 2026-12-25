/**
 * Port exposure service, shared by REST and the future MCP tools. All policy,
 * hard blocks and close authorization live here so they hold whichever channel
 * calls in.
 *
 * Invariant: `close` and `reconcile` act only on rules confirmed by a ledger
 * entry. Foreign rules are reported with a suggestion and never changed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createBackend, selectBackendKind } from './backends.js';
import { foreignProxyRemoveCommand } from './commands.js';
import { findExcludedRange } from '../net-env/parsers.js';

const OWNER_RE = /^(user|chat:[^\s:]+|app:[^\s:]+|operator:[^\s:]+)$/;
/** Owners that only an agent-like caller (a chat or an external MCP operator) may hold. */
const AGENT_OWNER_RE = /^(chat|operator):/;
const HISTORY_LIMIT = 20;

/** Stable machine codes for the hard blocks. */
export const BLOCK_CODES = Object.freeze({
  invalid: 'port-invalid',
  denylisted: 'port-denylisted',
  outOfRange: 'port-out-of-range',
  loopbackOnly: 'port-loopback-only',
  windowsReserved: 'port-reserved-windows',
});

/** Probe attempts after an exposure: a fresh portproxy rule can take a moment to start listening. */
const PROBE_ATTEMPTS = 3;
const PROBE_RETRY_DELAY_MS = 500;
/**
 * Automatic close retries after a failed close: the delay doubles from the first value up to the
 * cap, so a helper that keeps failing is asked about twice an hour instead of every pass.
 */
export const CLOSE_RETRY_BASE_MS = 30_000;
export const CLOSE_RETRY_MAX_MS = 30 * 60_000;
/** Failed closes in a row after which the user is told once that a rule may still be open. */
export const CLOSE_STUCK_NOTIFY_AFTER = 5;

/** Delay before the next automatic close attempt after `failures` failures in a row. */
export function closeRetryDelayMs(failures) {
  return Math.min(CLOSE_RETRY_MAX_MS, CLOSE_RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}

/** Reachability error: the LAN interface is on a Public Windows network, outside the firewall rule's profiles. */
export const LAN_PROFILE_PUBLIC = 'network-profile-public';
/** Backends whose rule is only a promise until Windows really listens on the port. */
const PROBED_BACKENDS = new Set(['wsl-nat', 'wsl-mirrored']);
/** Backends tied to one WSL networking mode; an entry moves between them when the mode changes. */
const WSL_BACKENDS = new Set(['wsl-nat', 'wsl-mirrored']);

/**
 * The nearest port above `port` that a WSL exposure could use: inside the policy range, not
 * denylisted, not in a Windows-reserved range and not already taken (a listener or an open
 * exposure). Null when none is left.
 * @param {number} port
 * @param {{ denylist: number[], range: { min: number, max: number } }} policy
 * @param {{ start: number, end: number }[]} ranges
 * @param {Set<number>} [taken]
 */
export function suggestFreePort(port, policy, ranges, taken = new Set()) {
  for (let candidate = Math.max(port + 1, policy.range.min); candidate <= policy.range.max; candidate += 1) {
    const hit = findExcludedRange(candidate, ranges);
    if (hit) { candidate = hit.end; continue; }
    if (!policy.denylist.includes(candidate) && !taken.has(candidate)) return candidate;
  }
  return null;
}

/**
 * `operator` is the logged-in Cretli user (REST). `mcp-operator` is an external MCP client in operator
 * mode, which has no calling chat: it is treated like an agent and owns `operator:<clientId>`.
 * @typedef {{ kind: 'operator' } | { kind: 'agent', chatId: string } | { kind: 'mcp-operator', clientId: string }
 *   | { kind: 'system', reason: string }} Actor
 */

/** @param {Actor} actor */
export function actorLabel(actor) {
  if (actor.kind === 'operator') return 'user';
  if (actor.kind === 'agent') return `chat:${actor.chatId}`;
  if (actor.kind === 'mcp-operator') return `operator:${actor.clientId}`;
  return `system:${actor.reason}`;
}

/** Ledger patch that ends a streak of failed closes. */
const CLEAR_CLOSE_FAILURES = Object.freeze({
  closeFailures: undefined, closeFailingSince: undefined, nextCloseAttemptAt: undefined, closeStuckNotifiedAt: undefined,
});

const fail = (status, error, message, extra = {}) => ({ ok: false, status, error, message, ...extra });

/** Real path of a project folder; a folder that is gone keeps its resolved path. */
function folderKey(folder) {
  const resolved = path.resolve(folder);
  try { return fs.realpathSync(resolved); } catch { return resolved; }
}

const isLoopback = (addr) => /^127\./.test(addr) || addr === '::1' || addr === '[::1]';

/**
 * @param {{
 *   ledger: ReturnType<typeof import('./ledger.js').createExposureLedger>,
 *   getPolicy: () => ReturnType<typeof import('./policy.js').normalizePortExposurePolicy>,
 *   getReport: (opts?: { refresh?: boolean, stale?: boolean }) => Promise<any>,
 *   executor?: any,
 *   makeBackend?: (kind: string, report: any) => any,
 *   now?: () => number,
 *   broadcast?: (event: any) => void,
 *   probeLan?: (port: number) => Promise<{ ok: boolean, error?: string, skipped?: string }>,
 *   sleep?: (ms: number) => Promise<void>,
 *   notify?: (event: { kind: 'close-stuck', port: number, owner: string, error: string, failures: number, since: string }) => void,
 * }} deps
 */
export function createPortExposureService(deps) {
  const now = deps.now || Date.now;
  const broadcast = deps.broadcast || (() => {});
  const safeReport = async (opts) => { try { return await deps.getReport(opts); } catch { return null; } };
  const backendFor = (kind, report) => (deps.makeBackend
    ? deps.makeBackend(kind, report)
    : createBackend(kind, { executor: deps.executor || null, getWslIp: () => report?.wslAddresses?.[0] || null }));
  const helperReady = new Map();

  /** Serializes mutations so TTL sweeps, reconcile and API calls never interleave. */
  /** @type {Promise<any>} */
  let chain = Promise.resolve();
  const exclusive = (fn) => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  function checkHardBlocks(port, policy, report) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return fail(400, BLOCK_CODES.invalid, 'Port must be an integer between 1 and 65535.');
    }
    if (policy.denylist.includes(port)) {
      return fail(403, BLOCK_CODES.denylisted, `Port ${port} is on the exposure denylist.`);
    }
    if (port < policy.range.min || port > policy.range.max) {
      return fail(403, BLOCK_CODES.outOfRange, `Port ${port} is outside the allowed range ${policy.range.min}-${policy.range.max}.`);
    }
    const listeners = (report?.listeners || []).filter((l) => l.port === port);
    if (listeners.length && listeners.every((l) => isLoopback(l.address))) {
      return fail(409, BLOCK_CODES.loopbackOnly, `Port ${port} listens only on 127.0.0.1. Change the application bind address (for example 0.0.0.0) first.`);
    }
    const reserved = report?.platform === 'wsl2' ? findExcludedRange(port, report.excludedPorts) : null;
    if (reserved) {
      const taken = new Set([...(report.listeners || []).map((l) => l.port), ...deps.ledger.open().map((e) => e.port)]);
      const suggestedPort = suggestFreePort(port, policy, report.excludedPorts, taken);
      return fail(409, BLOCK_CODES.windowsReserved,
        `Port ${port} is in the Windows reserved range ${reserved.start}-${reserved.end} (Hyper-V/WinNAT), so Windows cannot listen on it`
        + ' and the LAN would get a connection refusal.'
        + (suggestedPort ? ` Restart the application on another port, for example ${suggestedPort}, and expose that one.` : ' Restart the application on a port outside the reserved ranges.'),
        { reservedRange: { start: reserved.start, end: reserved.end }, ...(suggestedPort ? { suggestedPort } : {}) });
    }
    return null;
  }

  const sleep = deps.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  /**
   * Connects to the LAN address of an active exposure and records the outcome on the entry.
   * Without a prober (or for a backend whose local probe proves nothing) the entry is unchanged.
   * An entry that left `active` loses its stale result. The ledger is written only when the
   * outcome changes, so `checkedAt` is the time the current outcome was first seen.
   * @param {any} entry
   * @param {{ attempts?: number, report?: any }} [opts]
   */
  async function probeEntry(entry, { attempts = 1, report = null } = {}) {
    if (!entry) return entry;
    if (entry.state !== 'active') {
      return entry.reachability ? (deps.ledger.patch(entry.port, { reachability: undefined }) || entry) : entry;
    }
    if (!deps.probeLan || !PROBED_BACKENDS.has(entry.backend)) return entry;
    /** @type {{ ok?: boolean, error?: string, skipped?: string }} */
    let outcome = { ok: false, error: 'probe-failed' };
    // A refusal while nothing listens in WSL says nothing about Windows: do not blame the port.
    const listening = (report?.listeners || []).some((l) => l.port === entry.port && !isLoopback(l.address));
    if (report?.availability?.listeners === true && !listening) {
      outcome = { skipped: 'not-listening' };
    } else {
      for (let i = 0; i < attempts; i += 1) {
        if (i > 0) await sleep(PROBE_RETRY_DELAY_MS);
        try { outcome = await deps.probeLan(entry.port); } catch (err) { outcome = { ok: false, error: String(err?.message || err) }; }
        if (outcome?.ok || outcome?.skipped) break;
      }
    }
    // The probe starts on this machine, so the Windows inbound firewall never sees it. On a Public
    // network the Private/Domain rule does not apply and LAN devices are refused all the same.
    if (outcome?.ok && report?.lanProfile?.category === 'Public') outcome = { ok: false, error: LAN_PROFILE_PUBLIC };
    // Nothing to dial (no LAN host) or nothing to reach (no listener): unknown, never a failure.
    const state = outcome?.skipped ? 'unknown' : (outcome?.ok ? 'reachable' : 'unreachable');
    const error = outcome?.skipped || (outcome?.ok ? undefined : String(outcome?.error || 'probe-failed'));
    const prev = entry.reachability;
    if (prev && prev.state === state && prev.error === error) return entry;
    const reachability = { state, checkedAt: new Date(now()).toISOString(), ...(error ? { error } : {}) };
    const patched = deps.ledger.patch(entry.port, { reachability }) || entry;
    if (prev?.state !== state) broadcast({ type: 'portExposuresChanged', reason: 'reachability', port: entry.port });
    return patched;
  }

  /** Closes one ledger entry through its backend and records the actor. */
  async function closeEntry(entry, actor, closeReason) {
    const report = await safeReport();
    const backend = backendFor(entry.backend, report);
    const result = await backend.close(entry.port, { entry });
    if (result.error) {
      // The rule may still exist; keep the entry so it stays managed and retryable, but back off:
      // a helper that fails the same way every pass gains nothing from a retry every 30 s.
      const failures = (Number(entry.closeFailures) || 0) + 1;
      const at = now();
      const patch = {
        lastError: result.error,
        closeFailures: failures,
        closeFailingSince: entry.closeFailingSince || new Date(at).toISOString(),
        nextCloseAttemptAt: new Date(at + closeRetryDelayMs(failures)).toISOString(),
      };
      // Told once per failing streak; a success or a new streak starts over.
      const notifyNow = failures >= CLOSE_STUCK_NOTIFY_AFTER && !entry.closeStuckNotifiedAt;
      if (notifyNow) patch.closeStuckNotifiedAt = new Date(at).toISOString();
      deps.ledger.patch(entry.port, patch);
      if (notifyNow) {
        try {
          deps.notify?.({ kind: 'close-stuck', port: entry.port, owner: entry.owner, error: result.error, failures, since: patch.closeFailingSince });
        } catch { /* A notification problem never blocks the ledger. */ }
        broadcast({ type: 'portExposuresChanged', reason: 'close-stuck', port: entry.port });
      }
      return fail(502, 'close-failed', `Could not remove the rule for port ${entry.port}: ${result.error}`, {
        commands: result.commands, closeFailures: failures, nextCloseAttemptAt: patch.nextCloseAttemptAt,
      });
    }
    const requestedBy = entry.closeRequestedBy || actorLabel(actor);
    if (result.state === 'pending_manual') {
      // Cretli did not remove the rule: keep the entry open (so TTL and reconcile still see it)
      // and wait for diagnostics to confirm the removal. Repeated calls refresh the commands.
      const pending = deps.ledger.patch(entry.port, {
        state: 'close_pending',
        closeRequestedAt: entry.closeRequestedAt || new Date(now()).toISOString(),
        closeRequestedBy: requestedBy,
        closeReason: entry.closeReason || closeReason,
        commands: result.commands,
        lastError: undefined,
        ...CLEAR_CLOSE_FAILURES,
      });
      broadcast({ type: 'portExposuresChanged', reason: 'close-pending', port: entry.port });
      return { ok: true, entry: pending, closeState: 'pending_manual', commands: result.commands };
    }
    return finalizeClose(entry, requestedBy, entry.closeReason || closeReason, result);
  }

  /** Marks the entry closed and records who asked for it. */
  function finalizeClose(entry, closedBy, closeReason, result = { commands: [] }) {
    const closed = deps.ledger.patch(entry.port, {
      state: 'closed',
      closedAt: new Date(now()).toISOString(),
      closedBy,
      closeReason,
      commands: undefined,
      lastError: undefined,
      ...CLEAR_CLOSE_FAILURES,
    });
    broadcast({ type: 'portExposuresChanged', reason: 'closed', port: entry.port });
    return { ok: true, entry: closed, closeState: 'closed', commands: result.commands };
  }

  /**
   * True only when diagnostics positively show the rule is absent. Portproxy is the one
   * observable (NAT / manual); other backends stay pending until an executor closes them.
   */
  function isRuleGone(entry, report) {
    if (!['wsl-nat', 'manual'].includes(entry.backend)) return false;
    if (report?.availability?.portproxy !== true) return false;
    return !(report.portproxy || []).some((r) => r.listenPort === entry.port && (r.listenAddress === '0.0.0.0' || r.listenAddress === '*'));
  }

  /**
   * A new exposure may take over an open entry that no longer serves anyone: past its TTL
   * (the close failed, so the sweep keeps retrying it) or in `drift` (the rule is gone or
   * points at a stale address). The same requester may also retry its own `pending_manual`
   * entry the helper failed on (`lastError`): it never became active. One without `lastError`
   * waits for the operator to run the commands, and another owner cannot take a failed one
   * over (or extend its TTL). A live entry and a pending manual close are never taken over.
   * @param {any} entry
   * @param {string} owner the requester of the new exposure
   */
  function isSupersedable(entry, owner) {
    if (entry.state === 'close_pending') return false;
    if (entry.expiresAt && Date.parse(entry.expiresAt) <= now()) return true;
    if (entry.state === 'pending_manual') return entry.owner === owner && Boolean(entry.lastError);
    return entry.state === 'drift';
  }

  /**
   * Moves an open entry to the backend of the current WSL networking mode (nat <-> mirrored).
   * A NAT entry left as is would be "repaired" in mirrored mode with a portproxy to the host's own
   * address, and that listener holds the port WSL shares with Windows (EADDRINUSE). The old
   * backend's rule is removed first, then the new one is created; the owner and TTL are kept.
   * Commands that still need an operator (no helper) are kept on the entry.
   */
  async function migrateEntry(entry, toKind, report) {
    const fromKind = entry.backend;
    const attempt = async (fn) => {
      try { return await fn(); } catch (err) { return { state: 'pending_manual', commands: [], error: String(err?.message || err) }; }
    };
    const closed = await attempt(() => backendFor(fromKind, report).close(entry.port, { entry }));
    const exposed = await attempt(() => backendFor(toKind, report).expose(entry.port, { owner: entry.owner }));
    const commands = [
      ...(closed.state === 'closed' ? [] : closed.commands || []),
      ...(exposed.state === 'active' ? [] : exposed.commands || []),
    ];
    deps.ledger.patch(entry.port, {
      backend: toKind,
      state: exposed.state,
      // A mirrored rule has no target: the stale NAT address must not survive the switch.
      targetIp: exposed.targetIp || undefined,
      commands: commands.length ? commands : undefined,
      lastError: closed.error || exposed.error || undefined,
      reachability: undefined,
      migratedFrom: fromKind,
      migratedAt: new Date(now()).toISOString(),
    });
  }

  const service = {
    /**
     * Hard blocks only (denylist, range, loopback-only), no side effects. Lets a caller refuse
     * before asking a user for consent.
     * @param {number} port
     */
    precheck: async (port) => checkHardBlocks(Number(port), deps.getPolicy(), await safeReport({ refresh: true })),

    /**
     * @param {{ port: number, reason?: string, ttlMs?: number, owner?: string, workspaceFolder?: string }} input
     *   `workspaceFolder`: project of an `app:<id>` owner; app ids are unique only within one project.
     * @param {Actor} actor
     * @param {{ consented?: boolean }} [opts] `consented`: the user approved this agent call (policy `ask`);
     *   hard blocks and `never` still apply.
     */
    expose: (input, actor, opts = {}) => exclusive(async () => {
      const policy = deps.getPolicy();
      const port = Number(input?.port);
      let owner;
      let workspace = '';
      if (actor.kind === 'agent' || actor.kind === 'mcp-operator') {
        const id = actor.kind === 'agent' ? actor.chatId : actor.clientId;
        if (!id || (actor.kind === 'mcp-operator' && !/^[^\s:]+$/.test(id))) return fail(400, 'actor-invalid', 'Agent context needs a chat or client id.');
        if (policy.agentMode === 'never') return fail(403, 'agent-exposure-disabled', 'Policy does not let agents expose ports.');
        if (policy.agentMode === 'ask' && opts.consented !== true) return fail(403, 'agent-approval-required', 'An operator must approve or perform this exposure.');
        owner = actorLabel(actor);
      } else {
        owner = input?.owner || 'user';
        if (!OWNER_RE.test(owner) || AGENT_OWNER_RE.test(owner)) {
          return fail(400, 'owner-invalid', 'Owner must be "user" or "app:<id>".');
        }
        if (owner.startsWith('app:') && input?.workspaceFolder !== undefined) {
          if (typeof input.workspaceFolder !== 'string' || !path.isAbsolute(input.workspaceFolder)) {
            return fail(400, 'workspace-invalid', 'workspaceFolder must be an absolute path.');
          }
          workspace = folderKey(input.workspaceFolder);
        }
      }
      const report = await safeReport({ refresh: true });
      const blocked = checkHardBlocks(port, policy, report);
      if (blocked) return blocked;
      const existing = deps.ledger.get(port);
      if (existing && !isSupersedable(existing, owner)) {
        const until = existing.expiresAt ? ` until ${existing.expiresAt}` : '';
        return fail(409, 'already-exposed', `Port ${port} is already exposed by ${existing.owner} (${existing.state}${until}).`, {
          exposure: { owner: existing.owner, state: existing.state, expiresAt: existing.expiresAt || null },
        });
      }

      const requested = Number(input?.ttlMs);
      const ttlMs = Number.isFinite(requested) && requested > 0 ? Math.min(requested, policy.maxTtlMs) : policy.defaultTtlMs;
      const kind = selectBackendKind(report, policy.backend);
      const result = await backendFor(kind, report).expose(port, { owner });
      const createdAt = new Date(now()).toISOString();
      if (existing) {
        // The stale entry stays in the audit trail; the new exposure takes over the same rule.
        deps.ledger.patch(port, {
          state: 'closed', closedAt: createdAt, closedBy: actorLabel(actor), closeReason: 'superseded', commands: undefined,
        });
      }
      const recorded = deps.ledger.put({
        port,
        backend: kind,
        owner,
        ...(workspace ? { workspace } : {}),
        createdBy: actorLabel(actor),
        reason: String(input?.reason || '').slice(0, 300),
        createdAt,
        expiresAt: new Date(now() + ttlMs).toISOString(),
        state: result.state,
        ...(result.targetIp ? { targetIp: result.targetIp } : {}),
        ...(result.commands?.length ? { commands: result.commands } : {}),
        ...(result.error ? { lastError: result.error } : {}),
      });
      broadcast({ type: 'portExposuresChanged', reason: 'exposed', port });
      // A written rule is not proof: Windows may still refuse the port (reserved range, stale proxy).
      const entry = await probeEntry(recorded, { attempts: PROBE_ATTEMPTS, report });
      return {
        ok: true, entry, commands: result.commands || [], alternatives: result.alternatives || [],
        ...(existing ? { superseded: { owner: existing.owner, state: existing.state, expiresAt: existing.expiresAt || null } } : {}),
      };
    }),

    /**
     * @param {number} port
     * @param {Actor} actor
     */
    close: (port, actor) => exclusive(async () => {
      const entry = deps.ledger.get(Number(port));
      if (!entry) {
        return fail(404, 'not-in-ledger', `Port ${port} has no Cretli exposure. Rules that are not in the ledger are never closed by Cretli.`);
      }
      if ((actor.kind === 'agent' || actor.kind === 'mcp-operator') && entry.owner !== actorLabel(actor)) {
        return fail(403, 'close-forbidden', actor.kind === 'agent'
          ? 'An agent can close only exposures owned by its own chat.'
          : 'An external MCP operator can close only exposures it created itself.');
      }
      return closeEntry(entry, actor, 'requested');
    }),

    /**
     * Closes every open exposure owned by the app (called when the app stops). An entry recorded for
     * the same app id in another project stays open; one without a project closes on any match.
     * @param {string} appId
     * @param {string} [workspaceDir] project folder of the stopped app
     */
    closeForApp: (appId, workspaceDir) => exclusive(async () => {
      const closed = [];
      const workspace = workspaceDir ? folderKey(workspaceDir) : '';
      const owned = deps.ledger.open().filter((e) => e.owner === `app:${appId}` && e.state !== 'close_pending'
        && (!workspace || !e.workspace || e.workspace === workspace));
      for (const entry of owned) {
        const r = await closeEntry(entry, { kind: 'system', reason: `app-stop:${appId}` }, 'app-stopped');
        if (r.ok) closed.push(entry.port);
      }
      return { ok: true, closed };
    }),

    /** Closes every open exposure owned by the chat (called when the chat is archived). */
    closeForChat: (chatId) => exclusive(async () => {
      const closed = [];
      for (const entry of deps.ledger.open().filter((e) => e.owner === `chat:${chatId}` && e.state !== 'close_pending')) {
        const r = await closeEntry(entry, { kind: 'system', reason: `chat-archived:${chatId}` }, 'chat-archived');
        if (r.ok) closed.push(entry.port);
      }
      return { ok: true, closed };
    }),

    /** Closes entries past their TTL. */
    sweepExpired: () => exclusive(async () => {
      const closed = [];
      for (const entry of deps.ledger.open()) {
        // After a failed close the next automatic attempt waits for its backoff slot.
        const waiting = entry.nextCloseAttemptAt && Date.parse(entry.nextCloseAttemptAt) > now();
        if (entry.state !== 'close_pending' && !waiting && entry.expiresAt && Date.parse(entry.expiresAt) <= now()) {
          const r = await closeEntry(entry, { kind: 'system', reason: 'ttl' }, 'expired');
          if (r.ok) closed.push(entry.port);
        }
      }
      return { ok: true, closed };
    }),

    /**
     * Rewrites rules for ledger entries after an address change and recreates or
     * flags missing ones. Updates for ports outside the ledger are discarded.
     */
    reconcile: () => exclusive(async () => {
      const report = await safeReport({ refresh: true });
      const all = deps.ledger.open();
      const changed = [];
      // Entries waiting for a manual removal are confirmed gone by diagnostics, never repaired.
      for (const entry of all.filter((e) => e.state === 'close_pending')) {
        if (isRuleGone(entry, report)) {
          finalizeClose(entry, entry.closeRequestedBy || 'system:reconcile', entry.closeReason || 'requested');
          changed.push(entry.port);
        }
      }
      let entries = all.filter((e) => e.state !== 'close_pending');
      if (report?.platform === 'wsl2' && entries.some((e) => WSL_BACKENDS.has(e.backend))) {
        if (report.networkingMode !== 'nat' && report.networkingMode !== 'mirrored') {
          // `none` (failed network setup) or unknown: the reported addresses are no forwarding
          // target, so WSL rules are left alone until the mode is known again.
          entries = entries.filter((e) => !WSL_BACKENDS.has(e.backend));
        } else {
          const current = selectBackendKind(report, deps.getPolicy().backend);
          if (WSL_BACKENDS.has(current)) {
            const kept = [];
            for (const entry of entries) {
              if (!WSL_BACKENDS.has(entry.backend) || entry.backend === current) { kept.push(entry); continue; }
              await migrateEntry(entry, current, report);
              changed.push(entry.port);
            }
            entries = kept;
          }
        }
      }
      const byBackend = new Map();
      for (const e of entries) byBackend.set(e.backend, [...(byBackend.get(e.backend) || []), e]);
      for (const [kind, group] of byBackend) {
        const backend = backendFor(kind, report);
        const remaining = [];
        for (const entry of group) {
          // These backends only report executor errors, apart from the local IP check.
          const helperFailure = ['wsl-nat', 'wsl-mirrored'].includes(kind)
            && entry.state === 'pending_manual' && entry.lastError && entry.lastError !== 'wsl-ip-unknown';
          if (!helperFailure) { remaining.push(entry); continue; }
          const policy = deps.getPolicy();
          if ((entry.expiresAt && Date.parse(entry.expiresAt) <= now())
            || checkHardBlocks(entry.port, policy, report)
            || (AGENT_OWNER_RE.test(entry.owner) && policy.agentMode === 'never')
            || (kind === 'wsl-nat' && !report?.wslAddresses?.[0])) continue;
          let result;
          let canExecute = false;
          try { canExecute = Boolean((await backend.probe()).canExecute); } catch { /* Diagnostics may still confirm a manual operation. */ }
          let retryFailed = false;
          if (canExecute) try {
            // Retry the complete operation, even if diagnostics see a partial rule.
            // Patching only execution fields retains the original authorization and TTL.
            result = await backend.expose(entry.port, { owner: entry.owner });
          } catch {
            retryFailed = true;
          } // Keep failed entries pending and retry on the next pass.
          let diagnosticEntry = entry;
          if (!retryFailed && canExecute) {
            if (result.state === 'active') {
            const patch = {
              state: result.state,
              targetIp: result.targetIp ?? entry.targetIp,
              commands: result.state === 'active' ? undefined : result.commands,
              lastError: result.state === 'active' ? undefined : (result.error || entry.lastError),
            };
            if (Object.keys(patch).some((k) => k !== 'commands' && patch[k] !== entry[k])) {
              diagnosticEntry = deps.ledger.patch(entry.port, patch);
              changed.push(entry.port);
            }
              helperReady.set(kind, true);
              continue;
            }
            diagnosticEntry = deps.ledger.patch(entry.port, {
              targetIp: result.targetIp ?? entry.targetIp,
              commands: result.commands,
              lastError: result.error || entry.lastError,
            });
            changed.push(entry.port);
          }
          remaining.push(diagnosticEntry);
        }
        if (!remaining.length) continue;
        let result;
        try { result = await backend.reconcile(remaining, { report }); } catch { continue; }
        for (const { port, patch } of result.updates || []) {
          const current = remaining.find((e) => e.port === port);
          if (!current) continue; // Only ledger entries may be touched.
          const differs = Object.keys(patch).some((k) => k !== 'commands' && patch[k] !== current[k]);
          if (!differs) continue;
          deps.ledger.patch(port, patch);
          if (!changed.includes(port)) changed.push(port);
        }
      }
      if (changed.length) broadcast({ type: 'portExposuresChanged', reason: 'reconciled' });
      return { ok: true, changed, foreign: service.foreignFrom(report) };
    }),

    /**
     * Fresh LAN probe of the port's open exposure; returns the updated entry, or null when the
     * port has none.
     * @param {number} port
     */
    checkReachability: (port) => exclusive(async () => {
      const entry = deps.ledger.get(Number(port));
      return entry ? probeEntry(entry, { report: await safeReport() }) : null;
    }),

    /** One periodic pass: TTL first, then reconcile, then a reachability probe of active entries. */
    tick: async () => {
      // With nothing in the ledger there is nothing to repair: skip the report and its interop calls.
      if (!deps.ledger.open().length) return { swept: [], reconciled: [] };
      const swept = await service.sweepExpired();
      const reconciled = await service.reconcile();
      if (deps.probeLan) {
        await exclusive(async () => {
          const report = await safeReport();
          for (const entry of deps.ledger.open()) await probeEntry(entry, { report });
        });
      }
      return { swept: swept.closed, reconciled: reconciled.changed };
    },

    /** Foreign 0.0.0.0 portproxy rules: shown with a suggestion, never removed by Cretli. */
    foreignFrom(report) {
      const policy = deps.getPolicy();
      const managed = new Set(deps.ledger.open().map((e) => e.port));
      return (report?.portproxy || [])
        .filter((r) => (r.listenAddress === '0.0.0.0' || r.listenAddress === '*') && !managed.has(r.listenPort))
        .map((r) => {
          const command = foreignProxyRemoveCommand(r.listenPort);
          const denylisted = policy.denylist.includes(r.listenPort);
          return {
            port: r.listenPort,
            connectAddress: r.connectAddress,
            connectPort: r.connectPort,
            managed: false,
            suggestion: `This rule is not managed by Cretli. To remove it, run in an elevated PowerShell: ${command}`,
            command,
            ...(denylisted ? { warning: 'foreign-denylisted-port' } : {}),
          };
        });
    },

    async list({ refresh = false } = {}) {
      const report = await safeReport(refresh ? { refresh } : { stale: true });
      const policy = deps.getPolicy();
      const kind = selectBackendKind(report, policy.backend);
      let probe = null;
      try { probe = await backendFor(kind, report).probe(); } catch { /* Probe is informational. */ }
      return {
        ok: true,
        policy,
        backend: probe || { kind, canExecute: false, notes: [] },
        exposures: deps.ledger.open(),
        history: deps.ledger.history().slice(-HISTORY_LIMIT),
        foreign: service.foreignFrom(report),
      };
    },
  };
  return service;
}
