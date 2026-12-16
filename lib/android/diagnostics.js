/**
 * Host resource sampling and pool performance diagnostics for Android Lab.
 *
 * Tracks bounded ring buffers for cold start, reused start, time-to-screenshot,
 * queue wait times (AVD, Gradle, ADB), reuse counts, cancellation counts,
 * memory-pressure shutdowns and clean-snapshot fallback reasons.
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const DEFAULT_MAX_SAMPLES = 64;
const BYTES_PER_MB = 1024 * 1024;

/**
 * Computes the exact median of finite numeric values, or null when empty.
 * @param {number[]} values
 * @returns {number | null}
 */
export function computeMedian(values) {
  const nums = (Array.isArray(values) ? values : []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : Math.round(((nums[mid - 1] + nums[mid]) / 2) * 100) / 100;
}

/**
 * Parses `/proc/meminfo` (Linux) into total and available bytes.
 * @param {string} text
 * @returns {{ totalBytes: number, availableBytes: number } | null}
 */
export function parseProcMeminfo(text) {
  const map = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_()]+):\s+(\d+)\s+kB/.exec(line);
    if (m) map.set(m[1], Number(m[2]) * 1024);
  }
  const totalBytes = map.get('MemTotal');
  if (!totalBytes || totalBytes <= 0) return null;
  const availableBytes = map.has('MemAvailable')
    ? map.get('MemAvailable')
    : (map.get('MemFree') || 0) + (map.get('Buffers') || 0) + (map.get('Cached') || 0);
  return { totalBytes, availableBytes: Math.max(0, Math.min(totalBytes, availableBytes)) };
}

/**
 * Samples host RAM and CPU load. Uses `/proc/meminfo` on Linux for accurate
 * available memory (excluding reclaimable page cache), falling back to `os`.
 * @param {{ fsModule?: typeof fs, osModule?: typeof os, now?: () => number }} [opts]
 */
export function sampleHostResources({ fsModule = fs, osModule = os, now = Date.now } = {}) {
  let totalBytes = osModule.totalmem();
  let availableBytes = osModule.freemem();
  try {
    const meminfo = fsModule.readFileSync('/proc/meminfo', 'utf8');
    const parsed = parseProcMeminfo(meminfo);
    if (parsed) {
      totalBytes = parsed.totalBytes;
      availableBytes = parsed.availableBytes;
    }
  } catch { /* non-Linux or unreadable /proc/meminfo */ }
  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const usedRamPercent = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 1000) / 10 : 0;
  const cpuCores = Math.max(1, (osModule.cpus?.() || []).length || 1);
  const [load1m = 0, load5m = 0, load15m = 0] = osModule.loadavg?.() || [0, 0, 0];
  const cpuLoadPercent = Math.round((load1m / cpuCores) * 1000) / 10;
  return {
    sampledAt: new Date(now()).toISOString(),
    cpuCores,
    load1m: Math.round(load1m * 100) / 100,
    load5m: Math.round(load5m * 100) / 100,
    load15m: Math.round(load15m * 100) / 100,
    cpuLoadPercent,
    totalRamMb: Math.round(totalBytes / BYTES_PER_MB),
    availableRamMb: Math.round(availableBytes / BYTES_PER_MB),
    usedRamMb: Math.round(usedBytes / BYTES_PER_MB),
    usedRamPercent,
  };
}

/**
 * Reads RSS (MB) and CPU ticks for a single PID from Linux `/proc`.
 * @param {number} pid
 * @param {{ fsModule?: typeof fs }} [opts]
 */
export function sampleProcessStats(pid, { fsModule = fs } = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  try {
    const status = fsModule.readFileSync(`/proc/${pid}/status`, 'utf8');
    const rssKb = Number(/^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1] || 0);
    const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)?.[1] || 0);
    const stat = fsModule.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    if (end < 0) return null;
    const fields = stat.slice(end + 2).split(' ');
    const utime = Number(fields[11] || 0);
    const stime = Number(fields[12] || 0);
    return {
      pid,
      ppid,
      rssMb: Math.round((rssKb / 1024) * 10) / 10,
      cpuTicks: utime + stime,
      startTicks: fields[19],
    };
  } catch {
    return null;
  }
}

