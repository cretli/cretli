/**
 * "Block new starts" helper over the durable runtime start gate
 * (workspace-watcher-runtime-control.js). The gate is already honoured by the
 * cycle and Scout launch guards, so blocking here is enough to drain work.
 *
 * The block is OWNED: a marker file records that post-integrate set it, so it
 * can be released after a restart (the restart script kills the process that
 * would otherwise unblock) without clobbering an operator's manual block.
 * Boot code must call releasePostIntegrateBlockIfOwned() once at startup.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveDataPath } from './runtime-paths.js';
import { writeJsonAtomic } from './persist/atomic-write.js';
import {
  getWorkspaceWatcherRuntimeControl,
  getWorkspaceWatcherRuntimeStatus,
  setWorkspaceWatcherStartsEnabled,
} from './workspace-watcher-runtime-control.js';

export const POST_INTEGRATE_OWNER = 'post-integrate';
export const POST_INTEGRATE_BLOCK_MAX_AGE_MS = 45 * 60 * 1000;

function markerFile(dataDir) {
  return path.join(String(dataDir || '').trim() || resolveDataPath(), 'workspace-watcher-runtime-owner.json');
}

function readMarker(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(markerFile(dataDir), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Block new starts. An already-blocked gate (operator or damaged control file)
 * is left alone and no ownership marker is written. If the marker cannot be
 * written the gate is reopened (when still ours) and the error is rethrown.
 * @param {{ dataDir?: string }} [input]
 * @returns {{ owned: boolean }}
 */
export function blockNewStarts(input = {}) {
  const control = getWorkspaceWatcherRuntimeControl({ dataDir: input.dataDir });
  if (control.controlError || !control.startsEnabled) return { owned: false };
  // Synchronous section (no await): gate first (carrying a random nonce), then a
  // marker with the same nonce. Any operator write replaces the gate record
  // without the nonce (even within the same millisecond), so the marker no longer
  // matches and boot leaves that block alone.
  const nonce = randomUUID();
  const row = setWorkspaceWatcherStartsEnabled({ dataDir: input.dataDir, startsEnabled: false, ownerNonce: nonce });
  try {
    writeJsonAtomic(markerFile(input.dataDir), {
      ownedBy: POST_INTEGRATE_OWNER, nonce, since: row.updatedAt,
    }, 'utf8');
  } catch (error) {
    // Without a marker nothing could ever release the gate: reopen it, but only
    // if it is still our record (an operator write in between stays untouched).
    try {
      const control = getWorkspaceWatcherRuntimeControl({ dataDir: input.dataDir });
      if (!control.controlError && !control.startsEnabled && control.ownerNonce === nonce) {
        setWorkspaceWatcherStartsEnabled({ dataDir: input.dataDir, startsEnabled: true });
      }
    } catch { /* best effort; the original error is what matters */ }
    throw error;
  }
  return { owned: true };
}

/**
 * Re-enable starts only when post-integrate owns the block, then clear the marker.
 * @param {{ dataDir?: string }} [input]
 * @returns {{ released: boolean }}
 */
export function releasePostIntegrateBlockIfOwned(input = {}) {
  const marker = readMarker(input.dataDir);
  if (marker?.ownedBy !== POST_INTEGRATE_OWNER) return { released: false };
  const control = getWorkspaceWatcherRuntimeControl({ dataDir: input.dataDir });
  // Release only the gate record we created (nonce match). A damaged file, an
  // already open gate or any later operator write is never touched.
  const ours = !control.controlError && !control.startsEnabled
    && typeof marker.nonce === 'string' && marker.nonce !== '' && marker.nonce === control.ownerNonce;
  if (ours) setWorkspaceWatcherStartsEnabled({ dataDir: input.dataDir, startsEnabled: true });
  fs.rmSync(markerFile(input.dataDir), { force: true });
  return { released: ours };
}

/** Alias used by the integrator: unblock == release if owned. */
export function unblockNewStarts(input = {}) {
  return releasePostIntegrateBlockIfOwned(input);
}

