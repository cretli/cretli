/**
 * Owner switch "keep the screen on" (`keepAwake` in the device registry).
 *
 * While a device with the switch on is connected, a harmless key event
 * (KEYCODE_UNKNOWN) counts as user activity and restarts its screen timeout.
 * KEYCODE_WAKEUP is not enough: on an awake screen it does not reset the timer.
 * It works on battery and changes no Android setting, so there is nothing to
 * restore: switching it off, disconnecting or stopping Cretli brings the normal
 * timeout back. A screen that is off or shows the lock screen is left alone, so
 * the switch never wakes a device and never keeps a locked one lit.
 */

import { adbSerialFor } from '../devices/probe.js';
import { getDevicesService } from '../devices/service.js';
import { createAndroidService, resolveAndroidAdbPath, runAdb } from './adb.js';
import { getDeviceLeaseManager } from './device-lease.js';
import { parseKeyguard, parseWakefulness } from './device-use.js';

/** Below the shortest Android screen timeout (15 s), with room for a slow probe. */
export const KEEP_AWAKE_INTERVAL_MS = 8000;
const PROBE_TIMEOUT_MS = 4000;

/**
 * @param {{ devices?: any, adbService?: { list: () => Promise<Array<{ serial: string }>> }, runner?: typeof runAdb,
 *   getAdbPath?: () => string, leases?: any, intervalMs?: number,
 *   setIntervalFn?: typeof setInterval, clearIntervalFn?: typeof clearInterval }} [options]
 */
export function createKeepAwake(options = {}) {
  const devices = () => options.devices || getDevicesService();
  const adbService = options.adbService || createAndroidService();
  const runner = options.runner || runAdb;
  const getAdbPath = options.getAdbPath || resolveAndroidAdbPath;
  const leases = () => options.leases || getDeviceLeaseManager();
  const setIntervalFn = options.setIntervalFn || setInterval;
  const clearIntervalFn = options.clearIntervalFn || clearInterval;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  /** @type {Promise<string[]> | null} */
  let running = null;

  const wanted = () => (devices().store.list() || []).filter((d) => d.platform === 'android' && d.kind === 'adb-wifi' && d.keepAwake === true);

  /** Resolves to true when the screen timeout of `serial` was restarted. @param {string} serial */
  async function poke(serial) {
    const shell = async (...args) => (await runner(getAdbPath(), ['-s', serial, 'shell', ...args], { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1024 * 1024 })).toString('utf8');
    return leases().withDeviceSlot(null, async () => {
      const [power, policy] = await Promise.all([shell('dumpsys', 'power'), shell('dumpsys', 'window', 'policy')]);
      if (parseWakefulness(power) !== 'Awake' || parseKeyguard(policy).showing !== false) return false;
      await shell('input', 'keyevent', '0');
      return true;
    });
  }

  async function run() {
    const serials = new Set(wanted().map((d) => adbSerialFor(d)).filter(Boolean));
    if (!serials.size) return [];
    const live = (await adbService.list()).map((d) => d.serial).filter((serial) => serials.has(serial));
    const results = await Promise.all(live.map((serial) => poke(serial).catch(() => false)));
    return live.filter((_, i) => results[i]);
  }

  /** One pass; overlapping calls share it. Resolves to the serials kept awake. */
  function tick() {
    if (!running) running = run().catch(() => []).finally(() => { running = null; });
    return running;
  }

  return {
    tick,
    start() {
      if (timer) return;
      timer = setIntervalFn(() => { void tick(); }, options.intervalMs ?? KEEP_AWAKE_INTERVAL_MS);
      /** @type {any} */ (timer)?.unref?.();
    },
    stop() {
      if (timer) clearIntervalFn(timer);
      timer = null;
    },
  };
}

/** @type {ReturnType<typeof createKeepAwake> | null} */
let shared = null;
/** Starts the process-wide worker once. */
export function startKeepAwake() {
  if (!shared) shared = createKeepAwake();
  shared.start();
  return shared;
}