/**
 * Samples RSS and CPU ticks for an emulator process and its direct children
 * (the `emulator` launcher typically spawns `qemu-system-*`).
 * @param {number} rootPid
 * @param {{ fsModule?: typeof fs }} [opts]
 */
export function sampleProcessTreeStats(rootPid, { fsModule = fs } = {}) {
  const root = sampleProcessStats(rootPid, { fsModule });
  if (!root) return null;
  let rssMb = root.rssMb;
  let cpuTicks = root.cpuTicks;
  const pids = [rootPid];
  const members = [root];
  try {
    const entries = fsModule.readdirSync('/proc').filter((x) => /^\d+$/.test(x));
    for (const entry of entries) {
      const pid = Number(entry);
      if (pid === rootPid) continue;
      const stats = sampleProcessStats(pid, { fsModule });
      if (stats && stats.ppid === rootPid) {
        pids.push(pid);
        members.push(stats);
        rssMb += stats.rssMb;
        cpuTicks += stats.cpuTicks;
      }
    }
  } catch { /* best-effort tree scan */ }
  return {
    pid: rootPid,
    pids,
    members,
    rssMb: Math.round(rssMb * 10) / 10,
    cpuTicks,
  };
}

function summarizeSeries(samples) {
  if (!samples.length) return { count: 0, lastMs: null, medianMs: null, maxMs: null };
  return {
    count: samples.length,
    lastMs: samples[samples.length - 1],
    medianMs: computeMedian(samples),
    maxMs: Math.max(...samples),
  };
}

/**
 * @param {{
 *   maxSamples?: number,
 *   sampleHost?: () => ReturnType<typeof sampleHostResources>,
 *   now?: () => number,
 * }} [options]
 */
export function createAndroidDiagnostics(options = {}) {
  const maxSamples = Math.max(4, Number(options.maxSamples) || DEFAULT_MAX_SAMPLES);
  const now = options.now || Date.now;
  const sampleHost = options.sampleHost || (() => sampleHostResources({ now }));

  /** @type {Record<string, number[]>} */
  const series = {
    coldStartMs: [],
    reusedStartMs: [],
    timeToScreenshotMs: [],
    avdQueueWaitMs: [],
    gradleQueueWaitMs: [],
    adbQueueWaitMs: [],
  };

  const counters = {
    coldStarts: 0,
    reusedStarts: 0,
    screenshots: 0,
    pressureShutdowns: 0,
    cancelledQueued: 0,
    cancelledStarting: 0,
    cancelledRunning: 0,
    snapshotLoads: 0,
    snapshotFallbacks: 0,
    lastSnapshotFallbackReason: 'disabled-by-default',
  };

  function push(key, value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return;
    const arr = series[key];
    if (!arr) return;
    arr.push(Math.round(n));
    if (arr.length > maxSamples) arr.shift();
  }

  return {
    recordColdStart(ms) {
      counters.coldStarts++;
      push('coldStartMs', ms);
    },
    recordReusedStart(ms) {
      counters.reusedStarts++;
      push('reusedStartMs', ms);
    },
    recordScreenshot(ms) {
      counters.screenshots++;
      push('timeToScreenshotMs', ms);
    },
    recordQueueWait(queueName, ms) {
      if (queueName === 'avd') push('avdQueueWaitMs', ms);
      else if (queueName === 'gradle') push('gradleQueueWaitMs', ms);
      else if (queueName === 'adb') push('adbQueueWaitMs', ms);
    },
    recordCancel(stage) {
      if (stage === 'queued') counters.cancelledQueued++;
      else if (stage === 'starting') counters.cancelledStarting++;
      else if (stage === 'running') counters.cancelledRunning++;
    },
    recordPressureShutdown(count = 1) {
      if (Number.isInteger(count) && count > 0) counters.pressureShutdowns += count;
    },
    recordSnapshotOutcome({ used = false, reason = 'disabled-by-default' } = {}) {
      if (used) {
        counters.snapshotLoads++;
      } else {
        counters.snapshotFallbacks++;
        counters.lastSnapshotFallbackReason = String(reason || 'unknown');
      }
    },
    /**
     * Checks whether host RAM utilization meets or exceeds `thresholdPercent`.
     * @param {number} [thresholdPercent]
     */
    checkMemoryPressure(thresholdPercent = 85) {
      const host = sampleHost();
      const underPressure = host.usedRamPercent >= thresholdPercent;
      return {
        underPressure,
        thresholdPercent,
        usedRamPercent: host.usedRamPercent,
        availableRamMb: host.availableRamMb,
        totalRamMb: host.totalRamMb,
        host,
      };
    },
    /**
     * Returns a serializable diagnostics snapshot for REST status and tests.
     * @param {{ memoryPressurePercent?: number, queues?: Record<string, any> | null, processes?: any[] | null }} [opts]
     */
    snapshot({ memoryPressurePercent = 85, queues = null, processes = null } = {}) {
      const pressure = this.checkMemoryPressure(memoryPressurePercent);
      const totalAcquires = counters.coldStarts + counters.reusedStarts;
      const reuseRate = totalAcquires > 0 ? Math.round((counters.reusedStarts / totalAcquires) * 1000) / 10 : 0;
      return {
        host: pressure.host,
        memoryPressure: {
          underPressure: pressure.underPressure,
          thresholdPercent: pressure.thresholdPercent,
          usedRamPercent: pressure.usedRamPercent,
          pressureShutdowns: counters.pressureShutdowns,
        },
        timings: {
          coldStartMs: summarizeSeries(series.coldStartMs),
          reusedStartMs: summarizeSeries(series.reusedStartMs),
          timeToScreenshotMs: summarizeSeries(series.timeToScreenshotMs),
          avdQueueWaitMs: summarizeSeries(series.avdQueueWaitMs),
          gradleQueueWaitMs: summarizeSeries(series.gradleQueueWaitMs),
          adbQueueWaitMs: summarizeSeries(series.adbQueueWaitMs),
        },
        reuse: {
          coldStarts: counters.coldStarts,
          reusedStarts: counters.reusedStarts,
          reuseRate,
        },
        cancellations: {
          queued: counters.cancelledQueued,
          starting: counters.cancelledStarting,
          running: counters.cancelledRunning,
        },
        snapshots: {
          loads: counters.snapshotLoads,
          fallbacks: counters.snapshotFallbacks,
          lastFallbackReason: counters.lastSnapshotFallbackReason,
        },
        ...(queues ? { queues } : {}),
        ...(processes ? { processes } : {}),
      };
    },
    reset() {
      for (const arr of Object.values(series)) arr.length = 0;
      counters.coldStarts = 0;
      counters.reusedStarts = 0;
      counters.screenshots = 0;
      counters.pressureShutdowns = 0;
      counters.cancelledQueued = 0;
      counters.cancelledStarting = 0;
      counters.cancelledRunning = 0;
      counters.snapshotLoads = 0;
      counters.snapshotFallbacks = 0;
      counters.lastSnapshotFallbackReason = 'disabled-by-default';
    },
  };
}

