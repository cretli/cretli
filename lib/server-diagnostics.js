import { takeSlowestWatcherReadTiming } from './watcher-read-timing.js';
import { takeIntervalLatency } from './server-health/route-histogram.js';
import { takeSlowestDecisionTimings } from './server-health/decision-timings.js';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'fs';
import os from 'os';
import path from 'path';
import { getHeapStatistics } from 'v8';
import { redactText } from './browser/redaction.js';
import { getWriteStats, resetWriteStats } from './persist/atomic-write.js';
import { getScoutPassPhaseStats, resetScoutPassPhaseStats } from './workspace-watcher-scout-phases.js';

const DEFAULT_SAMPLE_INTERVAL_MS = 60_000;
const DEFAULT_RETENTION_DAYS = 14;
const MAX_DAILY_FILE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_MESSAGE_INPUT_LENGTH = 4096;
const MAX_ERROR_RECORD_INTERVAL_MS = 60_000;
const WRITE_FAILURE_LOG_INTERVAL_MS = 24 * 60 * 60 * 1000;
const FILE_PREFIX = 'server-diagnostics-';
const FILE_SUFFIX = '.jsonl';
const ERROR_EVENTS = new Set(['uncaught-exception', 'unhandled-rejection', 'server-error']);
const MAX_ORIGIN_JSON_BYTES = 16 * 1024;
const MAX_WRITE_STATS_JSON_BYTES = 16 * 1024;
const WRITE_STATS_TOP = 10;
const WRITE_STATS_INTERVAL_MS = 5 * 60_000;
const AGGREGATE_EVENTS = new Set(['write-stats', 'todos-write-stats', 'scout-pass-phases', 'temp-files', 'event-loop-cpu-profile']);
const SCOUT_PHASES_TOP = 30;
const MAX_STALL_INCIDENTS_OVER_CAP_PER_DAY = 16;
const MAX_STALL_DETAILS_BYTES = 8192;

function sanitizeStallDetails(details) {
  const frame = (row) => row && typeof row === 'object' ? {
    functionName: redactText(String(row.functionName || '')).slice(0, 100),
    file: redactText(String(row.file || '')).slice(0, 160),
    line: finiteNumber(row.line),
    ms: finiteNumber(row.inclusiveMs ?? row.selfMs),
  } : null;
  const samples = (Array.isArray(details.samples) ? details.samples : []).slice(0, 8).map((sample) => ({
    at: String(sample?.at || '').slice(0, 30),
    causes: (sample?.summary?.causes || []).slice(0, 2).map(frame).filter(Boolean),
    top: (sample?.summary?.top || []).slice(0, 2).map(frame).filter(Boolean),
  }));
  const safe = {
    signature: String(details.signature || '').replace(/[^0-9a-f]/g, '').slice(0, 12),
    startedAt: String(details.startedAt || '').slice(0, 30),
    stalledForMs: Math.max(0, finiteNumber(details.stalledForMs)),
    attribution: redactText(String(details.attribution || 'unknown')).slice(0, 160),
    // Supervisor snapshot taken while the loop was stuck (see supervisor-stall-snapshot.js).
    ...(details.outsideView ? { outsideView: redactText(String(details.outsideView)).slice(0, 400) } : {}),
    samples,
  };
  return Buffer.byteLength(JSON.stringify(safe)) <= MAX_STALL_DETAILS_BYTES ? safe : { ...safe, samples: samples.slice(0, 2), truncated: true };
}

