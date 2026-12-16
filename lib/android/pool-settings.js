/**
 * Android emulator pool settings and validation.
 *
 * Defaults reflect the trial policy:
 * - maxEmulators: 2 (host-wide emulator cap)
 * - minEmulators: 0 (scale down to zero when idle)
 * - autoLeaseMinutes: 10 (auto-renewed on the owner's active operations)
 * - queueTimeoutMinutes: 5 (FIFO wait deadline)
 * - idleShutdownMinutes: 30 (idle cutoff counted from last use or release)
 * - maxGradleBuilds: 1 (bounded Gradle build concurrency, separate from AVD/ADB)
 * - maxAdbOps: 8 (bounded ADB operation concurrency, separate from Gradle/AVD)
 * - maxAvdQueue: 16 (bounded AVD acquire waiting queue)
 * - memoryPressurePercent: 85 (host RAM usage threshold for early idle shutdown)
 * - pressureIdleShutdownMinutes: 5 (idle cutoff under host memory pressure)
 * - cleanSnapshotsEnabled: false (clean-environment snapshots unavailable pending a trusted clean lifecycle)
 */

export const ANDROID_POOL_DEFAULTS = Object.freeze({
  maxEmulators: 2,
  minEmulators: 0,
  autoLeaseMinutes: 10,
  queueTimeoutMinutes: 5,
  idleShutdownMinutes: 30,
  maxGradleBuilds: 1,
  maxGradleQueue: 8,
  maxAdbOps: 8,
  maxAvdQueue: 16,
  memoryPressurePercent: 85,
  pressureIdleShutdownMinutes: 5,
  cleanSnapshotsEnabled: false,
});

export const ANDROID_POOL_LIMITS = Object.freeze({
  maxEmulators: Object.freeze({ min: 1, max: 8 }),
  minEmulators: Object.freeze({ min: 0, max: 8 }),
  autoLeaseMinutes: Object.freeze({ min: 1, max: 30 }),
  queueTimeoutMinutes: Object.freeze({ min: 1, max: 60 }),
  idleShutdownMinutes: Object.freeze({ min: 1, max: 240 }),
  maxGradleBuilds: Object.freeze({ min: 1, max: 4 }),
  maxGradleQueue: Object.freeze({ min: 1, max: 64 }),
  maxAdbOps: Object.freeze({ min: 1, max: 32 }),
  maxAvdQueue: Object.freeze({ min: 1, max: 64 }),
  memoryPressurePercent: Object.freeze({ min: 50, max: 98 }),
  pressureIdleShutdownMinutes: Object.freeze({ min: 1, max: 60 }),
});

/**
 * Normalizes a partial or raw `androidPool` settings object into safe bounded
 * values plus derived millisecond durations.
 * @param {unknown} raw
 */
export function normalizeAndroidPoolSettings(raw) {
  const cfg = raw && typeof raw === 'object' ? /** @type {Record<string, any>} */ (raw) : {};
  const intInRange = (key, fallback) => {
    const bounds = ANDROID_POOL_LIMITS[key];
    const n = Math.round(Number(cfg[key]));
    return Number.isFinite(n) && n >= bounds.min && n <= bounds.max ? n : fallback;
  };
  const maxEmulators = intInRange('maxEmulators', ANDROID_POOL_DEFAULTS.maxEmulators);
  const rawMin = intInRange('minEmulators', ANDROID_POOL_DEFAULTS.minEmulators);
  const minEmulators = Math.min(rawMin, maxEmulators);
  const autoLeaseMinutes = intInRange('autoLeaseMinutes', ANDROID_POOL_DEFAULTS.autoLeaseMinutes);
  const queueTimeoutMinutes = intInRange('queueTimeoutMinutes', ANDROID_POOL_DEFAULTS.queueTimeoutMinutes);
  const idleShutdownMinutes = intInRange('idleShutdownMinutes', ANDROID_POOL_DEFAULTS.idleShutdownMinutes);
  const maxGradleBuilds = intInRange('maxGradleBuilds', ANDROID_POOL_DEFAULTS.maxGradleBuilds);
  const maxAdbOps = intInRange('maxAdbOps', ANDROID_POOL_DEFAULTS.maxAdbOps);
  const maxAvdQueue = intInRange('maxAvdQueue', ANDROID_POOL_DEFAULTS.maxAvdQueue);
  const memoryPressurePercent = intInRange('memoryPressurePercent', ANDROID_POOL_DEFAULTS.memoryPressurePercent);
  const rawPressureIdle = intInRange('pressureIdleShutdownMinutes', ANDROID_POOL_DEFAULTS.pressureIdleShutdownMinutes);
  const pressureIdleShutdownMinutes = Math.min(rawPressureIdle, idleShutdownMinutes);
  const cleanSnapshotsEnabled = false;
  return {
    maxEmulators,
    minEmulators,
    autoLeaseMinutes,
    queueTimeoutMinutes,
    idleShutdownMinutes,
    maxGradleBuilds,
    maxGradleQueue: intInRange('maxGradleQueue', ANDROID_POOL_DEFAULTS.maxGradleQueue),
    maxAdbOps,
    maxAvdQueue,
    memoryPressurePercent,
    pressureIdleShutdownMinutes,
    cleanSnapshotsEnabled,
    autoLeaseMs: autoLeaseMinutes * 60 * 1000,
    queueTimeoutMs: queueTimeoutMinutes * 60 * 1000,
    idleShutdownMs: idleShutdownMinutes * 60 * 1000,
    pressureIdleShutdownMs: pressureIdleShutdownMinutes * 60 * 1000,
  };
}