let shared = null;
/** Process-wide Android host/pool diagnostics collector. */
export function getAndroidDiagnostics() {
  if (!shared) shared = createAndroidDiagnostics();
  return shared;
}
/** Test hook; null restores a fresh collector on next use. */
export function setAndroidDiagnostics(instance) { shared = instance; }

/** Linux USER_HZ is queried explicitly; unavailable clock data yields no percentage. */
export function readClockTicksPerSecond() {
  try { const n = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8' }).trim()); return n > 0 ? n : null; }
  catch { return null; }
}

/** Per-emulator CPU percentage, where 100% is one logical core. */
export function createProcessCpuSampler({ clockTicksPerSecond = readClockTicksPerSecond(), now = () => performance.now() } = {}) {
  const previous = new Map();
  return (key, stats) => {
    const at = now();
    const before = previous.get(key);
    if (!stats) { previous.delete(key); return { cpuPercent: null, cpuSampleMs: null, clockTicksPerSecond }; }
    previous.set(key, { at, members: stats.members });
    const elapsed = before ? at - before.at : 0;
    let delta = 0;
    if (before && elapsed > 0 && clockTicksPerSecond) {
      for (const member of stats.members) {
        const old = before.members.find(p => p.pid === member.pid && p.startTicks === member.startTicks);
        if (old) delta += Math.max(0, member.cpuTicks - old.cpuTicks);
      }
    }
    return { cpuPercent: before && elapsed > 0 && clockTicksPerSecond ? Math.round(delta / clockTicksPerSecond / (elapsed / 1000) * 10000) / 100 : null,
      cpuSampleMs: elapsed || null, clockTicksPerSecond };
  };
}