function finiteNumber(value) {
  return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

/** Validates and bounds a write-stats payload: top 10 by total ms and top 10 by writes. */
function sanitizeWriteStats(input) {
  const rows = Array.isArray(input) ? input : [];
  const clean = rows
    .filter((row) => row && typeof row.key === 'string')
    .map((row) => ({
      key: redactText(row.key).slice(0, 120),
      writes: finiteNumber(row.writes),
      bytes: finiteNumber(row.bytes),
      stringifyMs: finiteNumber(row.stringifyMs),
      ioMs: finiteNumber(row.ioMs),
      maxMs: finiteNumber(row.maxMs),
      writesPerMin: finiteNumber(row.writesPerMin),
    }));
  const byMs = [...clean].sort((a, b) => (b.stringifyMs + b.ioMs) - (a.stringifyMs + a.ioMs)).slice(0, WRITE_STATS_TOP);
  const byCount = [...clean].sort((a, b) => b.writes - a.writes).slice(0, WRITE_STATS_TOP);
  const merged = [...new Map([...byMs, ...byCount].map((row) => [row.key, row])).values()];
  return JSON.stringify(merged).length <= MAX_WRITE_STATS_JSON_BYTES ? merged : { truncated: true };
}

/** Aggregate every todos JSON key before the general top-list truncation. */
export function aggregateTodosWriteStats(rows) {
  const total = { writes: 0, bytes: 0, stringifyMs: 0, ioMs: 0, maxMs: 0 };
  for (const row of rows ?? []) {
    if (!/^todos\/[^/]+\.json$/.test(row?.key ?? '')) continue;
    for (const key of ['writes', 'bytes', 'stringifyMs', 'ioMs']) total[key] += Number.isFinite(row[key]) ? row[key] : 0;
    total.maxMs = Math.max(total.maxMs, Number.isFinite(row.maxMs) ? row.maxMs : 0);
  }
  return Object.fromEntries(Object.entries(total).map(([key, value]) => [key, finiteNumber(value)]));
}

/** Numbers only plus our own group names: names of unknown directories stay out of the log. */
function sanitizeTempFiles(input) {
  const out = {};
  for (const key of ['totalMb', 'usedMb', 'usedPercent', 'entries', 'bytes', 'knownBytes', 'removable', 'removableBytes', 'removed', 'freedBytes', 'failed']) {
    out[key] = finiteNumber(input?.[key]);
  }
  out.groups = (Array.isArray(input?.groups) ? input.groups : []).filter((row) => row?.known === true).slice(0, 12)
    .map((row) => ({ name: redactText(String(row.name || '')).slice(0, 80), count: finiteNumber(row.count), bytes: finiteNumber(row.bytes) }));
  return out;
}

/** Validates and bounds a scout-pass-phases payload (phase names + short ids only). */
function sanitizeScoutPassPhases(input) {
  const rows = Array.isArray(input?.rows) ? input.rows : [];
  const clean = rows
    .filter((row) => row && typeof row.phase === 'string')
    .map((row) => ({
      phase: row.phase.replace(/[^A-Za-z0-9_]/g, '').slice(0, 60),
      workspace: String(row.workspace || '').replace(/[^0-9a-f]/gi, '').slice(0, 8),
      count: finiteNumber(row.count),
      totalMs: finiteNumber(row.totalMs),
      maxMs: finiteNumber(row.maxMs),
    }))
    .sort((a, b) => b.totalMs - a.totalMs)
    .slice(0, SCOUT_PHASES_TOP);
  return { passes: finiteNumber(input?.passes), rows: clean };
}

function readLinuxMemory() {
  try {
    const contents = readFileSync('/proc/meminfo', 'utf8');
    const values = new Map([...contents.matchAll(/^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s+kB$/gm)]
      .map((match) => [match[1], Number(match[2]) * 1024]));
    return {
      totalBytes: values.get('MemTotal') ?? os.totalmem(),
      availableBytes: values.get('MemAvailable') ?? os.freemem(),
      swapTotalBytes: values.get('SwapTotal') ?? 0,
      swapFreeBytes: values.get('SwapFree') ?? 0,
    };
  } catch {
    return {
      totalBytes: os.totalmem(),
      availableBytes: os.freemem(),
      swapTotalBytes: null,
      swapFreeBytes: null,
    };
  }
}

/** One /proc pass supplies both the RSS ranking and the server's descendant tree. */
function readProcessSnapshot(rootPid, limit) {
  const processes = [];
  const childrenByParent = new Map();
  let names;
  try {
    names = readdirSync('/proc');
  } catch {
    return { children: [], largest: [] };
  }
  for (const entry of names) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const status = readFileSync(`/proc/${entry}/status`, 'utf8');
      const name = status.match(/^Name:\s+(.+)$/m)?.[1]?.trim();
      if (!name) continue;
      const pid = Number(entry);
      const ppid = Number(status.match(/^PPid:\s+(\d+)/m)?.[1] || 0);
      const rssBytes = Number(status.match(/^VmRSS:\s+(\d+)\s+kB$/m)?.[1] || 0) * 1024;
      if (rssBytes) processes.push({ pid, name, rssBytes });
      if (!ppid || pid === rootPid) continue;
      if (!childrenByParent.has(ppid)) childrenByParent.set(ppid, []);
      childrenByParent.get(ppid).push({ pid, ppid, name, rssBytes });
    } catch {
      // A process may exit between enumeration and reading its status.
    }
  }
  const children = [...(childrenByParent.get(rootPid) || [])];
  for (let i = 0; i < children.length; i++) {
    for (const child of childrenByParent.get(children[i].pid) || []) children.push(child);
  }
  const byRss = (left, right) => right.rssBytes - left.rssBytes;
  return { children: children.sort(byRss), largest: processes.sort(byRss).slice(0, limit) };
}

