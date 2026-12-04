/**
 * Durable access log of tool calls made to external MCP servers (from chats, harnesses
 * and the managed bridge): which server and tool, from which chat and harness, the
 * outcome and the duration. Like the external-client audit it never stores tool
 * arguments, results or secrets.
 *
 * JSON Lines under the data dir, rotated by size so the file cannot grow unbounded:
 * the live file plus one `.1` generation, 2 MB each (about 4 MB of history in total).
 * Writing never blocks or fails a tool call.
 */

import fs from 'node:fs';
import { resolveDataPath } from '../runtime-paths.js';
import { listAllMcpSecretValues } from './mcp-secrets.js';
import { collectWorkspaceIdentityKeys, normalizeWorkspaceKey } from './mcp-workspace.js';

export const MCP_ACCESS_LOG_FILE = 'mcp-access.jsonl';
/** Rotate to `<file>.1` (one generation kept) once the file passes this size. */
export const MCP_ACCESS_LOG_MAX_BYTES = 2 * 1024 * 1024;

/** @typedef {'ok' | 'error' | 'denied' | 'unavailable'} McpAccessOutcome */

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function clip(value, max) {
  return String(value ?? '').slice(0, max);
}

/** Error text from a server can echo a credential; stored secret values are masked. */
function scrub(text) {
  let out = text;
  for (const secret of listAllMcpSecretValues()) out = out.split(secret).join('***');
  return out;
}

function logPath() {
  return resolveDataPath(MCP_ACCESS_LOG_FILE);
}

function rotateIfNeeded(file) {
  try {
    if (fs.statSync(file).size < MCP_ACCESS_LOG_MAX_BYTES) return;
    fs.renameSync(file, `${file}.1`);
  } catch {
    // Missing file: nothing to rotate.
  }
}

/**
 * @param {{
 *   serverId: string,
 *   serverName?: string,
 *   tool: string,
 *   outcome: McpAccessOutcome,
 *   chatId?: string,
 *   harness?: string,
 *   mode?: string,
 *   workspace?: string,
 *   durationMs?: number,
 *   reason?: string,
 * }} entry
 */
export function appendMcpAccess(entry) {
  try {
    const file = logPath();
    rotateIfNeeded(file);
    const record = {
      at: new Date().toISOString(),
      serverId: clip(entry.serverId, 80),
      server: clip(entry.serverName, 120),
      tool: clip(entry.tool, 200),
      outcome: entry.outcome,
      chatId: clip(entry.chatId, 80),
      harness: clip(entry.harness, 40),
      mode: clip(entry.mode, 20),
      workspace: entry.workspace ? clip(entry.workspace, 300) : undefined,
      ms: Number.isFinite(entry.durationMs) ? Math.round(/** @type {number} */ (entry.durationMs)) : undefined,
      reason: entry.reason ? scrub(clip(entry.reason, 300)) : undefined,
    };
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  } catch (err) {
    console.warn(`[mcp-access] log write failed: ${err instanceof Error ? err.message : err}`);
  }
}

/** Hard cap on rows returned by one read. */
export const MCP_ACCESS_LOG_READ_LIMIT = 500;

/**
 * @param {unknown} value
 * @returns {number} epoch ms, or NaN when absent/invalid
 */
function toTime(value) {
  const text = String(value ?? '').trim();
  if (!text) return Number.NaN;
  if (/^\d+$/.test(text)) return Number(text);
  return Date.parse(text);
}

/**
 * @typedef {{
 *   serverId?: string,
 *   tool?: string,
 *   chatId?: string,
 *   workspace?: string,
 *   outcome?: string,
 *   since?: string | number,
 *   until?: string | number,
 * }} McpAccessFilter
 */

/**
 * @param {McpAccessFilter} options
 * @returns {(row: Record<string, any>) => boolean}
 */
function buildAccessFilter(options) {
  const serverId = String(options.serverId || '');
  const tool = String(options.tool || '');
  const chatId = String(options.chatId || '');
  const workspace = String(options.workspace || '').trim();
  // A record keeps the chat's id, folder or file, whichever it had; the filter
  // value (usually a registry id) matches every identity of that workspace, the
  // same way a server scope does.
  const workspaceKeys = workspace
    ? collectWorkspaceIdentityKeys({ workspaceId: workspace, workspaceFile: workspace, workspaceFolder: workspace })
    : null;
  const outcome = String(options.outcome || '');
  const since = toTime(options.since);
  const until = toTime(options.until);
  return (row) => {
    if (serverId && row.serverId !== serverId) return false;
    if (tool && row.tool !== tool) return false;
    if (chatId && row.chatId !== chatId) return false;
    // Records written before the workspace field existed never match a workspace filter.
    if (workspaceKeys && !workspaceKeys.has(normalizeWorkspaceKey(row.workspace))) return false;
    if (outcome && row.outcome !== outcome) return false;
    if (Number.isFinite(since) || Number.isFinite(until)) {
      const at = Date.parse(String(row.at || ''));
      if (!Number.isFinite(at)) return false;
      if (Number.isFinite(since) && at < since) return false;
      if (Number.isFinite(until) && at > until) return false;
    }
    return true;
  };
}

