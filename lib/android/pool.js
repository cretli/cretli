import { workloadPressure } from '../host-pressure.js';
/**
 * Shared Android emulator pool coordinator: profile selection, single-lease
 * exclusivity (`lib/android/device-lease.js`), FIFO waiting queue with
 * cancellation, position reporting, 5-minute timeout, anti-starvation, chat
 * loss cleanup, and 30-minute idle shutdown.
 *
 * No second lock is created: `acquire` always acquires `mcp:<chatId>` (or the
 * caller's owner id) directly in the shared device-lease manager, preserving
 * longer explicit `android_lease` deadlines and never disturbing foreign
 * `test-run:*` or `live:*` leases.
 */

import crypto from 'node:crypto';
import { androidError, EMULATOR_SERIAL } from './adb.js';
import { getDeviceLeaseManager, LEASE_OWNER_RE } from './device-lease.js';
import { avdUnassignedError, getAndroidEmulatorService, normalizeModuleId, normalizeProjectKey } from './emulator.js';
import { ANDROID_POOL_DEFAULTS, normalizeAndroidPoolSettings } from './pool-settings.js';
import { getAndroidPoolSettings } from '../persist/settings.js';
import { getAndroidDiagnostics } from './diagnostics.js';

const AVD_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_LEASE_MINUTES = 30;
const DEFAULT_STARVATION_SKIPS = 2;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_READY_POLL_MS = 500;

function sanitizeChatId(chatId) {
  return String(chatId || '').trim().replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128);
}

function requestedAvdOf(avd, profile) {
  const raw = avd ?? (typeof profile === 'string' ? profile : profile?.avd);
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !AVD_RE.test(raw)) throw androidError('invalid-avd', 400);
  return raw;
}

/**
 * @param {{
 *   emulator?: ReturnType<typeof getAndroidEmulatorService> | null,
 *   leases?: ReturnType<typeof getDeviceLeaseManager> | null,
 *   getPoolSettings?: (() => Record<string, any>) | null,
 *   now?: () => number,
 *   setTimeoutFn?: typeof setTimeout,
 *   clearTimeoutFn?: typeof clearTimeout,
 *   setIntervalFn?: typeof setInterval,
 *   clearIntervalFn?: typeof clearInterval,
 *   sleepFn?: ((ms: number, signal?: AbortSignal | null) => Promise<void>) | null,
 *   readyTimeoutMs?: number,
 *   readyPollMs?: number,
 *   sweepIntervalMs?: number,
 *   autoSweep?: boolean,
 *   starvationSkipLimit?: number,
 *   isChatAlive?: ((chatId: string) => boolean) | null,
 *   diagnostics?: ReturnType<typeof getAndroidDiagnostics> | null,
 * }} [options]
 */