function getDailyFilePath(dataDir, at) {
  const date = new Date(at).toISOString().slice(0, 10);
  return path.join(dataDir, `${FILE_PREFIX}${date}${FILE_SUFFIX}`);
}

function pruneOldFiles(dataDir, retentionDays, now) {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  let filenames;
  try {
    filenames = readdirSync(dataDir);
  } catch {
    return;
  }
  for (const filename of filenames) {
    if (!filename.startsWith(FILE_PREFIX) || !filename.endsWith(FILE_SUFFIX)) continue;
    const date = filename.slice(FILE_PREFIX.length, -FILE_SUFFIX.length);
    const timestamp = Date.parse(`${date}T00:00:00.000Z`);
    if (Number.isFinite(timestamp) && timestamp < cutoff) {
      try {
        unlinkSync(path.join(dataDir, filename));
      } catch {
        // A retention cleanup failure must not prevent the server from starting.
      }
    }
  }
}

/**
 * Creates a bounded, persistent process and host diagnostics recorder.
 * @param {{ dataDir: string, serverInstanceToken: string, serverStartedAt: number, sampleIntervalMs?: number, retentionDays?: number }} options
 */
export function createServerDiagnostics({
  dataDir,
  serverInstanceToken,
  serverStartedAt,
  sampleIntervalMs = DEFAULT_SAMPLE_INTERVAL_MS,
  retentionDays = DEFAULT_RETENTION_DAYS,
}) {
  let isAvailable = true;
  try {
    mkdirSync(dataDir, { recursive: true });
  } catch (error) {
    isAvailable = false;
    console.error('[server-diagnostics] Recorder disabled:', error?.message || error);
  }
  let sampleTimer = null;
  let writeStatsTimer = null;
  let writeStatsSince = Date.now();
  let lastPrunedDay = '';
  let lastErrorRecordedAt = 0;
  let suppressedErrorCount = 0;
  let sizeLimitNotifiedDay = '';
  let stallOverflowDay = '';
  let stallOverflowCount = 0;
  let lastWriteFailureLoggedAt = 0;
  let processExitHandler = null;

  function trackErrorWriteFailure(event, fatal, now) {
    if (!ERROR_EVENTS.has(event)) return;
    suppressedErrorCount += 1;
    if (!fatal) lastErrorRecordedAt = now;
  }

  function snapshot(event = 'sample', details = {}, limit = 10) {
    const memory = process.memoryUsage();
    const heapStatistics = getHeapStatistics();
    const hostMemory = readLinuxMemory();
    const { children: childProcesses, largest } = readProcessSnapshot(process.pid, limit);
    const childrenRssBytes = childProcesses.reduce((sum, child) => sum + (child.rssBytes || 0), 0);
    return {
      at: new Date().toISOString(),
      event,
      details,
      serverInstanceToken,
      serverStartedAt,
      pid: process.pid,
      node: process.version,
      platform: process.platform,
      uptimeSeconds: Math.floor(process.uptime()),
      processMemory: {
        rssBytes: memory.rss,
        heapTotalBytes: memory.heapTotal,
        heapUsedBytes: memory.heapUsed,
        externalBytes: memory.external,
        arrayBuffersBytes: memory.arrayBuffers,
      },
      v8: {
        mallocedMemory: heapStatistics.malloced_memory,
        peakMallocedMemory: heapStatistics.peak_malloced_memory,
        totalPhysicalSize: heapStatistics.total_physical_size,
        externalMemory: heapStatistics.external_memory,
      },
      // Server RSS above vs. its descendants below: an incident must be
      // attributable to the server process or to a spawned child (PTY, harness
      // CLI, MCP stdio, webpack), never to a single undifferentiated number.
      processTree: {
        serverRssBytes: memory.rss,
        childCount: childProcesses.length,
        childrenRssBytes,
        combinedRssBytes: memory.rss + childrenRssBytes,
        children: childProcesses.slice(0, limit),
      },
      hostMemory,
      loadAverage: os.loadavg(),
      largestProcesses: largest,
    };
  }

  function record(event, details = {}, { fatal = false } = {}) {
    if (!isAvailable) return null;
    try {
      const now = Date.now();
      if (ERROR_EVENTS.has(event) && !fatal && now - lastErrorRecordedAt < MAX_ERROR_RECORD_INTERVAL_MS) {
        suppressedErrorCount += 1;
        return null;
      }
      const safeDetails = {};
      if (typeof details.signal === 'string') safeDetails.signal = details.signal.slice(0, 20);
      if (Number.isInteger(details.exitCode)) safeDetails.exitCode = details.exitCode;
      if (Number.isInteger(details.suppressedCount) && details.suppressedCount > 0) {
        safeDetails.suppressedCount = details.suppressedCount;
      }
      if ((event === 'process-exit' || event === 'shutdown-signal') && suppressedErrorCount > 0) {
        safeDetails.suppressedCount = suppressedErrorCount;
      }
      if (event === 'shutdown-origin' && details.origin && typeof details.origin === 'object') {
        // Built by lib/shutdown-origin.js (already redacted and capped); the size
        // check only guards against a malformed caller.
        const serialized = JSON.stringify(details.origin);
        safeDetails.origin = serialized.length <= MAX_ORIGIN_JSON_BYTES
          ? details.origin
          : { truncated: true, ppid: details.origin.ppid, parent: details.origin.parent };
      }
      if (event === 'todos-write-stats') {
        safeDetails.todosWriteStats = aggregateTodosWriteStats([{ key: 'todos/*.json', ...details.todosWriteStats }]);
        safeDetails.intervalStart = new Date(details.intervalStart).toISOString();
        safeDetails.intervalEnd = new Date(details.intervalEnd).toISOString();
        safeDetails.intervalMs = WRITE_STATS_INTERVAL_MS;
      }
      if (event === 'sample') {
        const latency = takeIntervalLatency();
        if (Object.keys(latency).length) safeDetails.intervalLatency = latency;
        const rows = takeSlowestDecisionTimings();
        if (rows.length) safeDetails.decisionReads = rows;
        const watcherRead = takeSlowestWatcherReadTiming();
        if (watcherRead) safeDetails.watcherRead = watcherRead;
      }
      if (event === 'shutdown-step') {
        // Fixed step names from server.js plus their duration: which teardown made a restart slow.
        if (typeof details.step === 'string' && /^[a-z-]{1,40}$/.test(details.step)) safeDetails.step = details.step;
        if (Number.isFinite(details.ms)) safeDetails.ms = Math.max(0, Math.round(details.ms));
      }
      if (event === 'write-stats') safeDetails.writeStats = sanitizeWriteStats(details.writeStats);
      if (event === 'temp-files') safeDetails.tempFiles = sanitizeTempFiles(details.tempFiles);
      if (event === 'scout-pass-phases') safeDetails.scoutPassPhases = sanitizeScoutPassPhases(details.scoutPassPhases);
      if (event === 'long-event-loop-stall' || event === 'event-loop-cpu-profile') Object.assign(safeDetails, sanitizeStallDetails(details));
      if (typeof details.errorName === 'string') safeDetails.errorName = redactText(details.errorName.slice(0, 120)).slice(0, 80);
      if (typeof details.message === 'string') {
        safeDetails.message = redactText(details.message.slice(0, MAX_ERROR_MESSAGE_INPUT_LENGTH)).slice(0, 300);
      }
      const pendingSuppressedCount = suppressedErrorCount;
      if (ERROR_EVENTS.has(event) && pendingSuppressedCount > 0) safeDetails.suppressedCount = pendingSuppressedCount;
      const filePath = getDailyFilePath(dataDir, now);
      const isNewFile = !existsSync(filePath);
      const currentSize = isNewFile ? 0 : statSync(filePath).size;
      const currentDay = new Date(now).toISOString().slice(0, 10);
      if (currentDay !== stallOverflowDay) { stallOverflowDay = currentDay; stallOverflowCount = 0; }
      const stallOverflow = event === 'long-event-loop-stall' && stallOverflowCount < MAX_STALL_INCIDENTS_OVER_CAP_PER_DAY;
      const limited = !fatal && !stallOverflow;
      const skipAtLimit = () => {
        if (sizeLimitNotifiedDay !== currentDay) {
          sizeLimitNotifiedDay = currentDay;
          console.error(`[server-diagnostics] Daily log limit reached (${MAX_DAILY_FILE_BYTES} bytes).`);
        }
        trackErrorWriteFailure(event, fatal, now);
        return null;
      };
      if (limited && currentSize >= MAX_DAILY_FILE_BYTES) return skipAtLimit();
      // Three aggregates arrive together every five minutes. Leave host metrics to the minute sample.
      const limit = event === 'sample' && new Date(now).getUTCMinutes() % 5 !== 0 ? 3 : 10;
      const entry = AGGREGATE_EVENTS.has(event)
        ? { at: new Date(now).toISOString(), event, details: safeDetails, serverInstanceToken, serverStartedAt, pid: process.pid }
        : snapshot(event, safeDetails, limit);
      const line = `${JSON.stringify(entry)}\n`;
      if (limited && currentSize + Buffer.byteLength(line) > MAX_DAILY_FILE_BYTES) return skipAtLimit();
      appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
      if (event === 'long-event-loop-stall' && currentSize + Buffer.byteLength(line) > MAX_DAILY_FILE_BYTES) stallOverflowCount += 1;
      if (isNewFile) chmodSync(filePath, 0o600);
      lastWriteFailureLoggedAt = 0;
      if (ERROR_EVENTS.has(event)) {
        suppressedErrorCount = 0;
        lastErrorRecordedAt = now;
      } else if ((event === 'error-events-suppressed' || event === 'shutdown-signal' || event === 'process-exit')
        && safeDetails.suppressedCount > 0) {
        suppressedErrorCount = Math.max(0, suppressedErrorCount - safeDetails.suppressedCount);
      }
      return entry;
    } catch (error) {
      const now = Date.now();
      trackErrorWriteFailure(event, fatal, now);
      if (now - lastWriteFailureLoggedAt >= WRITE_FAILURE_LOG_INTERVAL_MS) {
        lastWriteFailureLoggedAt = now;
        console.error('[server-diagnostics] Could not write diagnostics:', error?.message || error);
      }
    }
    return null;
  }

  function readRecent(limit = 200) {
    if (!isAvailable) return [];
    const now = Date.now();
    const parsedLimit = Number.isFinite(limit) ? Math.floor(limit) : 200;
    const safeLimit = Math.max(1, Math.min(1000, parsedLimit));
    const entries = [];
    for (let dayOffset = 0; dayOffset < Math.ceil(retentionDays) && entries.length < safeLimit; dayOffset += 1) {
      const filePath = getDailyFilePath(dataDir, now - dayOffset * 24 * 60 * 60 * 1000);
      if (!existsSync(filePath)) continue;
      try {
        const lines = readFileSync(filePath, 'utf8').split('\n');
        for (let index = lines.length - 1; index >= 0 && entries.length < safeLimit; index -= 1) {
          if (!lines[index]) continue;
          try {
            entries.push(JSON.parse(lines[index]));
          } catch {
            // Ignore a partial or malformed final record and keep reading older entries.
          }
        }
      } catch {
        // A partially unavailable diagnostics file should not break the API.
      }
    }
    return entries.reverse();
  }

  /** Snapshots, resets and records the Scout pass phase aggregates. Returns null when nothing ran. */
  function flushScoutPassPhases() {
    const stats = getScoutPassPhaseStats();
    resetScoutPassPhaseStats();
    if (!stats.passes && stats.rows.length === 0) return null;
    return record('scout-pass-phases', { scoutPassPhases: stats });
  }

  function start() {
    if (sampleTimer) return sampleTimer;
    const now = Date.now();
    pruneOldFiles(dataDir, retentionDays, now);
    lastPrunedDay = new Date(now).toISOString().slice(0, 10);
    record('server-start');
    sampleTimer = setInterval(() => {
      const currentDay = new Date().toISOString().slice(0, 10);
      if (currentDay !== lastPrunedDay) {
        pruneOldFiles(dataDir, retentionDays, Date.now());
        lastPrunedDay = currentDay;
      }
      if (suppressedErrorCount > 0 && Date.now() - lastErrorRecordedAt >= MAX_ERROR_RECORD_INTERVAL_MS) {
        const count = suppressedErrorCount;
        record('error-events-suppressed', { suppressedCount: count });
      }
      record('sample');
    }, sampleIntervalMs);
    sampleTimer.unref?.();
    writeStatsSince = Date.now();
    writeStatsTimer = setInterval(() => {
      const snapshotStats = getWriteStats();
      const intervalStart = writeStatsSince;
      const minutes = Math.max((Date.now() - writeStatsSince) / 60_000, 1 / 60);
      writeStatsSince = Date.now();
      const rows = snapshotStats.rows.map((row) => ({ ...row, writesPerMin: row.writes / minutes }));
      resetWriteStats();
      record('todos-write-stats', { todosWriteStats: aggregateTodosWriteStats(snapshotStats.rows), intervalStart, intervalEnd: writeStatsSince });
      record('write-stats', { writeStats: rows });
      flushScoutPassPhases();
    }, WRITE_STATS_INTERVAL_MS);
    writeStatsTimer.unref?.();
    processExitHandler = (code) => record('process-exit', { exitCode: code, suppressedCount: suppressedErrorCount });
    process.once('exit', processExitHandler);
    return sampleTimer;
  }

  function stop() {
    if (sampleTimer) clearInterval(sampleTimer);
    if (writeStatsTimer) clearInterval(writeStatsTimer);
    writeStatsTimer = null;
    if (processExitHandler) process.removeListener('exit', processExitHandler);
    sampleTimer = null;
    processExitHandler = null;
  }

  return { snapshot, record, readRecent, start, stop, flushScoutPassPhases };
}
