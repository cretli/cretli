/**
 * Per-device ownership and the shared ADB scheduler.
 *
 * A lease gives one owner (`live:<id>`, `mcp:<chatId>`, `test-run:<runId>` or
 * `pairing:<sessionId>`) exclusive use of a device serial for a bounded TTL.
 * Leases live in process memory only: a server restart frees every device,
 * which is the safe default because all holders (live sessions, MCP calls,
 * runs, pairing sessions) die with the process.
 *
 * `withDeviceSlot` is the single concurrency limit for ADB work that changes a
 * device: at most one such operation per serial and at most MAX_TOTAL_SLOTS
 * operations in total, regardless of the source (live, MCP tools, runner).
 * Read-only work (discovery, screenshots) uses a global-only slot (serial null).
 */

import crypto from 'node:crypto';
import { getAndroidEmulatorService } from './emulator.js';
import { androidError } from './adb.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings } from './pool-settings.js';
import { getAndroidPoolSettings } from '../persist/settings.js';
import { getAndroidDiagnostics } from './diagnostics.js';

export const LEASE_OWNER_RE = /^(live|mcp|test-run|pairing):[A-Za-z0-9._-]{1,128}$/;
export const DEFAULT_LEASE_MS = 2 * 60 * 1000;
export const MAX_LEASE_MS = 4 * 60 * 60 * 1000;
export const MAX_TOTAL_SLOTS = 8;
export const MAX_SLOT_QUEUE = 64;
const MAX_LOST_RECORDS = 512;

/** @param {string} owner */
export const ownerType = (owner) => String(owner || '').split(':')[0];

/**
 * @param {{
 *   now?: () => number,
 *   maxTotal?: number | null,
 *   maxQueue?: number,
 *   getPoolSettings?: (() => Record<string, any>) | null,
 *   diagnostics?: ReturnType<typeof getAndroidDiagnostics> | null,
 * }} [options]
 */
