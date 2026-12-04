/**
 * Per-server log of external MCP servers: the stdio child's stderr plus
 * lifecycle events from the runtime (spawn, connect ok/fail with timing, auth
 * failures, close/exit, invalidation, catalog refresh).
 *
 * Storage: an in-memory ring buffer per server (the live tail) and a JSON Lines
 * file per server under `<data>/mcp-logs/`, rotated at 1 MB to one `.1`
 * generation. Every line is masked before it is kept anywhere: stored secret
 * values, bearer tokens, OAuth codes and token-like query/JSON parameters.
 * Tool arguments and results are never written here.
 *
 * stderr volume is bounded three ways: lines are clipped, the ring buffer has a
 * fixed size, and stderr lines over the per-window budget are dropped (one
 * summary line says how many). Writing never throws into the caller.
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveDataPath } from '../runtime-paths.js';
import { listAllMcpSecretValues } from './mcp-secrets.js';

export const MCP_SERVER_LOG_DIR = 'mcp-logs';
/** Rotate to `<file>.1` (one generation kept) once a server's file passes this size. */
export const MCP_SERVER_LOG_MAX_BYTES = 1024 * 1024;
/** Lines kept in memory per server for the live tail. */
export const MCP_SERVER_LOG_RING_SIZE = 500;
/** Longest stored line; longer stderr output is clipped (after masking). */
export const MCP_SERVER_LOG_LINE_MAX = 2000;
/**
 * Longest text masked as one unit. A stderr line without a newline is buffered
 * up to this size, masked whole and then clipped to the stored length; the rest
 * of that line is dropped. A secret split at this boundary can only sit far
 * beyond the stored part, so no partial secret reaches memory or disk.
 */
export const MCP_SERVER_LOG_MASK_WINDOW = 64 * 1024;
/** stderr budget: at most this many lines per server per window. */
export const MCP_SERVER_LOG_STDERR_BUDGET = 200;
export const MCP_SERVER_LOG_STDERR_WINDOW_MS = 10_000;

export const MCP_SERVER_LOG_LEVELS = Object.freeze(['debug', 'info', 'warn', 'error']);

/** @typedef {'debug' | 'info' | 'warn' | 'error'} McpServerLogLevel */
/**
 * @typedef {{
 *   seq: number,
 *   at: string,
 *   level: McpServerLogLevel,
 *   source: 'stderr' | 'lifecycle',
 *   event?: string,
 *   message: string,
 *   data?: { code?: number | null, signal?: string, ms?: number },
 * }} McpServerLogEntry
 */

/** Lifecycle events that mean the server could not be reached or stopped working. */
const CONNECT_FAILURE_EVENTS = new Set(['connect_failed', 'auth_failed', 'exit']);

/**
 * @typedef {{
 *   pid: number,
 *   lastConnectAt: string,
 *   lastConnectMs: number | null,
 *   lastError: { at: string, message: string, event: string } | null,
 *   lastConnectError: { at: string, message: string, event: string } | null,
 *   lastExit: { at: string, code: number | null, signal: string } | null,
 *   lastCloseAt: string,
 * }} McpServerRuntimeState
 */

/** @type {Map<string, McpServerLogEntry[]>} */
const rings = new Map();
/** Servers whose ring was already filled from disk in this process. */
const hydrated = new Set();
/** @type {Map<string, McpServerRuntimeState>} */
const states = new Map();
/** @type {Map<string, { windowStart: number, used: number, dropped: number }>} */
const stderrBudgets = new Map();
/**
 * Deleted servers. A late exit/close event of a deleted server's process must
 * not recreate its ring or file; {@link reviveMcpServerLog} lifts it.
 * @type {Set<string>}
 */
const deletedServers = new Set();
const MAX_TOMBSTONES = 1000;
let seqCounter = 0;

/** @type {Set<(serverId: string, entry: McpServerLogEntry) => void>} */
const listeners = new Set();

/**
 * Token-like values masked in every line, on top of the stored secret values.
 * Each pattern keeps the key (its leading capture groups, `$1`/`$2`) and
 * replaces only the value with the rest of the replacement string.
 */
