/**
 * Periodic watch over the system temp directory. Free space is read every five
 * minutes; the full scan (and the cleanup, once a human enabled it) runs hourly
 * in a worker thread. On many Linux systems /tmp lives in RAM, so leftovers
 * there take memory away from the server.
 */
import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { loadSettings } from '../persist/settings.js';
import { writeJsonAtomic } from '../persist/atomic-write.js';
import { resolveDataPath } from '../runtime-paths.js';
import { publishNotification } from '../notifications/notification-store.ts';

export const TEMP_CHECK_INTERVAL_MS = 5 * 60 * 1000;
export const TEMP_SCAN_INTERVAL_MS = 60 * 60 * 1000;
const SCAN_TIMEOUT_MS = 10 * 60 * 1000;
const MB = 1024 * 1024;
export const TEMP_LIMIT_DEFAULTS = Object.freeze({ maxUsedMb: 8192, maxUsedPercent: 50 });

/** @typedef {{ dir: string, totalMb: number, usedMb: number, freeMb: number, usedPercent: number }} TempUsage */

/** Cleanup is off until a human turns it on; until then every scan is a dry run. */
export function getTempFilesSettings(settings = loadSettings()) {
  return { cleanupEnabled: settings?.tempFiles?.cleanupEnabled === true };
}

/** @param {Record<string, string | undefined>} [env] */
export function resolveTempLimits(env = process.env) {
  const read = (name, fallback, max) => {
    const value = Number(env[name]);
    return value > 0 && value <= max ? value : fallback;
  };
  return {
    maxUsedMb: read('CRETLI_TEMP_MAX_USED_MB', TEMP_LIMIT_DEFAULTS.maxUsedMb, Number.MAX_SAFE_INTEGER),
    maxUsedPercent: read('CRETLI_TEMP_MAX_USED_PERCENT', TEMP_LIMIT_DEFAULTS.maxUsedPercent, 100),
  };
}

/**
 * Usage of the filesystem that holds the temp directory. `dedicated` is false when
 * that is the root disk: its usage then says nothing about temp files.
 *
 * @param {string} [dir]
 * @returns {Promise<(TempUsage & { dedicated: boolean }) | null>}
 */
export async function readTempUsage(dir = os.tmpdir()) {
  try {
    const [space, own, root] = await Promise.all([fs.promises.statfs(dir), fs.promises.stat(dir), fs.promises.stat('/')]);
    const total = Number(space.blocks) * Number(space.bsize);
    const used = total - Number(space.bfree) * Number(space.bsize);
    return {
      dir,
      totalMb: Math.round(total / MB),
      usedMb: Math.round(used / MB),
      freeMb: Math.round(Number(space.bavail) * Number(space.bsize) / MB),
      usedPercent: total > 0 ? Math.round(used / total * 100) : 0,
      dedicated: own.dev !== root.dev,
    };
  } catch {
    return null;
  }
}

/**
 * @param {{ remove: boolean, dir?: string }} options
 * @returns {Promise<import('./temp-scan.js').TempScanResult>}
 */
export function runTempScan(options) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./temp-scan-worker.js', import.meta.url), { workerData: options, execArgv: [] });
    const timer = setTimeout(() => { void worker.terminate(); reject(new Error('temp_scan_timeout')); }, SCAN_TIMEOUT_MS);
    const settle = (fn, value) => { clearTimeout(timer); fn(value); };
    worker.once('message', (value) => settle(resolve, value));
    worker.once('error', (error) => settle(reject, error));
    worker.once('exit', (code) => settle(reject, new Error(`temp scan worker exited with ${code}`)));
  });
}

/** Start of the open alarm episode, kept on disk so a server restart does not notify again. */
const episodeStore = {
  load() {
    try { return Number(JSON.parse(fs.readFileSync(resolveDataPath('temp-files-alarm.json'), 'utf8')).alarmSince) || 0; } catch { return 0; }
  },
  save(alarmSince) { writeJsonAtomic(resolveDataPath('temp-files-alarm.json'), { alarmSince }); },
};

/**
 * @param {{
 *   episodes?: { load: () => number, save: (alarmSince: number) => void },
 *   now?: () => number, env?: Record<string, string | undefined>,
 *   readUsage?: () => ReturnType<typeof readTempUsage>, scan?: typeof runTempScan,
 *   isCleanupEnabled?: () => boolean, publish?: (input: Record<string, unknown>) => unknown,
 *   recordDiagnostic?: (event: string, details: Record<string, unknown>) => unknown,
 * }} [deps]
 */