/** Release an abandoned post-integration gate only after its age limit and a confirmed idle drain. */
export function releaseStalePostIntegrateBlock(input = {}) {
  const marker = readMarker(input.dataDir);
  const since = Date.parse(String(marker?.since || ''));
  const maxAgeMs = Number.isFinite(input.maxAgeMs) ? input.maxAgeMs : POST_INTEGRATE_BLOCK_MAX_AGE_MS;
  const now = Number.isFinite(input.now) ? input.now : Date.now();
  if (marker?.ownedBy !== POST_INTEGRATE_OWNER || !Number.isFinite(since) || now - since < maxAgeMs) {
    return { released: false, reason: 'not_stale' };
  }
  const active = (input.activeCycles || getActiveCycleCount({ dataDir: input.dataDir }));
  if (active.unavailable || !Number.isFinite(active.count) || active.count > 0) return { released: false, reason: 'busy_or_unavailable' };
  return { ...releasePostIntegrateBlockIfOwned(input), reason: 'stale_idle' };
}

/** Owner label the Watcher reports for a post-integrate drain. */
export const POST_INTEGRATE_GATE_OWNER = 'post_integrate_restart';

/**
 * In-process "restart pending" state of the post-integrator, keyed by data dir.
 * It lives in memory on purpose: a restart replaces the process, and a pending
 * restart that never happened is re-derived from `backendCodeStale`.
 * @type {Map<string, { since: string, paths: number, phase: string, deadlineAt: string }>}
 */
const restartPendingByDataDir = new Map();

/** Same data dir spelled differently ('' vs the resolved default) maps to one key. */
function pendingKey(dataDir) {
  return path.resolve(String(dataDir || '').trim() || resolveDataPath());
}

/**
 * @param {{ dataDir?: string, pending: { since: string, paths?: number, phase?: string, deadlineAt?: string } | null }} input
 */
export function setPostIntegrateRestartPending(input) {
  const key = pendingKey(input?.dataDir);
  const pending = input?.pending;
  if (!pending) {
    restartPendingByDataDir.delete(key);
    return;
  }
  restartPendingByDataDir.set(key, {
    since: String(pending.since || ''),
    paths: Math.max(0, Number(pending.paths) || 0),
    phase: String(pending.phase || 'wait_idle'),
    deadlineAt: String(pending.deadlineAt || ''),
  });
}

/** @param {{ dataDir?: string }} [input] */
export function getPostIntegrateRestartPending(input = {}) {
  const hit = restartPendingByDataDir.get(pendingKey(input.dataDir));
  return hit ? { ...hit } : null;
}

/**
 * Operator-facing description of the global start gate: whether starts are
 * allowed, who closed the gate (post-integrate restart, operator, damaged
 * control file), how long the drain has lasted and whether a post-integrate
 * restart is pending. Cheap: a stat-cached control read plus the marker file.
 *
 * @param {{ dataDir?: string, now?: number }} [input]
 * @returns {{ allowed: boolean, owner: string, reason: string, since: string, drainAgeMs: number,
 *   restartPending: { since: string, paths: number, phase: string, deadlineAt: string } | null }}
 */
export function describeWorkspaceWatcherStartGate(input = {}) {
  const now = Number.isFinite(input.now) ? Number(input.now) : Date.now();
  const control = getWorkspaceWatcherRuntimeControl({ dataDir: input.dataDir });
  const allowed = !control.controlError && control.startsEnabled;
  let owner = '';
  let since = '';
  if (!allowed) {
    if (control.controlError) {
      owner = 'control_error';
    } else {
      const marker = readMarker(input.dataDir);
      const ours = marker?.ownedBy === POST_INTEGRATE_OWNER && typeof marker?.nonce === 'string'
        && marker.nonce !== '' && marker.nonce === control.ownerNonce;
      owner = ours ? POST_INTEGRATE_GATE_OWNER : 'operator';
      since = ours ? String(marker.since || control.updatedAt || '') : control.updatedAt;
    }
  }
  const sinceMs = Date.parse(since);
  return {
    allowed,
    owner,
    reason: allowed ? '' : `global_starts_disabled:${owner}`,
    since,
    drainAgeMs: Number.isFinite(sinceMs) ? Math.max(0, now - sinceMs) : 0,
    restartPending: getPostIntegrateRestartPending({ dataDir: input.dataDir }),
  };
}

/**
 * Number of live watcher cycles. `unavailable` means the store could not be
 * read, so the caller must not treat 0 as "idle".
 * @param {{ dataDir?: string }} [input]
 */
export function getActiveCycleCount(input = {}) {
  const status = getWorkspaceWatcherRuntimeStatus({ dataDir: input.dataDir });
  return { count: status.activeWatcherCycles, unavailable: status.statusUnavailable };
}
