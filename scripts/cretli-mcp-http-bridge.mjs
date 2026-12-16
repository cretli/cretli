#!/usr/bin/env node
/**
 * Stdio → HTTP bridge for the Cretli external MCP endpoint.
 *
 * MCP clients start this as a plain stdio server, so a Cretli restart or a
 * token rotation never marks the server as failed for the rest of the session:
 * every request is retried until Cretli answers, and the token is re-read for
 * each request. Node built-ins only, so the file can run from anywhere.
 *
 * Environment:
 *   CRETLI_MCP_URL          Endpoint, e.g. https://your-pc:3011/mcp (required)
 *   CRETLI_MCP_TOKEN        Client token (or use CRETLI_MCP_TOKEN_FILE)
 *   CRETLI_MCP_TOKEN_FILE   File holding the token; re-read on every request (Cretli
 *                           renews it for clients connected from Settings)
 *   CRETLI_MCP_CA_FILE      PEM certificate to trust (self-signed Cretli)
 *   CRETLI_MCP_INSECURE_TLS Set to 1 to skip TLS verification (local networks only)
 *   CRETLI_MCP_RETRY_MS     Give up on one request after this long (default 120000)
 *   CRETLI_MCP_FAST_MS      Answer initialize / tools/list from the last good reply when Cretli
 *                           has not answered after this long (default 5000)
 *   CRETLI_MCP_CACHE_DIR    Where those replies are kept (default ~/.cache/cretli-mcp-bridge)
 *   CRETLI_SUPERVISOR_STATE_FILE  supervisor-state.json of a local Cretli; derived from a
 *                           managed token file (<data>/mcp-managed-tokens/…) when unset
 *
 * A busy server (blocked event loop, slow boot) must not make an MCP client give up
 * on the connection for its whole session: clients time out the handshake after
 * ~30 s. With a cached handshake the client connects at once, the real request
 * keeps running and refreshes the cache, and errors say why Cretli is not answering.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const RETRY_MS = Math.max(1000, Number(process.env.CRETLI_MCP_RETRY_MS) || 120000);
const FAST_MS = Math.max(100, Number(process.env.CRETLI_MCP_FAST_MS) || 5000);
/** Handshake replies that may be served from the cache while Cretli is busy. */
const CACHEABLE = new Set(['initialize', 'tools/list']);
/** A stall summary older than this is not attached to errors. */
const STALL_SUMMARY_MAX_AGE_MS = 15 * 60 * 1000;
/** How long a 401 is retried while waiting for Cretli to refresh the token file. */
const TOKEN_FILE_WAIT_MS = 15000;

/** Token from the file when configured (so rotation needs no restart), else the environment. */
function readToken() {
  const file = String(process.env.CRETLI_MCP_TOKEN_FILE || '').trim();
  if (file) {
    try {
      return fs.readFileSync(file, 'utf8').trim();
    } catch {
      // Fall through to the environment variable.
    }
  }
  return String(process.env.CRETLI_MCP_TOKEN || '').trim();
}

function tokenFilePath() {
  return String(process.env.CRETLI_MCP_TOKEN_FILE || '').trim();
}

/** Cache file per endpoint and client identity; the token itself is only hashed. */
function cacheFile(url) {
  const dir = String(process.env.CRETLI_MCP_CACHE_DIR || '').trim() || path.join(os.homedir(), '.cache', 'cretli-mcp-bridge');
  const identity = tokenFilePath() || crypto.createHash('sha256').update(readToken()).digest('hex');
  const key = crypto.createHash('sha256').update(`${url.href}\n${identity}`).digest('hex').slice(0, 24);
  return path.join(dir, `${key}.json`);
}

/** @returns {Record<string, unknown>} */
function readCache(url) {
  try {
    const row = JSON.parse(fs.readFileSync(cacheFile(url), 'utf8'));
    return row && typeof row === 'object' && !Array.isArray(row) ? row : {};
  } catch { return {}; }
}