/**
 * Visit stored records newest first until the visitor returns false.
 *
 * @param {(row: Record<string, any>) => boolean | void} visit
 */
function scanNewestFirst(visit) {
  for (const file of [logPath(), `${logPath()}.1`]) {
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (!lines[i]) continue;
      let row;
      try {
        row = JSON.parse(lines[i]);
      } catch {
        // A torn last line from a crash is skipped.
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      if (visit(row) === false) return;
    }
  }
}

/**
 * Newest records first, filtered by server, tool, chat, workspace, outcome and time.
 *
 * @param {McpAccessFilter & { limit?: number }} [options]
 * @returns {Record<string, any>[]}
 */
export function readMcpAccessLog(options = {}) {
  const limit = Math.min(Math.max(Number(options.limit) || 50, 1), MCP_ACCESS_LOG_READ_LIMIT);
  const matches = buildAccessFilter(options);
  /** @type {Record<string, any>[]} */
  const out = [];
  scanNewestFirst((row) => {
    if (matches(row)) out.push(row);
    return out.length < limit;
  });
  return out;
}

/**
 * @param {number[]} values sorted ascending
 * @returns {number | null}
 */
function median(values) {
  if (values.length === 0) return null;
  return values[Math.floor((values.length - 1) / 2)];
}

/**
 * @typedef {{
 *   count: number,
 *   ok: number,
 *   errors: number,
 *   denied: number,
 *   unavailable: number,
 *   p50Ms: number | null,
 *   maxMs: number | null,
 *   lastAt: string,
 * }} McpAccessCounters
 */

function emptyCounters() {
  return { count: 0, ok: 0, errors: 0, denied: 0, unavailable: 0, durations: /** @type {number[]} */ ([]), lastAt: '' };
}

/**
 * @param {ReturnType<typeof emptyCounters>} bucket
 * @param {Record<string, any>} row
 */
function addToCounters(bucket, row) {
  bucket.count += 1;
  if (row.outcome === 'ok') bucket.ok += 1;
  else if (row.outcome === 'error') bucket.errors += 1;
  else if (row.outcome === 'denied') bucket.denied += 1;
  else if (row.outcome === 'unavailable') bucket.unavailable += 1;
  if (Number.isFinite(row.ms)) bucket.durations.push(Number(row.ms));
  if (!bucket.lastAt || String(row.at || '') > bucket.lastAt) bucket.lastAt = String(row.at || '');
}

/**
 * @param {ReturnType<typeof emptyCounters>} bucket
 * @returns {McpAccessCounters}
 */
function finishCounters(bucket) {
  const sorted = [...bucket.durations].sort((a, b) => a - b);
  return {
    count: bucket.count,
    ok: bucket.ok,
    errors: bucket.errors,
    denied: bucket.denied,
    unavailable: bucket.unavailable,
    p50Ms: median(sorted),
    maxMs: sorted.length ? sorted[sorted.length - 1] : null,
    lastAt: bucket.lastAt,
  };
}

/**
 * Counters per server and per tool over the retained history (both generations).
 * The same filters as {@link readMcpAccessLog} apply; there is no row limit.
 *
 * @param {McpAccessFilter} [options]
 * @returns {{ servers: (McpAccessCounters & { serverId: string, server: string, tools: (McpAccessCounters & { tool: string })[] })[] }}
 */
export function summarizeMcpAccess(options = {}) {
  const matches = buildAccessFilter(options);
  /** @type {Map<string, { server: string, total: ReturnType<typeof emptyCounters>, tools: Map<string, ReturnType<typeof emptyCounters>> }>} */
  const byServer = new Map();
  scanNewestFirst((row) => {
    if (!matches(row)) return true;
    const serverId = String(row.serverId || '');
    let entry = byServer.get(serverId);
    if (!entry) {
      entry = { server: String(row.server || ''), total: emptyCounters(), tools: new Map() };
      byServer.set(serverId, entry);
    }
    addToCounters(entry.total, row);
    const tool = String(row.tool || '');
    let bucket = entry.tools.get(tool);
    if (!bucket) {
      bucket = emptyCounters();
      entry.tools.set(tool, bucket);
    }
    addToCounters(bucket, row);
    return true;
  });
  const servers = [...byServer.entries()].map(([serverId, entry]) => ({
    serverId,
    server: entry.server,
    ...finishCounters(entry.total),
    tools: [...entry.tools.entries()]
      .map(([tool, bucket]) => ({ tool, ...finishCounters(bucket) }))
      .sort((a, b) => b.count - a.count || (a.tool < b.tool ? -1 : 1)),
  }));
  servers.sort((a, b) => (a.lastAt < b.lastAt ? 1 : a.lastAt > b.lastAt ? -1 : 0));
  return { servers };
}