export function createDeviceLeaseManager({
  now = Date.now,
  maxTotal = null,
  maxQueue = MAX_SLOT_QUEUE,
  getPoolSettings = null,
  diagnostics = null,
} = {}) {
  const diag = () => diagnostics || getAndroidDiagnostics();
  function currentMaxTotal() {
    if (Number.isInteger(maxTotal) && maxTotal >= 1) return maxTotal;
    const raw = typeof getPoolSettings === 'function'
      ? getPoolSettings()
      : (getAndroidPoolSettings() || ANDROID_POOL_DEFAULTS);
    return normalizeAndroidPoolSettings(raw).maxAdbOps;
  }
  /** @type {Map<string, { serial: string, owner: string, ownerType: string, acquiredAt: number, expiresAt: number, allocationId: string, generation: number | null, explicit: boolean }>} */
  const leases = new Map();
  /** @type {Map<string, { allocationId: string, generation: number | null, lostAt: number, reason: string }>} */
  const lostOwners = new Map();
  const humanEpochs = new Map();
  const verifiedEpochs = new Map();
  /** @type {Set<(event: { type: string, serial: string, owner: string, endedAt?: number, reason?: string, lease: any }) => void>} */
  const listeners = new Set();

  const lostKey = (owner, serial) => `${owner}|${serial}`;

  const view = (lease) => (lease
    ? {
      serial: lease.serial,
      ownerType: lease.ownerType,
      owner: lease.owner,
      expiresAt: new Date(lease.expiresAt).toISOString(),
      allocationId: lease.allocationId,
      ...(lease.generation !== null && lease.generation !== undefined ? { generation: lease.generation } : {}),
    }
    : null);

  function emit(event) {
    for (const fn of [...listeners]) {
      try { fn(event); } catch { /* listener errors must not corrupt lease state */ }
    }
  }

  function recordLost(lease, reason, at) {
    if (!lease?.explicit) return;
    const key = lostKey(lease.owner, lease.serial);
    if (!lostOwners.has(key) && lostOwners.size >= MAX_LOST_RECORDS) {
      lostOwners.delete(lostOwners.keys().next().value);
    }
    lostOwners.set(key, { allocationId: lease.allocationId, generation: lease.generation ?? null, lostAt: at, reason });
  }

  /** @param {string} serial */
  function current(serial) {
    const lease = leases.get(serial);
    if (lease && now() >= lease.expiresAt) {
      leases.delete(serial);
      const endedAt = Math.min(now(), lease.expiresAt);
      recordLost(lease, 'expired', endedAt);
      emit({ type: 'expire', serial, owner: lease.owner, endedAt, reason: 'expired', lease: view(lease) });
      return null;
    }
    return lease || null;
  }

  /** @param {string} owner */
  function checkOwner(owner) {
    if (typeof owner !== 'string' || !LEASE_OWNER_RE.test(owner)) throw androidError('invalid-lease-owner', 400);
  }

  /** @param {number|undefined} ttlMs */
  function ttl(ttlMs) {
    const value = ttlMs === undefined ? DEFAULT_LEASE_MS : ttlMs;
    if (!Number.isInteger(value) || value < 1 || value > MAX_LEASE_MS) throw androidError('invalid-lease-ttl', 400);
    return value;
  }

  const busy = (lease) => Object.assign(androidError('device-busy', 409), { ownerType: lease.ownerType });

  // Scheduler state: running mutating serials and the global counter.
  const running = new Set();
  let active = 0;
  /** @type {Array<{ serial: string|null, start: () => void, signal?: AbortSignal | null, onAbort?: (() => void) | null }>} */
  const queue = [];

  const canRun = (serial) => active < currentMaxTotal() && (serial === null || !running.has(serial));
  function pump() {
    const limit = currentMaxTotal();
    for (let i = 0; i < queue.length && active < limit;) {
      const job = queue[i];
      if (canRun(job.serial)) {
        queue.splice(i, 1);
        if (job.signal && job.onAbort) {
          job.signal.removeEventListener('abort', job.onAbort);
          job.onAbort = null;
        }
        job.start();
      } else i++;
    }
  }

  return {
    /** Current holder or null (expired leases are dropped lazily). */
    get: (serial) => view(current(serial)),
    /**
     * True when `owner` holds the lease on `serial` (optionally matching allocationId/generation).
     * @param {string} serial @param {string} owner
     * @param {{ allocationId?: string, generation?: number | null }} [opts]
     */
    holds(serial, owner, { allocationId, generation } = {}) {
      const held = current(serial);
      if (!held || held.owner !== owner) return false;
      if (allocationId !== undefined && held.allocationId !== allocationId) return false;
      if (generation !== undefined && generation !== null && held.generation !== null && held.generation !== generation) return false;
      return true;
    },
    /**
     * True when `owner` holds a lease it took on purpose (`android_lease` or an
     * acquire), not the implicit one of a single running call.
     * @param {string} serial @param {string} owner
     */
    holdsExplicit(serial, owner) {
      const held = current(serial);
      return Boolean(held && held.owner === owner && held.explicit);
    },
    /** Subscribe to lease lifecycle transitions (`acquire`, `release`, `expire`). */
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    /** Drops every expired lease immediately and emits expiry notifications. */
    sweepExpired() {
      const expired = [];
      for (const serial of [...leases.keys()]) {
        const before = leases.get(serial);
        if (before && !current(serial)) expired.push(serial);
      }
      return expired;
    },
    /** True when `owner` previously held an explicit lease on `serial` that expired or was lost. */
    hasLostLease(serial, owner) {
      current(serial);
      return lostOwners.has(lostKey(owner, serial));
    },
    /** Details of a lost explicit lease for `(owner, serial)`, if any. */
    getLostLease(serial, owner) {
      current(serial);
      return lostOwners.get(lostKey(owner, serial)) || null;
    },
    /** Clears a recorded lost-lease flag (normally cleared automatically on new acquire). */
    clearLostLease(serial, owner) {
      lostOwners.delete(lostKey(owner, serial));
    },
    /**
     * Takes or renews a lease. A different live holder yields `device-busy`
     * (409) carrying only the holder type. With `preserveLonger: true`, an
     * existing own lease is never shortened and keeps its allocationId.
     * @param {string} serial
     * @param {string} owner
     * @param {{ ttlMs?: number, preserveLonger?: boolean, generation?: number | null, allocationId?: string, explicit?: boolean }} [opts]
     */
    acquire(serial, owner, { ttlMs, preserveLonger = false, generation = null, allocationId, explicit = true } = {}) {
      checkOwner(owner);
      if (getAndroidEmulatorService().getManagedRecord?.(serial)?.closing) throw androidError('device-busy', 409);
      const ms = ttl(ttlMs);
      const held = current(serial);
      if (held && held.owner !== owner) throw busy(held);
      // A released or expired lease cannot hand over a still-running operation.
      if (!held && running.has(serial)) throw androidError('device-busy', 409);
      const sameOwner = Boolean(held && held.owner === owner);
      const nextGen = generation !== undefined && generation !== null
        ? generation
        : (sameOwner ? held.generation : null);
      const genChanged = sameOwner && held.generation !== null && nextGen !== null && held.generation !== nextGen;
      const nextAllocationId = (sameOwner && !genChanged && held.allocationId)
        ? held.allocationId
        : (allocationId || crypto.randomUUID());
      const proposedExpiry = now() + ms;
      const expiresAt = sameOwner && !genChanged && preserveLonger
        ? Math.max(held.expiresAt, proposedExpiry)
        : proposedExpiry;
      const lease = {
        serial,
        owner,
        ownerType: ownerType(owner),
        acquiredAt: sameOwner && !genChanged ? held.acquiredAt : now(),
        expiresAt,
        allocationId: nextAllocationId,
        generation: nextGen,
        explicit: sameOwner ? (held.explicit || explicit) : explicit,
      };
      if (lease.ownerType === 'live' && !sameOwner) humanEpochs.set(serial, (humanEpochs.get(serial) || 0) + 1);
      leases.set(serial, lease);
      lostOwners.delete(lostKey(owner, serial));
      const snapshot = view(lease);
      emit({ type: 'acquire', serial, owner, lease: snapshot });
      return snapshot;
    },
    /**
     * Extends the owner's lease; returns false when it is gone, foreign, or
     * fails an allocationId / generation guard.
     * @param {string} serial @param {string} owner @param {number} [ttlMs]
     * @param {{ preserveLonger?: boolean, allocationId?: string, generation?: number | null }} [opts]
     */
    renew(serial, owner, ttlMs, { preserveLonger = false, allocationId, generation } = {}) {
      const held = current(serial);
      if (!held || held.owner !== owner) return false;
      if (allocationId !== undefined && held.allocationId !== allocationId) return false;
      if (generation !== undefined && generation !== null && held.generation !== null && held.generation !== generation) return false;
      const nextExpiry = now() + ttl(ttlMs);
      held.expiresAt = preserveLonger ? Math.max(held.expiresAt, nextExpiry) : nextExpiry;
      return true;
    },
    /**
     * Releases only the owner's own lease. When `allocationId` or `generation`
     * is supplied, a mismatch leaves the current lease untouched and returns false.
     * @param {string} serial @param {string} owner
     * @param {{ allocationId?: string, generation?: number | null, reason?: string }} [opts]
     */
    release(serial, owner, { allocationId, generation, reason = 'released' } = {}) {
      const held = current(serial);
      if (!held || held.owner !== owner) return false;
      if (allocationId !== undefined && held.allocationId !== allocationId) return false;
      if (generation !== undefined && generation !== null && held.generation !== null && held.generation !== generation) return false;
      leases.delete(serial);
      if (reason === 'released') lostOwners.delete(lostKey(owner, serial));
      else recordLost(held, reason, now());
      emit({ type: 'release', serial, owner, endedAt: now(), reason, lease: view(held) });
      return true;
    },
    /**
     * Releases every lease held by `owner` (e.g. when a chat is lost/deleted).
     * @param {string} owner @param {{ reason?: string }} [opts]
     */
    releaseByOwner(owner, { reason = 'owner-lost' } = {}) {
      this.sweepExpired();
      const released = [];
      for (const [serial, lease] of [...leases]) {
        if (lease.owner !== owner) continue;
        if (this.release(serial, owner, { reason })) released.push(serial);
      }
      return released;
    },
    /**
     * Invalidates any lease bound to a dead or replaced instance generation on `serial`.
     * Pass `generation` (the new live generation to keep) or `deadGeneration` (the exited
     * generation to drop).
     * @param {string} serial
     * @param {{ generation?: number | null, deadGeneration?: number | null, reason?: string }} [opts]
     */
    invalidateSerial(serial, { generation, deadGeneration, reason = 'instance-replaced' } = {}) {
      const held = current(serial);
      if (!held) return false;
      if (deadGeneration !== undefined && deadGeneration !== null) {
        if (held.generation !== null && held.generation !== deadGeneration) return false;
      } else if (generation !== undefined && generation !== null && held.generation === generation) {
        return false;
      }
      leases.delete(serial);
      recordLost(held, reason, now());
      emit({ type: 'expire', serial, owner: held.owner, endedAt: now(), reason, lease: view(held) });
      return true;
    },
    /**
     * Atomically acquires or renews leases for all serials in a device group.
     * If any serial fails (e.g. a concurrent foreign holder), every lease
     * acquired by this call is rolled back before rethrowing.
     * @param {Iterable<string>} serials @param {string} owner @param {{ ttlMs?: number }} [opts]
     */
    acquireGroup(serials, owner, { ttlMs } = {}) {
      checkOwner(owner);
      const ms = ttl(ttlMs);
      const unique = [...new Set(serials)].filter(Boolean);
      const acquiredHere = [];
      const results = [];
      try {
        for (const serial of unique) {
          const alreadyOwned = current(serial)?.owner === owner;
          const res = this.acquire(serial, owner, { ttlMs: ms });
          if (!alreadyOwned) acquiredHere.push(serial);
          results.push(res);
        }
        return results;
      } catch (err) {
        for (const serial of acquiredHere) this.release(serial, owner);
        throw err;
      }
    },
    /** Releases all leases held by `owner` across `serials`. @param {Iterable<string>} serials @param {string} owner */
    releaseGroup(serials, owner) {
      let released = 0;
      for (const serial of new Set(serials)) {
        if (this.release(serial, owner)) released++;
      }
      return released;
    },
    /**
     * Runs `fn` under the owner's lease. An existing own lease is kept and only
     * ever extended (never shortened to the implicit TTL); otherwise an
     * implicit one is taken for the call and released afterwards, also on
     * error — unless the owner replaced it with an explicit lease meanwhile.
     * With `rejectIfLost: true`, a caller whose explicit lease expired or was
     * invalidated is refused with `lease-lost` (409) instead of silently taking
     * a new implicit lease.
     * @template T
     * @param {string} serial @param {string} owner @param {() => Promise<T>} fn
     * @param {{ ttlMs?: number, autoRenewMs?: number, rejectIfLost?: boolean, generation?: number | null }} [opts]
     */
    async withLease(serial, owner, fn, opts = {}) {
      checkOwner(owner);
      this.assertStateVerified(serial, owner);
      const ms = ttl(opts.ttlMs);
      const held = current(serial);
      if (opts.rejectIfLost && (!held || held.owner !== owner) && lostOwners.has(lostKey(owner, serial))) {
        throw androidError('lease-lost', 409);
      }
      if (held && held.owner === owner) {
        if (opts.generation !== undefined && opts.generation !== null && held.generation !== null && held.generation !== opts.generation) {
          this.invalidateSerial(serial, { generation: opts.generation, reason: 'generation-mismatch' });
          throw androidError('lease-lost', 409);
        }
        const renewMs = opts.autoRenewMs !== undefined ? ttl(opts.autoRenewMs) : ms;
        held.expiresAt = Math.max(held.expiresAt, now() + renewMs);
        return fn();
      }
      this.acquire(serial, owner, { ttlMs: ms, generation: opts.generation ?? null, explicit: false });
      const implicitLease = leases.get(serial);
      try { return await fn(); } finally {
        if (leases.get(serial) === implicitLease) {
          leases.delete(serial);
          emit({ type: 'release', serial, owner, endedAt: now(), reason: 'implicit-end', lease: view(implicitLease) });
        }
      }
    },
    /** Human control invalidates old screen assumptions, even after its lease ends. */
    stateEpoch: (serial) => humanEpochs.get(serial) || 0,
    verifyState(serial, owner, epoch) {
      if (epoch !== (humanEpochs.get(serial) || 0) || current(serial)?.ownerType === 'live') return false;
      verifiedEpochs.set(lostKey(owner, serial), epoch);
      return true;
    },
    assertStateVerified(serial, owner) {
      const epoch = humanEpochs.get(serial) || 0;
      if (ownerType(owner) === 'mcp' && epoch && verifiedEpochs.get(lostKey(owner, serial)) !== epoch) throw androidError('state-verification-required', 409);
    },
    /** Snapshot of all live leases (for fleet views). */
    list: () => [...leases.keys()].map((serial) => view(current(serial))).filter(Boolean),
    /**
     * Shared ADB scheduler. `serial` = device-changing operation (one per
     * serial); `null` = read-only operation that only counts toward the total.
     * Excess callers wait in a bounded FIFO; beyond it they get `android-busy`.
     * Passing `{ signal }` cancels only that queued entry if aborted before start.
     * @template T @param {string|null} serial @param {() => Promise<T>} fn
     * @param {{ signal?: AbortSignal | null }} [opts]
     * @returns {Promise<T>}
     */
    withDeviceSlot(serial, fn, { signal = null } = {}) {
      if (signal?.aborted) {
        diag().recordCancel?.('queued');
        return Promise.reject(androidError('adb-cancelled', 409));
      }
      const enqueuedAt = now();
      return new Promise((resolve, reject) => {
        let settled = false;
        const start = () => {
          if (settled) return;
          if (signal?.aborted) {
            settled = true;
            diag().recordCancel?.('queued');
            reject(androidError('adb-cancelled', 409));
            return;
          }
          settled = true;
          diag().recordQueueWait?.('adb', Math.max(0, now() - enqueuedAt));
          active++;
          if (serial !== null) running.add(serial);
          Promise.resolve().then(fn).then(resolve, reject).finally(() => {
            active--;
            if (serial !== null) running.delete(serial);
            pump();
          });
        };
        if (!queue.length && canRun(serial)) return start();
        if (queue.length >= maxQueue) return reject(androidError('android-busy', 429));
        const job = { serial, start, signal, onAbort: null };
        if (signal) {
          job.onAbort = () => {
            if (settled) return;
            settled = true;
            const idx = queue.indexOf(job);
            if (idx >= 0) queue.splice(idx, 1);
            diag().recordCancel?.('queued');
            reject(androidError('adb-cancelled', 409));
            pump();
          };
          signal.addEventListener('abort', job.onAbort, { once: true });
        }
        queue.push(job);
        pump();
      });
    },
    /** Scheduler counters (tests and diagnostics). */
    stats: () => ({ active, queued: queue.length, running: [...running] }),
    /** Current scheduler concurrency and queue limits. */
    limits: () => ({ maxTotal: currentMaxTotal(), maxQueue }),
  };
}

let shared = null;
/** Process-wide manager shared by live, MCP tools, runner and REST. */
export function getDeviceLeaseManager() {
  if (!shared) shared = createDeviceLeaseManager();
  return shared;
}
/** Test hook; null restores a fresh shared manager on next use. */
export function setDeviceLeaseManager(manager) { shared = manager; }