function writeCache(url, method, result) {
  try {
    const file = cacheFile(url);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const next = { ...readCache(url), [method]: result, savedAt: new Date().toISOString() };
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { /* The cache only shortens a busy handshake. */ }
}

function supervisorStatePath() {
  const explicit = String(process.env.CRETLI_SUPERVISOR_STATE_FILE || '').trim();
  if (explicit) return explicit;
  const tokenFile = tokenFilePath();
  if (tokenFile && path.basename(path.dirname(tokenFile)) === 'mcp-managed-tokens') {
    return path.join(path.dirname(path.dirname(tokenFile)), 'supervisor-state.json');
  }
  return '';
}

/** @param {string} file */
function readJson(file) {
  try {
    if (fs.statSync(file).size > 65536) return null;
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    return row && typeof row === 'object' && !Array.isArray(row) ? row : null;
  } catch { return null; }
}

/**
 * Why a local Cretli is not answering, from its supervisor; empty when unknown.
 * @param {number} [now]
 */
function supervisorNote(now = Date.now()) {
  const statePath = supervisorStatePath();
  const state = statePath ? readJson(statePath) : null;
  if (!state) return '';
  const parts = [];
  if (state.busy === 'blocked' || state.busy === 'boot') {
    const since = Date.parse(String(state.busySince || ''));
    const age = Number.isFinite(since) ? ` for ${Math.max(0, Math.round((now - since) / 1000))} s (since ${new Date(since).toISOString()})` : '';
    parts.push(state.busy === 'blocked' ? `Cretli server is running but its event loop is blocked${age}` : `Cretli server is still starting${age}`);
  } else if (['backoff', 'crash_loop', 'stopped', 'stopping', 'restarting'].includes(String(state.state))) {
    parts.push(`Cretli supervisor state: ${state.state}`);
  }
  if (parts.length === 0) return '';
  const latest = readJson(path.join(path.dirname(statePath), 'supervisor-stall-latest.json'));
  const at = Date.parse(String(latest?.at || ''));
  if (latest && typeof latest.summary === 'string' && Number.isFinite(at) && now - at < STALL_SUMMARY_MAX_AGE_MS
    && latest.childPid === state.childPid) {
    parts.push(`last snapshot: ${latest.summary.slice(0, 400)}`);
  }
  return parts.join('; ');
}

/** @param {unknown} message */
function writeOut(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * @param {URL} url
 * @param {string} body
 * @returns {Promise<{ status: number, type: string, text: string }>}
 */
function post(url, body) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    /** @type {import('node:https').RequestOptions} */
    const options = {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(body),
        ...(readToken() ? { authorization: `Bearer ${readToken()}` } : {}),
      },
    };
    if (secure) {
      const ca = String(process.env.CRETLI_MCP_CA_FILE || '').trim();
      if (ca) options.ca = fs.readFileSync(ca);
      if (process.env.CRETLI_MCP_INSECURE_TLS === '1') options.rejectUnauthorized = false;
    }
    const req = (secure ? https : http).request(url, options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode || 0,
        type: String(res.headers['content-type'] || ''),
        text: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.setTimeout(60000, () => req.destroy(new Error('request timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Forward one JSON-RPC message, retrying while Cretli is unreachable or restarting.
 *
 * @param {URL} url
 * @param {string} line
 */
async function forward(url, line) {
  let id = null;
  try { id = JSON.parse(line)?.id ?? null; } catch { /* reported below */ }
  const started = Date.now();
  const deadline = started + RETRY_MS;
  let delay = 500;
  for (;;) {
    try {
      const res = await post(url, line);
      // With a token file, Cretli rewrites the file itself (managed clients): a 401 right
      // after a restart or renewal clears up once the file holds the fresh token.
      const awaitingToken = res.status === 401 && Boolean(String(process.env.CRETLI_MCP_TOKEN_FILE || '').trim())
        && Date.now() < Math.min(deadline, started + TOKEN_FILE_WAIT_MS);
      const retryable = res.status === 502 || res.status === 503 || res.status === 504 || awaitingToken;
      if (!retryable || Date.now() > deadline) return { res, id };
    } catch (err) {
      if (Date.now() > deadline) return { error: err instanceof Error ? err.message : String(err), id };
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 5000);
  }
}

/**
 * JSON-RPC messages carried by one HTTP reply (plain JSON or SSE `data:` lines).
 * @param {{ type: string, text: string }} res
 * @returns {string[]}
 */
function replyLines(res) {
  if (res.type.includes('text/event-stream')) {
    return res.text.split('\n').filter((part) => part.startsWith('data:')).map((part) => part.slice(5).trim()).filter(Boolean);
  }
  return [res.text.trim()];
}

/** @param {string} message */
function withNote(message) {
  const note = supervisorNote();
  return note ? `${message} — ${note}` : message;
}

/**
 * @param {Awaited<ReturnType<typeof forward>>} out
 * @param {{ method?: string, url: URL, cached?: boolean }} ctx
 */
function deliver(out, { method, url, cached = false }) {
  const notification = out.id === null || out.id === undefined;
  if (out.error || !out.res) {
    if (!notification && !cached) writeOut({ jsonrpc: '2.0', id: out.id, error: { code: -32000, message: withNote(`Cretli unreachable: ${out.error}`) } });
    return;
  }
  const { res } = out;
  if (res.status === 202) return;
  // Checked before the empty-body case: a bare 503 after the retry window must still answer the request.
  if (res.status >= 400 && !res.text.trim().startsWith('{')) {
    if (!notification && !cached) writeOut({ jsonrpc: '2.0', id: out.id, error: { code: -32000, message: withNote(`Cretli returned HTTP ${res.status}`) } });
    return;
  }
  if (!res.text.trim()) return;
  for (const text of replyLines(res)) {
    let msg = null;
    try { msg = JSON.parse(text); } catch { /* forwarded as is */ }
    if (method && CACHEABLE.has(method) && msg && msg.id === out.id && msg.result && typeof msg.result === 'object') {
      const previous = readCache(url)[method];
      writeCache(url, method, msg.result);
      // A handshake already answered from the cache: tell the client if the tool list moved on.
      if (cached && method === 'tools/list' && JSON.stringify(previous) !== JSON.stringify(msg.result)) {
        writeOut({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
      }
    }
    if (!cached) process.stdout.write(`${text}\n`);
  }
}

async function handle(url, line) {
  let method;
  let id = null;
  try { const msg = JSON.parse(line); method = typeof msg?.method === 'string' ? msg.method : undefined; id = msg?.id ?? null; } catch { /* forwarded as is */ }
  const real = forward(url, line);
  const cachedResult = method && CACHEABLE.has(method) && id !== null ? readCache(url)[method] : undefined;
  if (cachedResult && typeof cachedResult === 'object') {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let timer;
    const fast = await Promise.race([real, new Promise((resolve) => { timer = setTimeout(() => resolve(null), FAST_MS); })]);
    clearTimeout(timer);
    if (fast === null) {
      writeOut({ jsonrpc: '2.0', id, result: cachedResult });
      const note = supervisorNote();
      process.stderr.write(`[cretli-mcp-bridge] ${method} answered from cache after ${FAST_MS} ms${note ? ` (${note})` : ''}\n`);
      // Background refresh: not awaited, so a client that disconnects does not keep the bridge alive.
      void real.then((out) => deliver(out, { method, url, cached: true })).catch(() => {});
      return;
    }
    deliver(fast, { method, url });
    return;
  }
  deliver(await real, { method, url });
}

function main() {
  let url;
  try {
    url = new URL(String(process.env.CRETLI_MCP_URL || ''));
  } catch {
    process.stderr.write('CRETLI_MCP_URL must be an absolute http(s) URL\n');
    process.exit(2);
  }
  const lines = readline.createInterface({ input: process.stdin });
  const pending = new Set();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    const task = handle(url, line).catch(() => {}).finally(() => pending.delete(task));
    pending.add(task);
  });
  // Exit only after stdout is flushed: writes to a pipe are asynchronous and
  // process.exit() would cut off a large response (e.g. tools/list).
  lines.on('close', () => { Promise.all(pending).then(() => process.stdout.write('', () => process.exit(0))); });
}

main();
