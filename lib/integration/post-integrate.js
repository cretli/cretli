/**
 * Deterministic post-integration step: rebuild the front when app_front/
 * changed and restart the server (once per batch) when lib/ changed.
 * Policy `autoRestart` is OFF by default; with it off nothing is executed.
 * All side effects go through injectable deps so the logic is unit-testable.
 *
 * A lib/ change does NOT close the global start gate right away (that used to
 * hold every workspace hostage for up to 40 minutes): the restart is marked
 * pending and happens at the next natural idle (zero active cycles across all
 * workspaces), when the gate is closed only for the restart itself. When no
 * idle shows up within the bounded wait, the restart falls back to the `fast`
 * mode (running agents are steered and resume after boot) and records
 * `restart_wait_timeout`.
 */

import { RESTART_GRACE_MAX_MS } from '../restart-fast.js';

export const DEFAULT_RESTART_WAIT_LIMIT_MS = 10 * 60 * 1000;
export const DEFAULT_POLL_MS = 5000;
export const DEFAULT_RESTART_CONFIRM_MS = 30_000;

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');

/**
 * @param {{
 *   policy?: Record<string, any>, changedPaths?: string[], activeCycles?: number,
 *   elapsedMs?: number, limitMs?: number,
 * }} input
 * @returns {{ rebuildFront: boolean, restart: boolean, wait: boolean, timeout: boolean, reason: string }}
 */
export function decidePostIntegration(input = {}) {
  const out = { rebuildFront: false, restart: false, wait: false, timeout: false, reason: '' };
  if (input.policy?.autoRestart !== true) return { ...out, reason: 'auto_restart_disabled' };
  const paths = (input.changedPaths || []).map(norm);
  out.rebuildFront = paths.some((p) => p.startsWith('app_front/'));
  const libChanged = paths.some((p) => p.startsWith('lib/'));
  if (!libChanged) return { ...out, reason: out.rebuildFront ? 'front_changed' : 'no_relevant_changes' };
  const limit = Number.isFinite(input.limitMs) ? input.limitMs : DEFAULT_RESTART_WAIT_LIMIT_MS;
  const active = Number.isFinite(input.activeCycles) ? input.activeCycles : 1;
  if (active <= 0) return { ...out, restart: true, reason: 'lib_changed_idle' };
  if ((input.elapsedMs || 0) >= limit) return { ...out, timeout: true, reason: 'restart_wait_timeout' };
  return { ...out, wait: true, reason: 'waiting_for_active_cycles' };
}

/**
 * Coalescing runner: integrations call `record()`; one `flush()` handles the
 * accumulated batch with at most one build and one restart.
 * @param {{
 *   getPolicy: () => Record<string, any>,
 *   exec: (cmd: string, args: string[]) => Promise<{ ok: boolean }>,
 *   supervisorChildPid?: () => number | null,
 *   notify?: (result: Record<string, any>) => any,
 *   fastRestart?: () => Promise<{ ok: boolean, error?: string }> | { ok: boolean, error?: string },
 *   runtime: {
 *     block: () => any, unblock: () => any,
 *     activeCycles: () => { count: number, unavailable?: boolean },
 *     recordDecision?: (decision: any) => any,
 *     setPending?: (pending: { since: string, paths: number, phase: string, deadlineAt: string } | null) => any,
 *   },
 *   now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   limitMs?: number, pollMs?: number, restartConfirmMs?: number, fastRestartConfirmMs?: number,
 * }} deps
 */