const SECRET_KEYS = 'access_token|refresh_token|id_token|client_secret|token|api[_-]?key|apikey|password|secret';
const HEADER_KEYS = 'authorization|proxy-authorization|cookie|set-cookie|x-api-key';
const TOKEN_PATTERNS = [
  // URL userinfo: scheme://user:password@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:"']+:[^\s/@"']+@/gi, '$1***:***@'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  [/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1***'],
  [/(\bAuthorization\s*[:=]\s*)(?!Bearer\b|Basic\b)\S+/gi, '$1***'],
  // OAuth / token parameters in URLs, form bodies and `key=value` / `key: value` log output.
  // An OAuth authorization code travels as a URL/form parameter (`code=`); `code:` is usually an error code.
  [/([?&\s]code=)[^\s&"',;]+/gi, '$1***'],
  [/(\b(?:access_token|refresh_token|id_token|client_secret|token|api[_-]?key|apikey|password|secret)\s*[=:]\s*)("?)[^\s&"',;]+/gi, '$1$2***'],
  // The same keys, and credential headers, as JSON properties: "access_token": "value".
  [new RegExp(`("(?:${SECRET_KEYS}|${HEADER_KEYS})"\\s*:\\s*")[^"]*`, 'gi'), '$1***'],
  // JSON embedded in a JSON string: \"access_token\":\"value\".
  [new RegExp(`(\\\\"(?:${SECRET_KEYS}|${HEADER_KEYS})\\\\"\\s*:\\s*\\\\")[^"\\\\]*`, 'gi'), '$1***'],
  // Cookie headers in plain text carry session credentials.
  [/(\b(?:Set-)?Cookie\s*:\s*)[^\r\n"]+/gi, '$1***'],
  [/(\b(?:CRETLI_)?MCP_TOKEN\s*[=:]\s*)\S+/gi, '$1***'],
];

/**
 * Ranges of `text` to redact, computed on the original text: every occurrence
 * of a stored secret value and the value part of every token pattern (the key
 * captured by the pattern's leading groups stays visible). Overlapping ranges
 * are merged; a merged range is replaced by `***`.
 *
 * @param {string} text
 * @returns {{ start: number, end: number, replacement: string }[]} sorted, disjoint
 */
function findMaskRanges(text) {
  /** @type {{ start: number, end: number, replacement: string }[]} */
  const ranges = [];
  try {
    for (const secret of listAllMcpSecretValues()) {
      let index = text.indexOf(secret);
      while (index >= 0) {
        ranges.push({ start: index, end: index + secret.length, replacement: '***' });
        index = text.indexOf(secret, index + secret.length);
      }
    }
  } catch {
    // Unreadable secrets store: the token patterns below still apply.
  }
  for (const [pattern, replacement] of TOKEN_PATTERNS) {
    for (const match of text.matchAll(/** @type {RegExp} */ (pattern))) {
      const kept = match.slice(1).reduce((sum, group) => sum + String(group ?? '').length, 0);
      const start = /** @type {number} */ (match.index) + kept;
      const end = /** @type {number} */ (match.index) + match[0].length;
      // The pattern's `$1$2` prefix is the kept key, already outside the range.
      if (end > start) ranges.push({ start, end, replacement: String(replacement).replace(/^(\$\d)+/, '') });
    }
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  /** @type {{ start: number, end: number, replacement: string }[]} */
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) {
      if (range.end > last.end) last.end = range.end;
      last.replacement = '***';
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/**
 * Masked copy of `text` that only contains characters from original positions
 * below `limit`. Redaction ranges are found on the whole text first, so a
 * secret crossing `limit` is still hidden; text that sits beyond `limit` in the
 * original (for example a partial secret cut off at the end of a buffer) can
 * never move into the output when earlier secrets shrink to `***`.
 *
 * @param {string} text
 * @param {number} limit original-position cut-off (Infinity = whole text)
 * @returns {{ text: string, clipped: boolean }}
 */
function maskWithin(text, limit) {
  const ranges = findMaskRanges(text);
  let out = '';
  let cursor = 0;
  for (const range of ranges) {
    if (range.start >= limit) break;
    out += text.slice(cursor, range.start) + range.replacement;
    cursor = range.end;
  }
  if (cursor < limit) out += text.slice(cursor, Math.min(limit, text.length));
  return { text: out, clipped: text.length > limit };
}

/**
 * Masks stored secret values and token-like substrings. Exported for tests and
 * for callers that show runtime text outside this log.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function maskMcpLogText(text) {
  return maskWithin(String(text ?? ''), Number.POSITIVE_INFINITY).text;
}

/**
 * File name for one server: a readable prefix plus a hash, so arbitrary ids
 * cannot escape the directory or collide after sanitizing.
 *
 * @param {string} serverId
 * @returns {string}
 */
function fileNameFor(serverId) {
  const safe = serverId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60) || 'server';
  const hash = createHash('sha256').update(serverId).digest('hex').slice(0, 8);
  return `${safe}-${hash}.jsonl`;
}

/**
 * @param {string} serverId
 * @returns {string}
 */
export function mcpServerLogPath(serverId) {
  return resolveDataPath(MCP_SERVER_LOG_DIR, fileNameFor(serverId));
}

/**
 * @param {string} file
 */
function rotateIfNeeded(file) {
  try {
    if (fs.statSync(file).size < MCP_SERVER_LOG_MAX_BYTES) return;
    fs.renameSync(file, `${file}.1`);
  } catch {
    // Missing file: nothing to rotate.
  }
}

/**
 * @param {unknown} level
 * @returns {McpServerLogLevel}
 */
function normalizeLevel(level) {
  return MCP_SERVER_LOG_LEVELS.includes(/** @type {any} */ (level)) ? /** @type {McpServerLogLevel} */ (level) : 'info';
}

/**
 * @param {string} serverId
 * @returns {McpServerLogEntry[]}
 */
function ringFor(serverId) {
  let ring = rings.get(serverId);
  if (!ring) {
    ring = [];
    rings.set(serverId, ring);
  }
  return ring;
}

/**
 * @param {string} serverId
 * @returns {McpServerRuntimeState}
 */
function stateFor(serverId) {
  let state = states.get(serverId);
  if (!state) {
    state = emptyState();
    states.set(serverId, state);
  }
  return state;
}

/** @returns {McpServerRuntimeState} */
function emptyState() {
  return { pid: 0, lastConnectAt: '', lastConnectMs: null, lastError: null, lastConnectError: null, lastExit: null, lastCloseAt: '' };
}

/**
 * Fill the ring of one server from its files once per process, so the tail
 * survives a restart.
 *
 * @param {string} serverId
 */
function hydrate(serverId) {
  if (hydrated.has(serverId)) return;
  hydrated.add(serverId);
  let file = '';
  try {
    file = mcpServerLogPath(serverId);
  } catch {
    return;
  }
  /** @type {McpServerLogEntry[]} */
  const loaded = [];
  for (const candidate of [`${file}.1`, file]) {
    let text = '';
    try {
      text = fs.readFileSync(candidate, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (!row || typeof row !== 'object') continue;
        loaded.push({
          seq: 0,
          at: String(row.at || ''),
          level: normalizeLevel(row.level),
          source: row.source === 'stderr' ? 'stderr' : 'lifecycle',
          ...(row.event ? { event: String(row.event) } : {}),
          message: String(row.message || ''),
          ...(row.data && typeof row.data === 'object' ? { data: row.data } : {}),
        });
      } catch {
        // A torn line from a crash is skipped.
      }
    }
  }
  // Replay the whole history into the derived state, so a resolved error that a
  // later `connected` line superseded is not reported as current after a restart.
  const state = stateFor(serverId);
  for (const entry of loaded) applyToState(state, entry, { restored: true });
  const ring = ringFor(serverId);
  const older = loaded.slice(-MCP_SERVER_LOG_RING_SIZE);
  for (const entry of older) entry.seq = ++seqCounter;
  // Runs before the first append of the process (see appendMcpServerLog), so the ring holds no newer lines yet.
  ring.length = 0;
  ring.push(...older);
}

/**
 * Update the derived runtime state from one line. `restored` lines come from
 * disk after a restart: their process is gone, so no pid is taken from them.
 *
 * @param {McpServerRuntimeState} state
 * @param {McpServerLogEntry} entry
 * @param {{ restored?: boolean, pid?: number }} [options]
 */
function applyToState(state, entry, options = {}) {
  const pid = Number(options.pid) || 0;
  if (entry.level === 'error') {
    // Any error line (stderr included) is shown in the header; only connect
    // failures drive the diagnosis.
    state.lastError = { at: entry.at, message: entry.message, event: entry.event || entry.source };
    if (entry.source === 'lifecycle' && CONNECT_FAILURE_EVENTS.has(String(entry.event))) {
      state.lastConnectError = { ...state.lastError };
    }
  }
  if (entry.source !== 'lifecycle') return;
  if (entry.event === 'connected') {
    // Order, not time, decides: a success logged after a failure supersedes it
    // even within the same millisecond (and a later failure sets it again).
    state.lastConnectError = null;
    state.lastConnectAt = entry.at;
    state.lastConnectMs = Number.isFinite(entry.data?.ms) ? Number(entry.data?.ms) : null;
    if (!options.restored && pid > 0) state.pid = pid;
  } else if (entry.event === 'exit') {
    state.lastExit = { at: entry.at, code: entry.data?.code ?? null, signal: String(entry.data?.signal || '') };
    // A throwaway test process exiting must not hide the pid of a live pooled one.
    if (!options.restored && (!pid || state.pid === pid)) state.pid = 0;
  } else if (entry.event === 'closed') {
    state.lastCloseAt = entry.at;
  }
}

/**
 * Append one line for a server. Masking happens here, before memory and disk,
 * and always on the whole text before it is clipped.
 *
 * @param {string} serverId
 * @param {{ level?: McpServerLogLevel, source?: 'stderr' | 'lifecycle', event?: string, message: unknown, data?: McpServerLogEntry['data'] }} input
 * @param {{ pid?: number }} [options]
 * @returns {McpServerLogEntry | null}
 */
export function appendMcpServerLog(serverId, input, options = {}) {
  const id = String(serverId || '').trim();
  if (!id || deletedServers.has(id)) return null;
  try {
    hydrate(id);
    // Ranges are found on the whole window; only original positions below the
    // line limit are kept, so nothing from the window cut can shift into view.
    const window = String(input.message ?? '').slice(0, MCP_SERVER_LOG_MASK_WINDOW);
    const masked = maskWithin(window, MCP_SERVER_LOG_LINE_MAX);
    const message = masked.clipped ? `${masked.text} […]` : masked.text;
    /** @type {McpServerLogEntry} */
    const entry = {
      seq: ++seqCounter,
      at: new Date().toISOString(),
      level: normalizeLevel(input.level),
      source: input.source === 'stderr' ? 'stderr' : 'lifecycle',
      ...(input.event ? { event: String(input.event).slice(0, 40) } : {}),
      message,
      ...(input.data ? { data: input.data } : {}),
    };
    const ring = ringFor(id);
    ring.push(entry);
    if (ring.length > MCP_SERVER_LOG_RING_SIZE) ring.splice(0, ring.length - MCP_SERVER_LOG_RING_SIZE);
    applyToState(stateFor(id), entry, { pid: options.pid });
    try {
      const file = mcpServerLogPath(id);
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      rotateIfNeeded(file);
      const { seq: _seq, ...stored } = entry;
      fs.appendFileSync(file, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
    } catch (err) {
      console.warn(`[mcp-server-log] write failed: ${err instanceof Error ? err.message : err}`);
    }
    for (const listener of listeners) {
      try {
        listener(id, entry);
      } catch {
        // A broken listener never affects logging.
      }
    }
    return entry;
  } catch (err) {
    console.warn(`[mcp-server-log] append failed: ${err instanceof Error ? err.message : err}`);
    return null;
  }
}

/**
 * Level of a stderr line from its wording; servers have no common format.
 *
 * @param {string} line
 * @returns {McpServerLogLevel}
 */
export function guessStderrLevel(line) {
  if (/\b(error|fatal|exception|traceback|panic|unhandled)\b/i.test(line)) return 'error';
  if (/\b(warn|warning|deprecated)\b/i.test(line)) return 'warn';
  if (/\b(debug|trace|verbose)\b/i.test(line)) return 'debug';
  return 'info';
}

/**
 * Admit one stderr line under the per-server budget. Returns false when the
 * line must be dropped; a summary line is written when a new window opens.
 *
 * @param {string} serverId
 * @param {number} now
 * @returns {boolean}
 */
function admitStderrLine(serverId, now) {
  let budget = stderrBudgets.get(serverId);
  if (!budget || now - budget.windowStart >= MCP_SERVER_LOG_STDERR_WINDOW_MS) {
    const dropped = budget?.dropped || 0;
    budget = { windowStart: now, used: 0, dropped: 0 };
    stderrBudgets.set(serverId, budget);
    if (dropped > 0) {
      appendMcpServerLog(serverId, {
        level: 'warn',
        source: 'lifecycle',
        event: 'stderr_dropped',
        message: `${dropped} stderr line(s) dropped (over ${MCP_SERVER_LOG_STDERR_BUDGET} lines per ${MCP_SERVER_LOG_STDERR_WINDOW_MS / 1000} s)`,
      });
    }
  }
  if (budget.used >= MCP_SERVER_LOG_STDERR_BUDGET) {
    budget.dropped += 1;
    return false;
  }
  budget.used += 1;
  return true;
}

/**
 * Consume a stdio transport's stderr stream line by line. Consuming it also
 * keeps a chatty child from blocking on a full pipe.
 *
 * @param {string} serverId
 * @param {NodeJS.ReadableStream | null | undefined} stream
 * @param {{ now?: () => number }} [options]
 * @returns {() => void} detach
 */
export function attachMcpStderr(serverId, stream, options = {}) {
  const id = String(serverId || '').trim();
  if (!id || !stream || typeof stream.on !== 'function') return () => {};
  const now = options.now || Date.now;
  let pending = '';
  // After an over-long line was flushed, its remainder is dropped up to the next newline.
  let discarding = false;
  const emit = (line) => {
    const text = line.replace(/\r$/, '');
    if (!text.trim()) return;
    if (!admitStderrLine(id, now())) return;
    appendMcpServerLog(id, { level: guessStderrLevel(text), source: 'stderr', message: text });
  };
  /** @param {Buffer | string} chunk */
  const onData = (chunk) => {
    pending += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let index = pending.indexOf('\n');
    while (index >= 0) {
      if (discarding) discarding = false;
      else emit(pending.slice(0, index));
      pending = pending.slice(index + 1);
      index = pending.indexOf('\n');
    }
    if (discarding) {
      pending = '';
      return;
    }
    // A line without a newline cannot grow without bound: mask the whole window, keep its head, drop the rest.
    if (pending.length >= MCP_SERVER_LOG_MASK_WINDOW) {
      emit(pending);
      pending = '';
      discarding = true;
    }
  };
  const onEnd = () => {
    if (pending && !discarding) emit(pending);
    pending = '';
    discarding = false;
  };
  stream.on('data', onData);
  stream.on('end', onEnd);
  stream.on('error', () => {});
  return () => {
    stream.removeListener('data', onData);
    stream.removeListener('end', onEnd);
  };
}

/**
 * Record a lifecycle event and keep the derived runtime state (pid, last
 * connect, last exit) current.
 *
 * @param {string} serverId
 * @param {string} event
 * @param {{ level?: McpServerLogLevel, message: string, pid?: number, durationMs?: number, code?: number | null, signal?: string | null }} details
 */
export function recordMcpServerEvent(serverId, event, details) {
  const id = String(serverId || '').trim();
  if (!id) return;
  /** @type {McpServerLogEntry['data']} */
  const data = {};
  if (Number.isFinite(details.durationMs)) data.ms = Math.round(Number(details.durationMs));
  if (event === 'exit') {
    data.code = details.code ?? null;
    if (details.signal) data.signal = String(details.signal);
  }
  appendMcpServerLog(id, {
    level: details.level || 'info',
    source: 'lifecycle',
    event,
    message: details.message,
    ...(Object.keys(data).length ? { data } : {}),
  }, { pid: Number.isInteger(details.pid) ? Number(details.pid) : 0 });
}

/**
 * @param {string} serverId
 * @returns {McpServerRuntimeState}
 */
export function getMcpServerRuntimeState(serverId) {
  const id = String(serverId || '').trim();
  if (deletedServers.has(id)) return emptyState();
  hydrate(id);
  const state = stateFor(id);
  return {
    ...state,
    lastError: state.lastError ? { ...state.lastError } : null,
    lastConnectError: state.lastConnectError ? { ...state.lastConnectError } : null,
    lastExit: state.lastExit ? { ...state.lastExit } : null,
  };
}

/**
 * Lines of one server, oldest first. `level` is a minimum level; `q` a
 * case-insensitive substring; `since` an ISO time or epoch ms; `afterSeq`
 * returns only lines newer than a previous read (live tail polling).
 *
 * @param {string} serverId
 * @param {{ level?: string, q?: string, since?: string | number, afterSeq?: number, limit?: number }} [options]
 * @returns {{ entries: McpServerLogEntry[], lastSeq: number }}
 */
export function readMcpServerLog(serverId, options = {}) {
  const id = String(serverId || '').trim();
  if (!id || deletedServers.has(id)) return { entries: [], lastSeq: seqCounter };
  hydrate(id);
  const minLevel = MCP_SERVER_LOG_LEVELS.indexOf(/** @type {any} */ (options.level));
  const q = String(options.q || '').trim().toLowerCase();
  const sinceText = String(options.since ?? '').trim();
  const since = !sinceText ? Number.NaN : /^\d+$/.test(sinceText) ? Number(sinceText) : Date.parse(sinceText);
  const afterSeq = Number(options.afterSeq) || 0;
  const limit = Math.min(Math.max(Number(options.limit) || 200, 1), MCP_SERVER_LOG_RING_SIZE);
  const rows = ringFor(id).filter((entry) => {
    if (afterSeq && entry.seq <= afterSeq) return false;
    if (minLevel > 0 && MCP_SERVER_LOG_LEVELS.indexOf(entry.level) < minLevel) return false;
    if (q && !entry.message.toLowerCase().includes(q) && !String(entry.event || '').toLowerCase().includes(q)) return false;
    if (Number.isFinite(since) && Date.parse(entry.at) < since) return false;
    return true;
  });
  return { entries: rows.slice(-limit), lastSeq: seqCounter };
}

/**
 * Subscribe to new lines (all servers). Returns an unsubscribe function.
 *
 * @param {(serverId: string, entry: McpServerLogEntry) => void} listener
 * @returns {() => void}
 */
export function onMcpServerLog(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Forget a deleted server: memory and both files. Later lines for this id
 * (a process exit that arrives after the delete) are dropped until
 * {@link reviveMcpServerLog} is called for it.
 *
 * @param {string} serverId
 */
export function clearMcpServerLog(serverId) {
  const id = String(serverId || '').trim();
  if (!id) return;
  deletedServers.add(id);
  // Bounded: the oldest tombstones go first (a very old deleted id is not expected to log again).
  while (deletedServers.size > MAX_TOMBSTONES) deletedServers.delete(/** @type {string} */ (deletedServers.values().next().value));
  rings.delete(id);
  states.delete(id);
  stderrBudgets.delete(id);
  hydrated.add(id);
  try {
    const file = mcpServerLogPath(id);
    for (const candidate of [file, `${file}.1`]) fs.rmSync(candidate, { force: true });
  } catch {
    // Missing files are fine.
  }
}

/**
 * A server created again under a deleted id logs normally.
 *
 * @param {string} serverId
 */
export function reviveMcpServerLog(serverId) {
  const id = String(serverId || '').trim();
  if (!deletedServers.delete(id)) return;
  hydrated.delete(id);
}

export function resetMcpServerLogForTests() {
  deletedServers.clear();
  rings.clear();
  hydrated.clear();
  states.clear();
  stderrBudgets.clear();
  listeners.clear();
}