export function createTempFilesMonitor(deps = {}) {
  const now = deps.now || Date.now;
  const readUsage = deps.readUsage || readTempUsage;
  const scan = deps.scan || runTempScan;
  const isCleanupEnabled = deps.isCleanupEnabled || (() => getTempFilesSettings().cleanupEnabled);
  const publish = deps.publish || ((input) => publishNotification(input));
  let recordDiagnostic = deps.recordDiagnostic || (() => {});
  /** @type {Awaited<ReturnType<typeof readTempUsage>>} */
  let usage = null;
  /** @type {import('./temp-scan.js').TempScanResult | null} */
  let lastScan = null;
  /** @type {import('./temp-scan.js').TempScanResult | null} */
  let lastCleanup = null;
  let lastScanAt = -Infinity;
  const episodes = deps.episodes || episodeStore;
  let alarmSince = -1;
  /** @type {Promise<import('./temp-scan.js').TempScanResult> | null} */
  let running = null;

  /** One scan at a time: a caller during a scan waits for it and then runs its own. */
  async function runScan(remove) {
    while (running) await running.catch(() => {});
    running = Promise.resolve(scan({ remove }));
    try {
      lastScan = await running;
      lastScanAt = now();
      if (!lastScan.dryRun) lastCleanup = lastScan;
      return lastScan;
    } finally {
      running = null;
    }
  }

  /** On a shared root disk only the measured temp files count, against the MB limit. */
  function isOverLimit() {
    const limits = resolveTempLimits(deps.env);
    if (usage?.dedicated) return usage.usedMb > limits.maxUsedMb || usage.usedPercent > limits.maxUsedPercent;
    return (lastScan?.bytes ?? 0) / MB > limits.maxUsedMb;
  }

  async function updateAlarm() {
    if (alarmSince < 0) alarmSince = episodes.load();
    const over = isOverLimit();
    if (over === alarmSince > 0) return;
    alarmSince = over ? now() : 0;
    try { episodes.save(alarmSince); } catch { /* at worst one repeated notification after a restart */ }
    if (!over) return;
    const usedMb = usage?.dedicated ? usage.usedMb : Math.round((lastScan?.bytes ?? 0) / MB);
    try {
      await publish({
        category: 'system',
        severity: 'warning',
        title: 'Temporary files take a lot of space',
        body: `${(usedMb / 1024).toFixed(1)} GB in use in the temp directory. See Settings → Diagnostics → Performance.`,
        // A new episode needs a new fingerprint; the store drops repeated ones.
        fingerprint: `temp-files:${alarmSince}`,
      });
    } catch {
      // A failing notification store must not stop the monitoring.
    }
  }

  return {
    setDiagnosticRecorder(fn) { recordDiagnostic = fn; },

    /** Periodic pass. */
    async tick() {
      usage = await readUsage();
      let scanned = false;
      if (now() - lastScanAt >= TEMP_SCAN_INTERVAL_MS) {
        const result = await runScan(isCleanupEnabled());
        scanned = true;
        if (result.removed) {
          usage = await readUsage();
          console.log(`[temp-files] removed ${result.removed} item(s), ${result.freedBytes} bytes`);
        }
        recordDiagnostic('temp-files', { tempFiles: { ...usage, ...result } });
      }
      await updateAlarm();
      return { usedMb: usage?.usedMb ?? null, scanned, alarm: alarmSince > 0, removed: scanned ? lastScan?.removed ?? 0 : 0 };
    },

    /** Human request from Settings: removes regardless of the automatic switch. */
    async cleanupNow() {
      const result = await runScan(true);
      usage = await readUsage();
      recordDiagnostic('temp-files', { tempFiles: { ...usage, ...result } });
      await updateAlarm();
      return result;
    },

    status() {
      return {
        usage,
        limits: resolveTempLimits(deps.env),
        alarm: alarmSince > 0,
        cleanupEnabled: isCleanupEnabled(),
        scanning: running !== null,
        lastScan,
        lastCleanup,
      };
    },
  };
}

/** Shared by the periodic job, the HTTP routes and the health snapshot. */
export const tempFilesMonitor = createTempFilesMonitor();

/** The job itself is always on: the switch only decides whether a scan removes anything. */
export const tempFilesJob = Object.freeze({
  id: 'temp_files',
  label: 'Temporary files',
  settingKey: 'tempFiles',
  intervalMs: TEMP_CHECK_INTERVAL_MS,
  runOnStart: true,
  jitterMs: 60_000,
  isEnabled: () => true,
  run: () => tempFilesMonitor.tick(),
});