export function createPostIntegrator(deps) {
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const pending = new Set();
  let flushing = null;

  const recordDecision = (decision) => {
    try { deps.runtime.recordDecision?.(decision); } catch { /* diagnostics must not retain the gate */ }
  };
  const setPending = (state) => {
    try { deps.runtime.setPending?.(state); } catch { /* diagnostics only */ }
  };

  function record(paths) {
    if (deps.getPolicy()?.autoRestart !== true) return false;
    for (const p of paths || []) pending.add(norm(p));
    return true;
  }

  async function run() {
    const policy = deps.getPolicy();
    const paths = [...pending];
    pending.clear();
    let d = decidePostIntegration({ policy, changedPaths: paths, activeCycles: 0, limitMs: deps.limitMs });
    const result = { rebuilt: false, restarted: false, reason: d.reason };
    const rebuildFront = d.rebuildFront;
    const buildFront = async () => {
      if (!rebuildFront) return;
      const r = await deps.exec('npm', ['run', 'build:front']);
      result.rebuilt = r?.ok === true;
      if (!result.rebuilt) result.buildFailed = true;
    };
    if (!d.restart) {
      await buildFront();
      return result;
    }
    const start = now();
    const limit = Number.isFinite(deps.limitMs) ? Number(deps.limitMs) : DEFAULT_RESTART_WAIT_LIMIT_MS;
    const pendingState = (phase) => ({
      since: new Date(start).toISOString(), paths: paths.length, phase,
      deadlineAt: new Date(start + limit).toISOString(),
    });
    // Set on every block attempt: a throwing block may still have closed the
    // gate, and unblock only ever releases a block this process owns.
    let blocked = false;
    let keepBlocked = false;
    const block = () => {
      blocked = true;
      try {
        deps.runtime.block();
        return true;
      } catch (error) {
        // A failed block must never lead to a restart without the drain lock.
        result.reason = 'block_failed';
        result.blockError = error?.message || String(error);
        return false;
      }
    };
    const unblock = () => {
      if (!blocked) return;
      blocked = false;
      deps.runtime.unblock();
    };
    /** Front build, restart trigger and confirmation by a replaced supervisor child. */
    const restartAndConfirm = async (trigger, confirmMs) => {
      // The current server may exit as soon as restart is requested, so finish
      // the front build while this process still owns the restart sequence.
      try {
        await buildFront();
      } catch (error) {
        result.buildError = error?.message || String(error);
        result.buildFailed = true;
      }
      if (rebuildFront && !result.rebuilt) {
        result.reason = 'front_build_failed';
        result.buildFailed = true;
        recordDecision({ kind: 'front_build_failed', reason: 'front_build_failed' });
        return;
      }
      const oldPid = deps.supervisorChildPid?.() ?? null;
      let requested;
      try { requested = await trigger(); } catch (error) { requested = { ok: false, error: error?.message || String(error) }; }
      if (requested?.ok === false) {
        result.reason = 'restart_fast_failed';
        if (requested.error) result.restartError = String(requested.error);
        recordDecision({ kind: 'restart_fast_failed', reason: 'restart_fast_failed' });
        try { await deps.notify?.(result); } catch { /* notification failure cannot retain the gate */ }
        return;
      }
      setPending(pendingState('restarting'));
      const deadline = now() + confirmMs;
      while (now() < deadline) {
        const currentPid = deps.supervisorChildPid?.() ?? null;
        if (currentPid && currentPid !== oldPid) {
          result.restarted = true;
          break;
        }
        await sleep(Math.min(deps.pollMs ?? DEFAULT_POLL_MS, Math.max(1, deadline - now())));
      }
      if (!result.restarted) {
        result.reason = 'restart_unconfirmed';
        result.restartUnconfirmed = true;
        recordDecision({ kind: 'restart_unconfirmed', reason: 'restart_unconfirmed' });
        try { await deps.notify?.(result); } catch { /* notification failure cannot retain the gate */ }
      }
    };
    const restartConfirmMs = deps.restartConfirmMs ?? DEFAULT_RESTART_CONFIRM_MS;
    try {
      // Phase 1: restart pending, the gate stays OPEN so every workspace keeps working.
      setPending(pendingState('wait_idle'));
      let fast = false;
      let pendingRecorded = false;
      for (;;) {
        const a = deps.runtime.activeCycles();
        d = decidePostIntegration({
          policy, changedPaths: paths, limitMs: limit,
          activeCycles: a.unavailable ? 1 : a.count, elapsedMs: now() - start,
        });
        if (d.restart) {
          // Natural idle: close the gate, then re-check, because a cycle may have
          // been reserved between the count and the block.
          if (!block()) return result;
          const again = deps.runtime.activeCycles();
          if (!again.unavailable && again.count <= 0) break;
          unblock();
        } else if (d.timeout) {
          fast = true;
          break;
        } else if (!pendingRecorded) {
          // Only a real wait is worth a "Why?" entry; an idle server restarts at once.
          pendingRecorded = true;
          recordDecision({ kind: 'restart_pending', reason: 'lib_changed' });
        }
        await sleep(deps.pollMs ?? DEFAULT_POLL_MS);
      }
      result.reason = d.reason;
      if (!fast) {
        await restartAndConfirm(async () => {
          try { await deps.exec('bash', ['scripts/task-restart-server.sh']); }
          catch { /* supervisor state below is authoritative */ }
          return { ok: true };
        }, restartConfirmMs);
      } else {
        result.mode = 'fast';
        if (typeof deps.fastRestart !== 'function') {
          // No fast restart machinery: never hold the gate, keep the stale code visible.
          recordDecision({ kind: 'restart_wait_timeout', reason: 'fast_restart_unavailable' });
          try { await deps.notify?.(result); } catch { /* notification failure cannot retain the gate */ }
          return result;
        }
        recordDecision({ kind: 'restart_wait_timeout', reason: 'fast_restart' });
        // The fast runner pauses the Watchers itself; the gate additionally holds Scout.
        if (!block()) return result;
        setPending(pendingState('fast_restart'));
        await restartAndConfirm(
          () => deps.fastRestart(),
          deps.fastRestartConfirmMs ?? (RESTART_GRACE_MAX_MS + restartConfirmMs),
        );
      }
      keepBlocked = result.restarted;
    } finally {
      if (!keepBlocked) {
        unblock();
        setPending(null);
      }
    }
    return result;
  }

  /** Drain loop: paths recorded during a run get their own pass (one restart per pass). */
  async function drain() {
    let last = null;
    while (pending.size > 0) {
      last = await run();
      // The process is being replaced and the owned block must stay; stop here.
      if (last.restarted) break;
    }
    return last || { rebuilt: false, restarted: false, reason: 'nothing_pending' };
  }

  /** Concurrent flushes share one drain; it re-runs until nothing is pending. */
  function flush() {
    if (!flushing) flushing = drain().finally(() => { flushing = null; });
    return flushing;
  }

  return { record, flush, pendingPaths: () => [...pending] };
}