export function createAndroidEmulatorPool(options = {}) {
  const emulatorSvc = () => options.emulator || getAndroidEmulatorService();
  const leasesSvc = () => options.leases || getDeviceLeaseManager();
  const diag = () => options.diagnostics || getAndroidDiagnostics();
  const now = options.now || Date.now;
  const setTimeoutFn = options.setTimeoutFn || setTimeout;
  const clearTimeoutFn = options.clearTimeoutFn || clearTimeout;
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  const sleepFn = options.sleepFn || null;
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  const readyPollMs = options.readyPollMs ?? DEFAULT_READY_POLL_MS;
  const starvationSkipLimit = options.starvationSkipLimit ?? DEFAULT_STARVATION_SKIPS;
  const isChatAlive = options.isChatAlive || null;

  function poolConfig() {
    if (typeof options.getPoolSettings === 'function') {
      return normalizeAndroidPoolSettings(options.getPoolSettings());
    }
    const svc = emulatorSvc();
    if (typeof svc?.poolConfig === 'function') {
      return normalizeAndroidPoolSettings(svc.poolConfig());
    }
    return normalizeAndroidPoolSettings(getAndroidPoolSettings() || ANDROID_POOL_DEFAULTS);
  }

  /** @type {Array<Record<string, any>>} FIFO queue of waiting acquire requests. */
  const queue = [];
  const pending = new Set();
  /** Serialized critical section for allocation/queue transitions. */
  let mutex = Promise.resolve();
  let pumpScheduled = false;
  let unsubLeases = null;
  let unsubLifecycle = null;
  let sweepTimer = null;

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function runExclusive(fn) {
    const next = mutex.then(fn, fn);
    mutex = next.then(() => {}, () => {});
    return next;
  }

  function ensureSubscribed() {
    if (!unsubLeases && typeof leasesSvc().subscribe === 'function') {
      unsubLeases = leasesSvc().subscribe((event) => {
        if (event.type === 'release' || event.type === 'expire') {
          if (EMULATOR_SERIAL.test(String(event.serial || ''))) {
            emulatorSvc().noteLeaseReleased?.(event.serial, event.endedAt ?? now());
          }
          schedulePump();
        }
      });
    }
    if (!unsubLifecycle && typeof emulatorSvc().subscribeLifecycle === 'function') {
      unsubLifecycle = emulatorSvc().subscribeLifecycle((event) => {
        if (event.type === 'exited' || event.type === 'stopped' || event.type === 'dropped') {
          leasesSvc().invalidateSerial?.(event.serial, {
            deadGeneration: event.generation,
            reason: `instance-${event.type}`,
          });
          schedulePump();
        } else if (event.type === 'close-failed') {
          schedulePump();
        } else if (event.type === 'started') {
          leasesSvc().invalidateSerial?.(event.serial, {
            generation: event.generation,
            reason: 'instance-replaced',
          });
        }
      });
    }
  }

  function schedulePump() {
    if (pumpScheduled) return;
    pumpScheduled = true;
    queueMicrotask(() => {
      pumpScheduled = false;
      void pump().catch(() => {});
    });
  }

  function isStarvationProtected(entry, cfg) {
    if (entry.skippedCount >= starvationSkipLimit) return true;
    const waited = now() - entry.enqueuedAt;
    const threshold = Math.max(1, Math.floor((entry.queueTimeoutMs || cfg.queueTimeoutMs) / 2));
    return waited >= threshold;
  }

  /** True when `earlier` competes with `later` for the same AVD/project resource or host slot. */
  function requestsCompete(earlier, later, { atCapacity = false } = {}) {
    if (atCapacity) return true;
    if (earlier.project !== later.project) return false;
    if (!earlier.avd || !later.avd) return true;
    return earlier.avd === later.avd;
  }

  function removeFromQueue(entry) {
    const idx = queue.indexOf(entry);
    if (idx >= 0) queue.splice(idx, 1);
    if (entry.timer) { clearTimeoutFn(entry.timer); entry.timer = null; }
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = null;
    }
  }

  function requestError(req) {
    if (req.timedOut || now() >= req.deadlineAt) return androidError('acquire-timeout', 408);
    if (req.cancelled || req.signal?.aborted) return androidError('acquire-cancelled', 409);
    return null;
  }

  function acquireLease(req, serial, owner, opts) {
    const held = leasesSvc().get(serial);
    if (held?.owner === owner) req.previousAllocations.add(held.allocationId);
    return leasesSvc().acquire(serial, owner, opts);
  }

  function stopFreshGeneration(started) {
    if (!started || started.generation == null) return;
    const emu = emulatorSvc();
    const rec = emu.getManagedRecord?.(started.serial);
    if (rec?.generation !== started.generation) return;
    return emu.tryCloseManaged?.(started.serial, { leases: leasesSvc(), force: true })?.promise;
  }

  function rollback(alloc, req, { stopOwnedStarting = true } = {}) {
    if (!alloc) return;
    if (!req.previousAllocations.has(alloc.lease.allocationId)) {
      leasesSvc().release(alloc.serial, req.owner, { allocationId: alloc.lease.allocationId, generation: alloc.generation });
    }
    // If this request started a fresh booting emulator and was cancelled/timed out
    // before readiness, stop ONLY that owned generation when no other holder exists.
    if (stopOwnedStarting && alloc.started && alloc.origin === 'managed') {
      const emu = emulatorSvc();
      const rec = emu.getManagedRecord?.(alloc.serial);
      if (rec && rec.generation === alloc.generation) {
        const closing = emu.tryCloseManaged?.(alloc.serial, { leases: leasesSvc(), force: true });
        if (closing?.closed) return closing.promise;
      }
    }
  }

  function assertPending(req) {
    const err = requestError(req);
    if (err) throw err;
  }

  function rejectEntry(entry, err) {
    if (entry.settled) return false;
    entry.settled = true;
    removeFromQueue(entry);
    entry.reject(err);
    return true;
  }

  function resolveEntry(entry, value) {
    if (entry.settled) return false;
    entry.settled = true;
    removeFromQueue(entry);
    entry.resolve(value);
    return true;
  }

  function expireQueueEntries() {
    const expired = [];
    const currentNow = now();
    for (const entry of [...queue]) {
      if (currentNow >= entry.deadlineAt) {
        const err = Object.assign(androidError('acquire-timeout', 408), {
          requestId: entry.requestId,
          queueTimeoutMs: entry.queueTimeoutMs,
          waitedMs: currentNow - entry.enqueuedAt,
        });
        if (rejectEntry(entry, err)) expired.push(entry.requestId);
      }
    }
    return expired;
  }

  function matchesCandidateAvd(candidateAvd, reqAvd) {
    if (!reqAvd) return true;
    return candidateAvd === reqAvd;
  }

  /**
   * Attempts to allocate an existing compatible instance or start a new one
   * according to the 3-tier order:
   *  1. Running compatible managed instance of this (project, moduleId)
   *  2. Free isolated compatible running instance
   *  3. Start a compatible AVD (never moving a foreign project's dirty AVD)
   */
  async function tryAllocateLocked(req, { fromQueueIndex = -1 } = {}) {
    req.allocationBeganAt = now();
    const emu = emulatorSvc();
    const leases = leasesSvc();
    const cfg = poolConfig();
    leases.sweepExpired?.();

    assertPending(req);
    const status = await emu.status({ workspace: req.project });
    assertPending(req);
    const allManaged = emu.listManagedRecords?.() || [];
    const atCapacity = status.occupied >= cfg.maxEmulators;

    // Anti-starvation & FIFO guard for arrivals or later queue entries.
    const priorEntries = fromQueueIndex >= 0 ? queue.slice(0, fromQueueIndex) : queue;
    for (const earlier of priorEntries) {
      if (earlier.settled) continue;
      if (isStarvationProtected(earlier, cfg)) {
        return { allocated: false, reason: 'starvation-protected-ahead' };
      }
      if (fromQueueIndex < 0 && requestsCompete(earlier, req, { atCapacity })) {
        return { allocated: false, reason: 'fifo-ahead' };
      }
    }

    const freeRunning = (status.running || []).filter((item) => {
      if (item.closing) return false;
      if (!matchesCandidateAvd(item.avd, req.avd)) return false;
      const held = leases.get(item.serial);
      if (held && held.owner !== req.owner) return false;
      return true;
    });

    // Tier 1: running compatible managed instance of this module.
    const tier1 = freeRunning.filter((item) => {
      if (item.origin !== 'managed') return false;
      const rec = emu.getManagedRecord?.(item.serial);
      if (!rec || rec.closing || rec.projectUncertain) return false;
      if (rec.project !== req.project) return false;
      if (req.cleanProfile && !rec.cleanProfile) return false;
      if (req.moduleId) return rec.moduleId === req.moduleId;
      return !rec.moduleId;
    }).sort((a, b) => Number(Boolean(b.ready)) - Number(Boolean(a.ready)));

    for (const item of tier1) {
      const rec = emu.getManagedRecord?.(item.serial);
      if (!rec || rec.closing || rec.projectUncertain) continue;
      try {
        const lease = acquireLease(req, item.serial, req.owner, {
          ttlMs: req.ttlMs,
          preserveLonger: true,
          generation: rec.generation,
        });
        emu.noteActivity?.(item.serial);
        return {
          allocated: true,
          tier: 'module-running',
          serial: item.serial,
          avd: item.avd || rec.avd,
          origin: 'managed',
          generation: rec.generation,
          moduleId: rec.moduleId,
          pinned: rec.pinned,
          lease,
          reused: true,
          started: false,
          ready: Boolean(item.ready),
        };
      } catch (err) {
        if (/** @type {any} */ (err)?.code === 'device-busy') continue;
        throw err;
      }
    }

    // Tier 2: free isolated compatible running instance.
    const tier2 = freeRunning.filter((item) => {
      if (item.origin === 'managed') {
        const rec = emu.getManagedRecord?.(item.serial);
        if (!rec || rec.closing || rec.projectUncertain) return false;
        // Same project (unbound module or clean) or a pre-warmed clean unbound instance.
        const sameProjectFree = rec.project === req.project && (!rec.moduleId || rec.cleanProfile || !req.moduleId);
        const cleanUnbound = rec.project === null && rec.cleanProfile === true;
        if (req.cleanProfile && !rec.cleanProfile) return false;
        return sameProjectFree || cleanUnbound;
      }
      // External / manual emulators keep existing rules unless cleanProfile or managed is required.
      return !req.cleanProfile && !req.requireManaged;
    }).sort((a, b) => {
      const aManaged = a.origin === 'managed' ? 1 : 0;
      const bManaged = b.origin === 'managed' ? 1 : 0;
      if (bManaged !== aManaged) return bManaged - aManaged;
      return Number(Boolean(b.ready)) - Number(Boolean(a.ready));
    });

    for (const item of tier2) {
      if (item.origin === 'managed') {
        const rec = emu.getManagedRecord?.(item.serial);
        if (!rec || rec.closing || rec.projectUncertain) continue;
        if (!emu.claimInstance?.(item.serial, { project: req.project, moduleId: req.moduleId })) continue;
        const claimed = emu.getManagedRecord?.(item.serial) || rec;
        try {
          const lease = acquireLease(req, item.serial, req.owner, {
            ttlMs: req.ttlMs,
            preserveLonger: true,
            generation: claimed.generation,
          });
          emu.noteActivity?.(item.serial);
          return {
            allocated: true,
            tier: 'free-isolated',
            serial: item.serial,
            avd: item.avd || claimed.avd,
            origin: 'managed',
            generation: claimed.generation,
            moduleId: claimed.moduleId,
            pinned: claimed.pinned,
            lease,
            reused: true,
            started: false,
            ready: Boolean(item.ready),
          };
        } catch (err) {
          if (/** @type {any} */ (err)?.code === 'device-busy') continue;
          throw err;
        }
      }
      try {
        const lease = acquireLease(req, item.serial, req.owner, {
          ttlMs: req.ttlMs,
          preserveLonger: true,
          generation: null,
        });
        return {
          allocated: true,
          tier: 'free-isolated',
          serial: item.serial,
          avd: item.avd || null,
          origin: item.origin,
          generation: null,
          moduleId: req.moduleId,
          pinned: false,
          lease,
          reused: true,
          started: false,
          ready: Boolean(item.ready),
        };
      } catch (err) {
        if (/** @type {any} */ (err)?.code === 'device-busy') continue;
        throw err;
      }
    }

    // Tier 3: start a compatible AVD if capacity allows.
    const activeAvds = new Set([
      ...(status.running || []).map((x) => x.avd).filter(Boolean),
      ...allManaged.map((r) => r.avd).filter(Boolean),
    ]);
    const eligibleAvds = (status.avds || []).filter((avd) => {
      if (!matchesCandidateAvd(avd, req.avd)) return false;
      if (activeAvds.has(avd)) return false;
      return emu.isAvdAllowedForProject?.(avd, req.project, { cleanProfile: req.cleanProfile })?.allowed !== false;
    }).sort((a, b) => {
      const score = (name) => {
        const bind = emu.getAvdBinding?.(name);
        if (bind && bind.project === req.project && req.moduleId && bind.moduleId === req.moduleId) return 3;
        if (bind && bind.project === req.project && !bind.moduleId) return 2;
        if (!bind || !bind.project) return 1;
        return 0;
      };
      return score(b) - score(a);
    });

    if (!atCapacity && eligibleAvds.length > 0) {
      if (workloadPressure() >= 2) return { allocated: false, reason: 'busy' };
      const chosen = eligibleAvds[0];
      let started;
      let freshLease;
      const startBeganAt = now();
      try {
        started = await emu.start(chosen, {
          project: req.project,
          moduleId: req.moduleId,
          poolManaged: true,
          cleanProfile: req.cleanProfile,
        });
        assertPending(req);
        const lease = freshLease = acquireLease(req, started.serial, req.owner, {
          ttlMs: req.ttlMs,
          preserveLonger: true,
          generation: started.generation ?? null,
        });
        emu.noteActivity?.(started.serial);
        return {
          allocated: true,
          tier: 'started',
          serial: started.serial,
          avd: started.avd,
          origin: 'managed',
          generation: started.generation ?? null,
          moduleId: req.moduleId,
          pinned: false,
          lease,
          reused: false,
          started: true,
          startedAt: startBeganAt,
          ready: false,
        };
      } catch (err) {
        if (freshLease && !req.previousAllocations.has(freshLease.allocationId)) leasesSvc().release(started.serial, req.owner, { allocationId: freshLease.allocationId, generation: started.generation });
        await stopFreshGeneration(started);
        const code = /** @type {any} */ (err)?.code;
        if (code !== 'emulator-limit' && code !== 'already-running' && code !== 'memory-pressure') throw err;
      }
    }

    // Anti-starvation slot reclaim: when a starvation-protected head waiter needs a
    // capacity slot, gracefully close an idle, unpinned, unleased managed instance.
    if (atCapacity && fromQueueIndex === 0 && isStarvationProtected(req, cfg) && eligibleAvds.length > 0) {
      const victims = allManaged
        .filter((r) => !r.closing && !r.pinned && !r.projectUncertain && r.activeOps === 0 && !r.hasLive && !leases.get(r.serial))
        .sort((a, b) => a.idleSince - b.idleSince);
      for (const victim of victims) {
        const closing = emu.tryCloseManaged?.(victim.serial, { leases, idleShutdownMs: cfg.idleShutdownMs });
        if (closing?.closed) {
          void closing.promise?.catch(() => {});
          return { allocated: false, reason: 'reclaiming-slot' };
        }
      }
    }

    return { allocated: false, reason: atCapacity ? 'emulator-limit' : 'busy' };
  }

  /** Completes readiness wait after an instance has been claimed and leased. */
  async function finalizeAllocation(alloc, req) {
    const emu = emulatorSvc();
    const leases = leasesSvc();
    try {
      assertPending(req);
      if (!alloc.ready) {
        const remaining = req.deadlineAt ? Math.max(1, Math.min(readyTimeoutMs, req.deadlineAt - now())) : readyTimeoutMs;
        await Promise.race([
            emu.waitForReady?.(alloc.serial, { timeoutMs: remaining, pollMs: readyPollMs, signal: req.signal, sleepFn }),
            req.stopped.then((err) => { throw err; }),
          ]);
      }
      assertPending(req);
      const stillHeld = leases.holds(alloc.serial, req.owner, {
        allocationId: alloc.lease.allocationId,
        generation: alloc.generation,
      });
      if (!stillHeld) throw androidError('lease-lost', 409);
      leases.renew(alloc.serial, req.owner, req.ttlMs, {
        preserveLonger: true,
        allocationId: alloc.lease.allocationId,
        generation: alloc.generation,
      });
      emu.noteActivity?.(alloc.serial);
      const freshLease = leases.get(alloc.serial) || alloc.lease;
      const freshRec = alloc.origin === 'managed' ? emu.getManagedRecord?.(alloc.serial) : null;
      const elapsedMs = Math.max(0, now() - (alloc.startedAt ?? req.allocationBeganAt ?? req.acquireStartedAt ?? req.enqueuedAt));
      if (alloc.started) diag().recordColdStart?.(elapsedMs);
      else if (alloc.reused) diag().recordReusedStart?.(elapsedMs);
      return {
        serial: alloc.serial,
        avd: alloc.avd,
        origin: alloc.origin,
        generation: alloc.generation,
        allocationId: freshLease.allocationId,
        ownerType: freshLease.ownerType,
        expiresAt: freshLease.expiresAt,
        moduleId: freshRec?.moduleId ?? alloc.moduleId ?? null,
        pinned: Boolean(freshRec?.pinned ?? alloc.pinned),
        reused: alloc.reused,
        started: alloc.started,
        ready: true,
        queued: Boolean(req.wasQueued),
        queuePosition: 0,
        queueWaitMs: req.queueWaitMs || 0,
        startupMs: elapsedMs,
      };
    } catch (err) {
      const effectiveErr = requestError(req) || err;
      const cancelledOrBootFailed = effectiveErr?.code === 'acquire-cancelled'
        || effectiveErr?.code === 'acquire-timeout'
        || effectiveErr?.code === 'emulator-boot-timeout';
      if (effectiveErr?.code === 'acquire-cancelled' && alloc.started) diag().recordCancel?.('starting');
      await rollback(alloc, req, { stopOwnedStarting: alloc.started || cancelledOrBootFailed });
      throw effectiveErr;
    }
  }

  /** Scans the FIFO queue and grants available resources to compatible waiters. */
  async function pump() {
    ensureSubscribed();
    const grants = await runExclusive(async () => {
      expireQueueEntries();
      const awarded = [];
      let i = 0;
      while (i < queue.length) {
        const entry = queue[i];
        if (entry.settled) { removeFromQueue(entry); continue; }
        if (entry.signal?.aborted) {
          rejectEntry(entry, androidError('acquire-cancelled', 409));
          continue;
        }
        let attempt;
        try {
          attempt = await tryAllocateLocked(entry, { fromQueueIndex: i });
        } catch (err) {
          rejectEntry(entry, err);
          continue;
        }
        if (entry.settled || requestError(entry)) {
          if (attempt.allocated) await rollback(attempt, entry);
          rejectEntry(entry, requestError(entry) || androidError('acquire-cancelled', 409));
          continue;
        }
        if (attempt.allocated) {
          // Any earlier waiter that could not run while a later one ran increments skippedCount.
          for (let j = 0; j < i; j++) queue[j].skippedCount++;
          const idx = queue.indexOf(entry);
          if (idx >= 0) queue.splice(idx, 1);
          entry.queueWaitMs = Math.max(0, (entry.allocationBeganAt ?? now()) - entry.enqueuedAt);
          diag().recordQueueWait?.('avd', entry.queueWaitMs);
          awarded.push({ entry, alloc: attempt });
          continue;
        }
        i++;
      }
      return awarded;
    });

    for (const { entry, alloc } of grants) {
      finalizeAllocation(alloc, entry).then(
        (result) => { if (!resolveEntry(entry, result)) return rollback(alloc, entry); },
        (err) => rejectEntry(entry, err),
      ).catch((err) => rejectEntry(entry, err));
    }
  }

  /**
   * Acquires an isolated emulator for `(project, moduleId)` under `owner` in the
   * shared device-lease manager. Repeating the same target is idempotent and never
   * shortens a longer explicit `android_lease`.
   * @param {{
   *   owner?: string, chatId?: string, workspace?: string, project?: string,
   *   moduleId?: string | null, avd?: string | null, profile?: string | Record<string, any> | null,
   *   minutes?: number, timeoutMs?: number, cleanProfile?: boolean, requireManaged?: boolean,
   *   wait?: boolean, requestId?: string, signal?: AbortSignal | null,
   * }} params
   */
  async function acquire(params = {}) {
    ensureSubscribed();
    const emu = emulatorSvc();
    const leases = leasesSvc();
    const cfg = poolConfig();

    const owner = params.owner || (params.chatId ? `mcp:${sanitizeChatId(params.chatId)}` : '');
    if (!owner || !LEASE_OWNER_RE.test(owner)) throw androidError('invalid-lease-owner', 400);
    const project = normalizeProjectKey(params.project ?? params.workspace);
    if (!project) throw androidError('workspace-required', 400);
    if (emu.isRegistryUncertain?.()) throw androidError('emulator-assignment-uncertain', 403);

    const moduleId = normalizeModuleId(params.moduleId);
    const requestedAvd = requestedAvdOf(params.avd, params.profile);
    const minutes = params.minutes === undefined ? cfg.autoLeaseMinutes : params.minutes;
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_LEASE_MINUTES) {
      throw androidError('invalid-lease-minutes', 400);
    }
    const ttlMs = minutes * 60 * 1000;
    const queueTimeoutMs = params.timeoutMs === undefined ? cfg.queueTimeoutMs : params.timeoutMs;
    if (!Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 1) throw androidError('invalid-timeout', 400);
    const cleanProfile = params.cleanProfile === true;
    const requireManaged = params.requireManaged === true;
    const wait = params.wait !== false;
    const signal = params.signal || null;
    if (signal?.aborted) throw androidError('acquire-cancelled', 409);

    const controller = new AbortController();
    const req = {
      requestId: params.requestId || crypto.randomUUID(),
      owner,
      chatId: params.chatId ? sanitizeChatId(params.chatId) : (owner.startsWith('mcp:') ? owner.slice(4) : ''),
      project,
      moduleId,
      avd: requestedAvd,
      ttlMs,
      queueTimeoutMs,
      cleanProfile,
      requireManaged,
      signal: controller.signal,
      wasQueued: false,
      acquireStartedAt: now(),
      queueWaitMs: 0,
      enqueuedAt: now(),
      deadlineAt: now() + queueTimeoutMs,
      skippedCount: 0,
      settled: false,
      cancelled: false,
      previousAllocations: new Set(leases.list().filter((l) => l.owner === owner).map((l) => l.allocationId)),
    };

    let stopWaiting;
    const stopped = new Promise((resolve) => { stopWaiting = resolve; });
    const stop = (err) => { stopWaiting(err); controller.abort(); };
    Object.assign(req, { stopped, stopWaiting: stop });
    const deadlineTimer = setTimeoutFn(() => { req.timedOut = true; stop(androidError('acquire-timeout', 408)); }, queueTimeoutMs);
    const abort = () => stop(androidError('acquire-cancelled', 409));
    signal?.addEventListener('abort', abort, { once: true });
    pending.add(req);
    try {
      // Idempotent check + initial allocation inside serialized section.
      const immediate = await runExclusive(async () => {
        assertPending(req);
        leases.sweepExpired?.();
        expireQueueEntries();

        // 1. Idempotency: if `owner` already holds a live matching lease, return it without shortening TTL.
        const ownEmulatorLeases = leases.list().filter((l) => l.owner === owner && EMULATOR_SERIAL.test(l.serial));
        let cachedStatus = null;
        for (const existing of ownEmulatorLeases) {
          const access = emu.checkProjectAccess?.(existing.serial, { workspace: project });
          if (access && !access.allowed) continue;
          const rec = emu.getManagedRecord?.(existing.serial);
          if (rec && rec.closing) continue;
          if (rec && existing.generation !== undefined && existing.generation !== null && rec.generation !== existing.generation) continue;
          let candidateAvd = rec?.avd || null;
          if (!rec && requestedAvd) {
            cachedStatus ||= await emu.status({ workspace: project });
            const runningItem = (cachedStatus.running || []).find((x) => x.serial === existing.serial);
            if (!runningItem) continue;
            candidateAvd = runningItem.avd || null;
          }
          if (requestedAvd && candidateAvd !== requestedAvd) continue;
          if (moduleId && rec?.moduleId && rec.moduleId !== moduleId) continue;
          if (cleanProfile && rec && !rec.cleanProfile) continue;
          cachedStatus ||= await emu.status({ workspace: project });
          assertPending(req);
          const currentRecord = emu.getManagedRecord?.(existing.serial);
          if (rec && (!currentRecord || currentRecord.closing || currentRecord.generation !== rec.generation)) continue;
          const renewed = acquireLease(req, existing.serial, owner, {
            ttlMs,
            preserveLonger: true,
            generation: rec?.generation ?? existing.generation ?? null,
          });
          emu.noteActivity?.(existing.serial);
          return {
            kind: 'allocated',
            alloc: {
              allocated: true,
              serial: existing.serial,
              avd: candidateAvd,
              origin: rec ? 'managed' : 'external',
              generation: rec?.generation ?? existing.generation ?? null,
              moduleId: rec?.moduleId ?? moduleId,
              pinned: Boolean(rec?.pinned),
              lease: renewed,
              reused: true,
              started: false,
              ready: Boolean(cachedStatus.running?.find((x) => x.serial === existing.serial)?.ready),
            },
          };
        }

        // 2. Feasibility check: fail fast if no compatible AVD exists or requested AVD is foreign-isolated.
        const status = cachedStatus || await emu.status({ workspace: project });
        assertPending(req);
        const allManaged = emu.listManagedRecords?.() || [];
        if (requestedAvd) {
          const visibleRunning = (status.running || []).some((x) => x.avd === requestedAvd);
          const hostHasAvd = (status.avds || []).includes(requestedAvd);
          const ownManaged = allManaged.some((r) => r.avd === requestedAvd && r.project === project);
          if (!visibleRunning && !hostHasAvd && !ownManaged) {
            throw androidError('avd-not-found', 404);
          }
          if (!visibleRunning && !ownManaged) {
            const allowed = emu.isAvdAllowedForProject?.(requestedAvd, project, { cleanProfile });
            if (allowed && !allowed.allowed) {
              if (allowed.reason === 'unassigned') throw avdUnassignedError(requestedAvd);
              throw androidError(allowed.reason === 'assignment-uncertain' ? 'emulator-assignment-uncertain' : 'device-not-in-pool', 403);
            }
          }
        } else {
          const hasVisibleRunning = (status.running || []).length > 0;
          const hasOwnManaged = allManaged.some((r) => r.project === project);
          const access = (status.avds || []).map((avd) => emu.isAvdAllowedForProject?.(avd, project, { cleanProfile }));
          const hasAllowedAvd = access.some((a) => a?.allowed !== false);
          if (!hasVisibleRunning && !hasOwnManaged && !hasAllowedAvd) {
            const unassigned = access.findIndex((a) => a?.reason === 'unassigned');
            if (unassigned >= 0) throw avdUnassignedError(status.avds[unassigned]);
            const anyHostAvd = (status.avds || []).length > 0;
            throw androidError(anyHostAvd ? 'device-not-in-pool' : 'avd-not-found', anyHostAvd ? 403 : 404);
          }
        }

        // 3. Try allocating immediately (respecting FIFO waiters ahead).
        const attempt = await tryAllocateLocked(req, { fromQueueIndex: -1 });
        if (requestError(req)) {
          if (attempt.allocated) await rollback(attempt, req);
          assertPending(req);
        }
        if (attempt.allocated) return { kind: 'allocated', alloc: attempt };

        if (!wait) {
          throw Object.assign(androidError('device-busy', 409), { queueLength: queue.length });
        }
        if (queue.length >= cfg.maxAvdQueue) {
          throw Object.assign(androidError('avd-queue-full', 429), { queueLength: queue.length, maxAvdQueue: cfg.maxAvdQueue });
        }

        // 4. Enqueue FIFO while still inside the mutex so no release event can be missed.
        req.wasQueued = true;
        req.enqueuedAt = now();

        let resolveFn, rejectFn;
        const promise = new Promise((resolve, reject) => { resolveFn = resolve; rejectFn = reject; });
        req.resolve = resolveFn;
        req.reject = rejectFn;
        req.timer = setTimeoutFn(() => {
          const err = Object.assign(androidError('acquire-timeout', 408), {
            requestId: req.requestId,
            queueTimeoutMs,
            waitedMs: now() - req.enqueuedAt,
          });
          if (rejectEntry(req, err)) schedulePump();
        }, Math.max(1, req.deadlineAt - now()));
        /** @type {any} */ (req.timer)?.unref?.();
        if (signal) {
          req.onAbort = () => {
            if (rejectEntry(req, androidError('acquire-cancelled', 409))) schedulePump();
          };
          signal.addEventListener('abort', req.onAbort, { once: true });
        }
        queue.push(req);
        return { kind: 'queued', promise };
      });

      if (immediate.kind === 'queued') {
        schedulePump();
        return await immediate.promise;
      }
      return await finalizeAllocation(immediate.alloc, req);
    } finally { clearTimeoutFn(deadlineTimer); signal?.removeEventListener('abort', abort); pending.delete(req); removeFromQueue(req); }
  }

  /**
   * Releases only the caller's own current allocation, checking allocationId and
   * instance generation so a late release never harms a newer lease or reused serial.
   * @param {{
   *   serial?: string, owner?: string, chatId?: string, workspace?: string,
   *   allocationId?: string, generation?: number | null, unpin?: boolean,
   * }} params
   */
  function release(params = {}) {
    ensureSubscribed();
    const emu = emulatorSvc();
    const leases = leasesSvc();
    const owner = params.owner || (params.chatId ? `mcp:${sanitizeChatId(params.chatId)}` : '');
    if (!owner || !LEASE_OWNER_RE.test(owner)) throw androidError('invalid-lease-owner', 400);

    let serial = params.serial || '';
    if (!serial && params.allocationId) {
      const found = leases.list().find((l) => l.owner === owner && l.allocationId === params.allocationId);
      if (found) serial = found.serial;
      else return { released: false, reason: 'stale-allocation' };
    }
    if (!serial || !EMULATOR_SERIAL.test(serial)) throw androidError('invalid-serial', 400);
    if (!params.allocationId || !Object.hasOwn(params, 'generation') || params.generation === undefined) {
      return { released: false, reason: 'allocation-guards-required' };
    }

    if (params.workspace !== undefined) emu.assertAccessible?.(serial, { workspace: params.workspace });

    const held = leases.get(serial);
    if (!held) return { released: false, reason: 'no-lease' };
    if (held.owner !== owner) return { released: false, reason: 'not-owner' };
    if (params.allocationId !== undefined && held.allocationId !== params.allocationId) {
      return { released: false, reason: 'stale-allocation' };
    }
    const rec = emu.getManagedRecord?.(serial);
    if ((held.generation ?? null) !== params.generation || (rec && rec.generation !== params.generation)) {
      return { released: false, reason: 'generation-mismatch' };
    }
    if (params.generation !== undefined && params.generation !== null) {
      const expectedGen = rec?.generation ?? held.generation;
      if (expectedGen !== undefined && expectedGen !== null && expectedGen !== params.generation) {
        return { released: false, reason: 'generation-mismatch' };
      }
    }
    const released = leases.release(serial, owner, {
      allocationId: params.allocationId,
      generation: params.generation,
    });
    if (!released) return { released: false, reason: 'stale-allocation' };
    if (params.unpin === true && rec) {
      try { emu.pin(serial, false, { workspace: params.workspace }); } catch { /* ignore if not managed */ }
    }
    schedulePump();
    return {
      released: true,
      serial,
      allocationId: held.allocationId,
      ...(held.generation !== undefined ? { generation: held.generation } : {}),
    };
  }

  /** Cancels one queued request (by `requestId`) or all queued requests of `owner`. */
  function cancel({ requestId = null, owner = null, chatId = null } = {}) {
    const resolvedOwner = owner || (chatId ? `mcp:${sanitizeChatId(chatId)}` : null);
    let cancelled = 0;
    for (const entry of [...pending]) {
      const matchId = requestId ? entry.requestId === requestId : true;
      const matchOwner = resolvedOwner ? entry.owner === resolvedOwner : true;
      if (!matchId || !matchOwner) continue;
      if (!requestId && !resolvedOwner) continue;
      entry.cancelled = true;
      if (queue.includes(entry)) diag().recordCancel?.('queued');
      entry.stopWaiting?.(androidError('acquire-cancelled', 409));
      if (entry.reject) rejectEntry(entry, androidError('acquire-cancelled', 409));
      cancelled++;
    }
    if (cancelled > 0) schedulePump();
    return { cancelled: cancelled > 0, count: cancelled };
  }

  /**
   * Returns queue positions for the caller's pending requests without exposing
   * details of foreign projects.
   */
  function getQueueStatus({ owner = null, chatId = null, workspace = null, requestId = null } = {}) {
    expireQueueEntries();
    const resolvedOwner = owner || (chatId ? `mcp:${sanitizeChatId(chatId)}` : null);
    const project = workspace ? normalizeProjectKey(workspace) : null;
    const mine = [];
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      if (requestId && entry.requestId !== requestId) continue;
      if (resolvedOwner && entry.owner !== resolvedOwner) continue;
      if (project && entry.project !== project) continue;
      let compatiblePosition = 1;
      for (let j = 0; j < i; j++) {
        if (requestsCompete(queue[j], entry, { atCapacity: false })) compatiblePosition++;
      }
      mine.push({
        requestId: entry.requestId,
        position: i + 1,
        compatiblePosition,
        avd: entry.avd,
        moduleId: entry.moduleId,
        enqueuedAt: new Date(entry.enqueuedAt).toISOString(),
        deadlineAt: new Date(entry.deadlineAt).toISOString(),
        waitMs: Math.max(0, now() - entry.enqueuedAt),
        starvationProtected: isStarvationProtected(entry, poolConfig()),
      });
    }
    return { queueLength: queue.length, queued: mine };
  }

  /**
   * Handles chat loss / deletion: cancels queued requests, releases all leases held
   * by `mcp:<chatId>` (marking them lost so late tool calls fail with `lease-lost`),
   * updates idle timestamps and wakes waiting chats.
   */
  function onChatLost(chatId) {
    const clean = sanitizeChatId(chatId);
    if (!clean) return { cancelledQueue: 0, releasedSerials: [] };
    const owner = `mcp:${clean}`;
    const cancelled = cancel({ owner });
    const releasedSerials = leasesSvc().releaseByOwner?.(owner, { reason: 'chat-lost' }) || [];
    if (releasedSerials.length || cancelled.count) schedulePump();
    return { cancelledQueue: cancelled.count, releasedSerials };
  }

  /**
   * Deterministic maintenance tick: expires leases, detects dead chats (if `isChatAlive`
   * is supplied), expires queued requests, pumps FIFO waiters, and shuts down managed
   * emulators idle past the configured threshold (default 30 min).
   */
  async function sweep() {
    ensureSubscribed();
    const leases = leasesSvc();
    const emu = emulatorSvc();
    const cfg = poolConfig();

    const expiredLeases = leases.sweepExpired?.() || [];
    if (isChatAlive) {
      const seenChats = new Set();
      for (const lease of leases.list()) {
        if (lease.ownerType === 'mcp') seenChats.add(lease.owner.slice(4));
      }
      for (const entry of queue) {
        if (entry.chatId) seenChats.add(entry.chatId);
      }
      for (const chatId of seenChats) {
        if (chatId && !isChatAlive(chatId)) onChatLost(chatId);
      }
    }
    const expiredQueue = expireQueueEntries();
    if (queue.length > 0) await pump();
    const pressure = diag().checkMemoryPressure?.(cfg.memoryPressurePercent) || { underPressure: false };
    const idle = await emu.sweepIdle?.({
      leases,
      idleShutdownMs: cfg.idleShutdownMs,
      minEmulators: cfg.minEmulators,
      memoryPressure: pressure.underPressure || workloadPressure() >= 2,
      pressureIdleShutdownMs: cfg.pressureIdleShutdownMs,
    }) || { closed: [], skipped: [] };
    if (queue.length > 0) await pump();
    return {
      expiredLeases,
      expiredQueue,
      idleClosed: idle.closed,
      idleSkipped: idle.skipped,
      memoryPressure: pressure.underPressure || workloadPressure() >= 2,
    };
  }

  function startAutoSweep() {
    if (sweepTimer || options.autoSweep === false) return;
    const interval = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
    if (!Number.isFinite(interval) || interval <= 0) return;
    sweepTimer = setIntervalFn(() => { void sweep().catch(() => {}); }, interval);
    /** @type {any} */ (sweepTimer)?.unref?.();
  }

  function dispose() {
    if (sweepTimer) { clearIntervalFn(sweepTimer); sweepTimer = null; }
    if (unsubLeases) { unsubLeases(); unsubLeases = null; }
    if (unsubLifecycle) { unsubLifecycle(); unsubLifecycle = null; }
    for (const entry of [...queue]) {
      rejectEntry(entry, androidError('acquire-cancelled', 409));
    }
  }

  ensureSubscribed();
  startAutoSweep();

  return {
    acquire,
    release,
    cancel,
    getQueueStatus,
    onChatLost,
    sweep,
    pump,
    poolConfig,
    dispose,
  };
}

let shared = null;
/** Process-wide emulator pool shared by MCP tools, routes and chat lifecycle hooks. */
export function getAndroidEmulatorPool() {
  if (!shared) shared = createAndroidEmulatorPool();
  return shared;
}
export function setAndroidEmulatorPool(pool) {
  if (shared && shared !== pool) shared.dispose?.();
  shared = pool;
}