/**
 * Validates and merges a settings patch for `androidPool`.
 * @param {Record<string, any>} incoming
 * @param {Record<string, any> | null | undefined} current
 * @returns {{ ok: true, value: Record<string, number | boolean> } | { ok: false, message: string }}
 */
export function validateAndroidPoolPatch(incoming, current) {
  const base = normalizeAndroidPoolSettings(current);
  /** @type {Record<string, number | boolean>} */
  const next = {
    maxEmulators: base.maxEmulators,
    minEmulators: base.minEmulators,
    autoLeaseMinutes: base.autoLeaseMinutes,
    queueTimeoutMinutes: base.queueTimeoutMinutes,
    idleShutdownMinutes: base.idleShutdownMinutes,
    maxGradleBuilds: base.maxGradleBuilds,
    maxGradleQueue: base.maxGradleQueue,
    maxAdbOps: base.maxAdbOps,
    maxAvdQueue: base.maxAvdQueue,
    memoryPressurePercent: base.memoryPressurePercent,
    pressureIdleShutdownMinutes: base.pressureIdleShutdownMinutes,
    cleanSnapshotsEnabled: base.cleanSnapshotsEnabled,
  };
  const keys = /** @type {Array<keyof typeof ANDROID_POOL_LIMITS>} */ (Object.keys(ANDROID_POOL_LIMITS));
  for (const key of keys) {
    if (typeof incoming[key] === 'undefined') continue;
    const value = Number(incoming[key]);
    const bounds = ANDROID_POOL_LIMITS[key];
    if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
      return { ok: false, message: `androidPool.${key} must be an integer between ${bounds.min} and ${bounds.max}.` };
    }
    next[key] = value;
  }
  if (typeof incoming.cleanSnapshotsEnabled !== 'undefined') {
    if (incoming.cleanSnapshotsEnabled !== false) {
      return { ok: false, message: 'androidPool.cleanSnapshotsEnabled is unavailable; only false is supported.' };
    }
    next.cleanSnapshotsEnabled = incoming.cleanSnapshotsEnabled;
  }
  if (Number(next.minEmulators) > Number(next.maxEmulators)) {
    return { ok: false, message: `androidPool.minEmulators (${next.minEmulators}) cannot exceed androidPool.maxEmulators (${next.maxEmulators}).` };
  }
  if (Number(next.pressureIdleShutdownMinutes) > Number(next.idleShutdownMinutes)) {
    return { ok: false, message: `androidPool.pressureIdleShutdownMinutes (${next.pressureIdleShutdownMinutes}) cannot exceed androidPool.idleShutdownMinutes (${next.idleShutdownMinutes}).` };
  }
  return { ok: true, value: next };
}

const settingsListeners = new Set();
/** Subscribe to successful durable settings changes. */
export function onAndroidPoolSettingsChanged(listener) { settingsListeners.add(listener); return () => settingsListeners.delete(listener); }
export function notifyAndroidPoolSettingsChanged() { for (const listener of settingsListeners) listener(); }
