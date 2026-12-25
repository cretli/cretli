/**
 * MCP client connections, tool catalog, calls, cancel, timeout, dispose.
 * Isolation key: session/workspace + server + effective connection fingerprint.
 */

import { createHash } from 'crypto';
import { chromeExtensionBridge } from '../browser/chrome-extension-bridge.js';
import { compressToolResult } from '../tool-result-compression/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { getMcpSecrets, resolveSecretMap } from './mcp-secrets.js';
import { createMcpOAuthProvider, hasMcpOAuthTokens } from './mcp-oauth.js';
import { resolveMcpPlanToolDecision } from './mcp-policy.js';
import { createCretliMcpToolHandlers, listCretliMcpToolDefs } from './mcp-builtin-tools.js';
import { isOperatorRunChatIdRegistered as isOperatorRunChatId } from '../operator/operator-run-chat-registry.js';
import {
  getMcpToolCatalogByKey,
  getSharedMcpToolCatalog,
  mcpSharedCatalogKey,
  clearMcpToolCatalogsForServer,
  forgetMcpCatalogFailures,
  lastMcpCatalogError,
  readMcpCatalogFailure,
  rememberMcpCatalogFailure,
  clearMcpSessionCache,
  rememberMcpToolCatalog,
  rememberSharedMcpToolCatalog,
  sanitizeMcpError,
  upsertMcpStatus,
  markMcpServerStatusesStale,
} from './mcp-status.js';
import { toMcpRuntimeName, resolveMcpServersForContext } from './mcp-config.js';
import { attachMcpStderr, recordMcpServerEvent } from './mcp-server-log.js';
import { loadMcpDocument } from '../persist/mcp-persist.js';
import { normalizeMcpExecutionMode } from './mcp-execution-registry.js';
import { currentOwnerGeneration } from './mcp-owner-registry.js';
import { registerChildProcess, unregisterChildProcess } from '../child-process-registry.js';
import {
  clearMcpAppResourceCache,
  isMcpToolVisibleToModel,
  mcpAppClientCapabilities,
  readMcpUiMeta,
  resolveMcpAppUi,
  resolveMcpUiResourceUri,
} from './mcp-app-resources.js';
import {
  SCOUT_READ_ONLY_MESSAGE,
  isScoutReadOnlySession,
} from '../workspace-scout-read-only.js';

function liveMcpMode(context) {
  if (typeof context?.getMode === 'function') {
    return normalizeMcpExecutionMode(context.getMode());
  }
  return normalizeMcpExecutionMode(context?.mode);
}

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @param {string} toolName
 */
function authorizeMcpToolCall(context, server, toolName) {
  const liveServer = resolveMcpServersForContext(context, loadMcpDocument().servers)
    .find((row) => row.id === server?.id);
  if (!liveServer) {
    return { ok: false, denied: false, output: '', error: 'MCP server not active in this context' };
  }
  if (!liveServer.enabled) {
    return { ok: false, denied: false, output: '', error: 'MCP integration is disabled' };
  }
  const mode = liveMcpMode(context);
  if (!mode) {
    return {
      ok: false,
      denied: true,
      output: 'MCP tool call blocked because the live session mode is unavailable.',
      error: 'MCP tool call blocked because the live session mode is unavailable.',
    };
  }
  const decision = resolveMcpPlanToolDecision({
    mode,
    toolName,
    server: liveServer,
  });
  if (decision.deny) {
    return { ok: false, denied: true, output: decision.reason, error: decision.reason };
  }
  return { ok: true, server: liveServer };
}

function connectTimeoutMs() {
  const raw = Number(process.env.CRETLI_MCP_CONNECT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15000;
}
const CALL_TIMEOUT_MS = 60000;
/** Short budget for the tools/list lookup after a call on a cold catalog (MCP Apps View). */
const UI_DEF_FETCH_TIMEOUT_MS = 3000;

/**
 * @typedef {{
 *   sessionId?: string,
 *   chatId?: string,
 *   workspaceId?: string,
 *   workspaceFile?: string,
 *   workspaceFolder?: string,
 *   harness?: string,
 *   mode?: string,
 *   revision?: number,
 *   builtinClient?: Record<string, any>,
 * }} McpRuntimeContext
 */

/**
 * @typedef {{
 *   client: Client,
 *   serverId: string,
 *   transport: Record<string, any> | null,
 *   contextKey: string,
 *   sessionId: string,
 *   lastUsedAt?: number,
 *   createdAt?: number,
 *   activeCalls?: number,
 *   harness?: string,
 *   ownerGeneration?: number,
 * }} LiveClientEntry
 */

/** @type {Map<string, LiveClientEntry>} */
const liveClients = new Map();

/** @param {LiveClientEntry} entry */
function beginActivity(entry) {
  entry.activeCalls = (entry.activeCalls || 0) + 1;
  return () => {
    entry.activeCalls = Math.max(0, (entry.activeCalls || 0) - 1);
    entry.lastUsedAt = Date.now();
  };
}

/** @param {LiveClientEntry} entry */
async function listActiveTools(entry) {
  const finish = beginActivity(entry);
  try {
    return await fetchAllTools(entry.client);
  } finally {
    finish();
  }
}

function idleTtlMs() {
  const raw = Number(process.env.CRETLI_MCP_IDLE_TTL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60 * 1000;
}

/**
 * Close pooled connections unused for longer than the idle TTL. Sessions that
 * end without an explicit dispose would otherwise keep their stdio child alive
 * for the life of the server.
 *
 * @param {number} [now]
 * @param {number} [ttlMs]
 * @returns {Promise<number>} evicted connections
 */
export async function sweepIdleConnections(now = Date.now(), ttlMs = idleTtlMs()) {
  let evicted = 0;
  // Closing a transport yields. A later entry may have been reused or replaced meanwhile.
  for (const [key, entry] of [...liveClients]) {
    if (liveClients.get(key) !== entry || entry.activeCalls || now - (entry.lastUsedAt || 0) < ttlMs) continue;
    await disposeConnection(key);
    evicted++;
  }
  return evicted;
}

/** @type {ReturnType<typeof setInterval> | null} */
let idleSweepTimer = null;

function startIdleSweep() {
  if (idleSweepTimer) return;
  idleSweepTimer = setInterval(() => {
    void sweepIdleConnections().catch(() => {});
  }, Math.max(1000, Math.min(60000, idleTtlMs())));
  idleSweepTimer.unref?.();
}

/**
 * Close every pooled or connecting MCP connection (server shutdown).
 *
 * @returns {Promise<number>}
 */
export async function disposeAllConnections() {
  const chromeClosed = await chromeExtensionBridge.closeAll();
  if (idleSweepTimer) {
    clearInterval(idleSweepTimer);
    idleSweepTimer = null;
  }
  const keys = new Set([...liveClients.keys(), ...connectingOwners.keys()]);
  for (const key of keys) await disposeConnection(key);
  connecting.clear();
  return keys.size + chromeClosed;
}

/** @type {Map<string, Promise<LiveClientEntry>>} */
const connecting = new Map();

/**
 * Owners of in-flight pooled connects. A teardown that races a connect cannot
 * see the client in `liveClients` yet, so it flags the attempt here and the
 * connect closes itself instead of registering a client nobody owns.
 *
 * @type {Map<string, { sessionId: string, contextKey: string, serverId: string, cancelled: boolean }>}
 */
const connectingOwners = new Map();

/**
 * @param {Record<string, any>} server
 * @returns {Record<string, string>}
 */
function resolvedEnv(server) {
  const secrets = getMcpSecrets(server.id);
  const env = resolveSecretMap(server.connection?.env || {}, secrets);
  // OAuth credentials and the refresh token from the login reach the server under the
  // names of their secrets, even when env does not list them.
  const oauth = server.oauth;
  for (const key of oauth ? [oauth.clientIdKey, oauth.clientSecretKey, oauth.refreshTokenKey] : []) {
    if (key && !(key in env) && secrets[key]) env[key] = secrets[key];
  }
  return env;
}

/**
 * @param {Record<string, any>} server
 * @returns {Record<string, string>}
 */
function resolvedHeaders(server) {
  return resolveSecretMap(server.connection?.headers || {}, getMcpSecrets(server.id));
}

/**
 * @param {McpRuntimeContext} context
 * @returns {string}
 */
function isolationKey(context) {
  return [
    String(context?.sessionId || ''),
    String(context?.workspaceId || ''),
    String(context?.workspaceFolder || ''),
    String(context?.workspaceFile || ''),
  ].join('\0');
}

/**
 * @param {Record<string, any>} server
 * @returns {string}
 */
export function mcpServerFingerprint(server) {
  const payload = JSON.stringify({
    transport: server?.transport || '',
    url: server?.connection?.url || '',
    command: server?.connection?.command || '',
    args: server?.connection?.args || [],
    cwd: server?.connection?.cwd || '',
    env: resolvedEnv(server),
    headers: resolvedHeaders(server),
  });
  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @returns {string}
 */
export function mcpConnectionKey(context, server) {
  return [
    isolationKey(context),
    String(server?.id || ''),
    mcpServerFingerprint(server),
  ].join('\0');
}

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 */
function markStatus(context, server, patch) {
  upsertMcpStatus({
    serverId: server.id,
    harness: String(context?.harness || ''),
    sessionId: String(context?.sessionId || ''),
    workspaceKey: String(context?.workspaceId || context?.workspaceFolder || context?.workspaceFile || ''),
    desiredRevision: Number(context?.revision) || 0,
    source: patch.source || 'session',
    ...patch,
  });
}

/**
 * A connect failure caused by rejected or expired credentials (HTTP 401, OAuth
 * refresh). Used for connect failures only: a tool's own error text may mention
 * the same words without the connection being unauthorized.
 *
 * @param {unknown} err
 * @param {string} message sanitized message
 * @returns {boolean}
 */
export function isMcpConnectAuthFailure(err, message) {
  const name = String(/** @type {any} */ (err)?.name || /** @type {any} */ (err)?.constructor?.name || '');
  if (/UnauthorizedError/.test(name)) return true;
  return /\bHTTP 401\b|\b401 Unauthorized\b|\bunauthori[sz]ed\b|invalid_grant|invalid_token|token (has )?expired/i.test(message);
}

/**
 * Error class / code of a failed tool call, without its message: a server's
 * error text can echo the call arguments, which this log never stores.
 *
 * @param {unknown} err
 * @returns {string}
 */
export function describeToolCallError(err) {
  const e = /** @type {any} */ (err);
  const name = String(e?.name || e?.constructor?.name || 'Error').replace(/[^\w.-]/g, '').slice(0, 60) || 'Error';
  const code = e?.code != null && /^-?[\w.-]{1,40}$/.test(String(e.code)) ? ` ${String(e.code)}` : '';
  return `${name}${code}`;
}

/**
 * Short, secret-free description of where a server runs: the command's base
 * name (never its arguments) or the URL origin (never its path or query).
 *
 * @param {Record<string, any>} server
 * @returns {string}
 */
function describeTarget(server) {
  if (server.transport === 'http') {
    try {
      return new URL(String(server.connection?.url || '')).origin;
    } catch {
      return 'http';
    }
  }
  return String(server.connection?.command || '').split(/[\\/]/).pop() || 'stdio';
}

/**
 * PID of a stdio transport child, keyed by the transport object. The SDK clears
 * its own `_process` reference on `close()`, so the PID is captured at connect
 * time and released when the transport is torn down.
 *
 * @type {WeakMap<Record<string, any>, number>}
 */
const transportChildPids = new WeakMap();

/**
 * @param {Record<string, any>} transport
 */
async function closeTransport(transport) {
  if (!transport) return;
  try {
    if (typeof transport.close === 'function') await transport.close();
  } catch {
    // ignore
  }
  const child = transportChildPids.get(transport)
    || transport.pid
    || transport._process?.pid
    || transport.process?.pid;
  if (child) {
    try {
      process.kill(child, 'SIGKILL');
    } catch {
      // ignore
    }
    unregisterChildProcess(child);
  }
}

const MCP_PAGING_KEYS = Object.freeze([
  'pickId',
  'next_cursor',
  'next_from_seq',
  'next_before_seq',
  'next_offset',
  'truncated',
]);

/**
 * @param {unknown} structured
 * @param {string} text
 * @returns {string}
 */
function formatStructuredPaging(structured, text) {
  if (!structured || typeof structured !== 'object' || Array.isArray(structured)) return '';
  const body = String(text || '');
  const lines = [];
  for (const key of MCP_PAGING_KEYS) {
    const value = /** @type {Record<string, unknown>} */ (structured)[key];
    if (value == null || value === '' || value === false) continue;
    const line = `${key}: ${value}`;
    if (body.includes(`${key}:`)) continue;
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Format a tool result and, when the server-side flag is on, compress it.
 * `compressed` is the authoritative signal for the stdio bridge: it is true only
 * when `output` was actually replaced by the compressed form.
 *
 * @param {Record<string, any>} result
 * @param {string} toolName
 * @returns {{ output: string, compressed: boolean }}
 */
export function compressMcpResult(result, toolName) {
  const output = formatMcpToolResult(result);
  if (process.env.CRETLI_TOOL_RESULT_COMPRESSION !== '1' || toolName === 'result_full' || result?.isError) {
    return { output, compressed: false };
  }
  const content = Array.isArray(result?.content) ? result.content : [];
  if (content.some((part) => part?.type !== 'text' || typeof part.text !== 'string')) {
    return { output, compressed: false };
  }
  const compressedOutput = compressToolResult(output, { enabled: true });
  return { output: compressedOutput, compressed: compressedOutput !== output };
}

/**
 * @param {Record<string, any>} result
 * @param {string} toolName
 * @returns {string}
 */
export function compressMcpTextResult(result, toolName) {
  return compressMcpResult(result, toolName).output;
}

/**
 * @param {Record<string, any>} result
 * @returns {string}
 */
export function formatMcpToolResult(result) {
  if (!result || typeof result !== 'object') return '';
  const content = Array.isArray(result.content) ? result.content : [];
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
    else parts.push(JSON.stringify(part));
  }
  let text = parts.join('\n');
  const paging = formatStructuredPaging(result.structuredContent, text);
  if (paging) text = text ? `${text}\n${paging}` : paging;
  if (text) return text;
  if (typeof result.structuredContent !== 'undefined') {
    try {
      return JSON.stringify(result.structuredContent);
    } catch {
      // fall through
    }
  }
  if (result.isError) return 'MCP tool error';
  return JSON.stringify(result);
}

/**
 * Fetch every page of a live client's tool list.
 *
 * @param {Client} client
 * @param {Record<string, any>} [requestOptions] SDK request options (signal, timeout) per page
 * @returns {Promise<Record<string, any>[]>}
 */
async function fetchAllTools(client, requestOptions) {
  /** @type {Record<string, any>[]} */
  const tools = [];
  let cursor = '';
  do {
    const listed = await client.listTools(cursor ? { cursor } : {}, requestOptions);
    const page = Array.isArray(listed?.tools) ? listed.tools : [];
    for (const tool of page) {
      /** @type {Record<string, any>} */
      const row = {
        name: tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema || { type: 'object' },
      };
      // MCP Apps metadata (resourceUri, visibility, csp, permissions, prefersBorder); a tool
      // without it keeps the exact previous row shape.
      const ui = readMcpUiMeta(tool?._meta);
      if (ui) row.ui = ui;
      tools.push(row);
    }
    cursor = typeof listed?.nextCursor === 'string' ? listed.nextCursor : '';
  } while (cursor);
  return tools;
}

/**
 * Concurrent cold catalog fetches, one per serverId + fingerprint.
 *
 * @type {Map<string, Promise<Record<string, any>[]>>}
 */
const catalogFetches = new Map();

/** Error code of a listing that did not wait for a background retry of a failed server. */
export const MCP_RETRY_IN_BACKGROUND = 'MCP_RETRY_IN_BACKGROUND';

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @param {{ pooled?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<LiveClientEntry>}
 */
async function connectExternal(context, server, options = {}) {
  const pooled = options.pooled !== false;
  const key = mcpConnectionKey(context, server);
  if (pooled) {
    const existing = liveClients.get(key);
    if (existing) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    const pending = connecting.get(key);
    if (pending) return pending;
  }
  const owner = {
    sessionId: String(context?.sessionId || ''),
    contextKey: isolationKey(context),
    serverId: String(server?.id || ''),
    cancelled: false,
  };
  if (pooled) connectingOwners.set(key, owner);
  const start = (async () => {
    const startedAt = Date.now();
    const label = pooled ? '' : ' (test)';
    recordMcpServerEvent(server.id, 'connecting', {
      level: 'debug',
      message: `Connecting via ${server.transport} to ${describeTarget(server)}${label}`,
    });
    markStatus(context, server, {
      connectionState: 'connecting',
      configState: 'pending',
      source: pooled ? 'session' : 'diagnostic',
    });
    // Advertising the MCP Apps extension makes servers expose `_meta.ui` and `ui://` resources.
    const client = new Client({ name: 'cretli', version: '0.4.0' }, { capabilities: mcpAppClientCapabilities() });
    if (pooled) {
      // A live server announcing a changed tool list refreshes the shared catalog.
      const fingerprint = mcpServerFingerprint(server);
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          const current = liveClients.get(key);
          const tools = current?.client === client ? await listActiveTools(current) : await fetchAllTools(client);
          // A connection that was disposed or invalidated meanwhile must not repopulate the cache.
          if (liveClients.get(key)?.client !== client) return;
          recordMcpServerEvent(server.id, 'catalog_changed', { message: `Server announced a new tool list: ${tools.length} tool(s)` });
          rememberSharedMcpToolCatalog(server.id, fingerprint, tools);
          rememberMcpToolCatalog(server.id, tools, { catalogKey: key });
        } catch {
          // The next cold listing fetches again.
        }
      });
    }
    /** @type {Record<string, any> | null} */
    let transport = null;
    const abort = new AbortController();
    const onCallerAbort = () => abort.abort();
    if (options.signal) {
      if (options.signal.aborted) abort.abort();
      else options.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    const timer = setTimeout(() => abort.abort(), connectTimeoutMs());
    try {
      if (server.transport === 'http') {
        const headers = resolvedHeaders(server);
        // After an OAuth login the SDK sends the stored access token and refreshes it on 401.
        const authProvider = hasMcpOAuthTokens(server) ? createMcpOAuthProvider(server) : undefined;
        transport = new StreamableHTTPClientTransport(new URL(String(server.connection.url)), {
          requestInit: { headers, signal: abort.signal },
          ...(authProvider ? { authProvider } : {}),
        });
      } else {
        const env = { ...getDefaultEnvironment(), ...resolvedEnv(server) };
        transport = new StdioClientTransport({
          command: String(server.connection.command),
          args: Array.isArray(server.connection.args) ? server.connection.args : [],
          cwd: String(server.connection.cwd || '').trim() || undefined,
          env,
          stderr: 'pipe',
        });
        // The SDK returns the stderr PassThrough before start; consuming it also keeps the pipe drained.
        attachMcpStderr(server.id, /** @type {any} */ (transport).stderr);
      }
      abort.signal.addEventListener('abort', () => {
        void closeTransport(transport);
      }, { once: true });
      if (abort.signal.aborted) {
        throw new Error('MCP connection timed out');
      }
      await Promise.race([
        client.connect(/** @type {any} */ (transport)),
        new Promise((_, reject) => {
          const fail = () => reject(new Error('MCP connection timed out'));
          if (abort.signal.aborted) fail();
          else abort.signal.addEventListener('abort', fail, { once: true });
        }),
      ]);
      if (abort.signal.aborted) {
        await client.close().catch(() => {});
        throw new Error('MCP connection timed out');
      }
    } catch (err) {
      clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onCallerAbort);
      const failure = sanitizeMcpError(err?.message || err);
      const authFailed = isMcpConnectAuthFailure(err, failure);
      recordMcpServerEvent(server.id, authFailed ? 'auth_failed' : 'connect_failed', {
        level: 'error',
        message: `${authFailed ? 'Authorization failed' : 'Connect failed'} after ${Date.now() - startedAt} ms${label}: ${failure}`,
        durationMs: Date.now() - startedAt,
      });
      markStatus(context, server, {
        connectionState: 'error',
        configState: 'error',
        error: sanitizeMcpError(err?.message || err),
        source: pooled ? 'session' : 'diagnostic',
      });
      try {
        await client.close();
      } catch {
        // ignore
      }
      await closeTransport(transport);
      throw err;
    }
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onCallerAbort);
    if (pooled && owner.cancelled) {
      await client.close().catch(() => {});
      await closeTransport(transport);
      markStatus(context, server, { connectionState: 'disconnected', error: '', source: 'session' });
      throw Object.assign(new Error('MCP connection closed during connect'), { code: 'MCP_CONNECT_CANCELLED' });
    }
    const entry = {
      client,
      serverId: server.id,
      transport,
      contextKey: isolationKey(context),
      sessionId: String(context?.sessionId || ''),
      harness: String(context?.harness || ''),
      ownerGeneration: currentOwnerGeneration(context?.sessionId),
      createdAt: Date.now(),
      lastUsedAt: Date.now(),
      activeCalls: 0,
    };
    const childPid = transport?.pid || transport?._process?.pid || transport?.process?.pid || 0;
    if (Number.isInteger(childPid) && childPid > 0) {
      transportChildPids.set(transport, childPid);
      registerChildProcess({
        pid: childPid,
        type: 'mcp-stdio',
        label: `mcp:${server.id}`,
      });
      const child = transport?._process;
      if (child && typeof child.once === 'function') {
        child.once('exit', (code, signal) => {
          recordMcpServerEvent(server.id, 'exit', {
            // A process we killed on close is expected; a non-zero exit of its own is not.
            level: code && code !== 0 ? 'error' : 'info',
            message: `Process ${childPid} exited${code != null ? ` with status ${code}` : ''}${signal ? ` (${signal})` : ''}${label}`,
            code: code ?? null,
            signal: signal || '',
            pid: childPid,
          });
        });
      }
    }
    forgetMcpCatalogFailures(server.id);
    recordMcpServerEvent(server.id, 'connected', {
      message: `Connected in ${Date.now() - startedAt} ms${childPid ? ` (pid ${childPid})` : ''}${label}`,
      durationMs: Date.now() - startedAt,
      pid: pooled ? childPid : 0,
    });
    client.onclose = () => {
      if (pooled) recordMcpServerEvent(server.id, 'closed', { level: 'debug', message: 'Connection closed' });
      if (pooled && liveClients.get(key) === entry) {
        liveClients.delete(key);
        markStatus(context, server, {
          connectionState: 'disconnected',
          error: '',
        });
      }
    };
    if (pooled) {
      liveClients.set(key, entry);
      startIdleSweep();
    }
    markStatus(context, server, {
      connectionState: pooled ? 'connected' : 'tested',
      configState: pooled ? 'applied' : 'pending',
      appliedRevision: pooled ? (Number(context?.revision) || 0) : undefined,
      error: '',
      source: pooled ? 'session' : 'diagnostic',
    });
    return entry;
  })();
  if (pooled) {
    connecting.set(key, start);
    try {
      return await start;
    } finally {
      if (connecting.get(key) === start) connecting.delete(key);
      if (connectingOwners.get(key) === owner) connectingOwners.delete(key);
    }
  }
  return start;
}

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @returns {Promise<Record<string, any>[]>}
 */
export async function listTools(context, server) {
  if (server.kind === 'builtin-cretli') {
    const tools = listCretliMcpToolDefs({ operatorRun: isOperatorRunChatId(context?.chatId) }).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));
    rememberMcpToolCatalog(server.id, tools, { catalogKey: mcpConnectionKey(context, server) });
    markStatus(context, server, {
      connectionState: 'connected',
      configState: 'applied',
      appliedRevision: Number(context?.revision) || 0,
      tools,
      toolsFetchedAt: new Date().toISOString(),
    });
    return tools;
  }
  const catalogKey = mcpConnectionKey(context, server);
  const fingerprint = mcpServerFingerprint(server);
  const shared = getSharedMcpToolCatalog(server.id, fingerprint);
  if (shared) {
    // Catalog known for this exact config: no process is started; callTool connects lazily.
    markStatus(context, server, { tools: shared.tools, toolsFetchedAt: shared.fetchedAt });
    return modelVisibleTools(shared.tools);
  }
  const fetchKey = mcpSharedCatalogKey(server.id, fingerprint);
  // A server that failed last time is retried in the background; nobody waits for it again.
  const lastError = lastMcpCatalogError(server.id, fingerprint);
  let fetching = catalogFetches.get(fetchKey);
  if (!fetching) {
    const failure = readMcpCatalogFailure(server.id, fingerprint);
    if (failure) throw new Error(failure);
    const run = (async () => {
      let tools;
      try {
        tools = await listActiveTools(await connectExternal(context, server));
      } catch (error) {
        // A session closed while connecting says nothing about the server.
        if (/** @type {any} */ (error)?.code !== 'MCP_CONNECT_CANCELLED' && catalogFetches.get(fetchKey) === run) {
          rememberMcpCatalogFailure(server.id, fingerprint, error);
        }
        throw error;
      }
      // Skip the write when an invalidation dropped this fetch while it was running.
      if (catalogFetches.get(fetchKey) === run) rememberSharedMcpToolCatalog(server.id, fingerprint, tools);
      return tools;
    })();
    fetching = run;
    catalogFetches.set(fetchKey, run);
    const forget = () => {
      if (catalogFetches.get(fetchKey) === run) catalogFetches.delete(fetchKey);
    };
    run.then(forget, forget);
  }
  if (lastError) throw Object.assign(new Error(lastError), { code: MCP_RETRY_IN_BACKGROUND });
  const tools = await fetching;
  rememberMcpToolCatalog(server.id, tools, { catalogKey });
  markStatus(context, server, {
    tools,
    toolsFetchedAt: new Date().toISOString(),
    connectionState: 'connected',
    configState: 'applied',
    appliedRevision: Number(context?.revision) || 0,
  });
  return modelVisibleTools(tools);
}

/**
 * The list handed to harnesses: `visibility: ["app"]` tools stay in the cached catalog (and
 * callable for the widget bridge) but are never offered to the model. Without app-only tools
 * the same array is returned.
 *
 * @param {Record<string, any>[]} tools
 */
function modelVisibleTools(tools) {
  return tools.every(isMcpToolVisibleToModel) ? tools : tools.filter(isMcpToolVisibleToModel);
}

/**
 * Catalog row of one tool from the caches `listTools` fills (full list, app-only tools included).
 *
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @param {string} toolName
 */
function findCachedToolDef(context, server, toolName) {
  const lists = [
    getSharedMcpToolCatalog(server.id, mcpServerFingerprint(server))?.tools,
    getMcpToolCatalogByKey(mcpConnectionKey(context, server)).tools,
  ];
  for (const list of lists) {
    const row = Array.isArray(list) ? list.find((tool) => tool?.name === toolName) : null;
    if (row) return row;
  }
  return null;
}

/**
 * Definition row for the View lookup. A cold cache (TTL expired, call without a prior listing)
 * refetches the catalog on the call's own connection, so a definition-only `resourceUri` is not
 * lost. Skipped when the result already names the View.
 *
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @param {string} toolName
 * @param {Client} client
 * @param {unknown} raw
 * @param {AbortSignal} [signal]
 */
async function toolDefForUi(context, server, toolName, client, raw, signal) {
  const cached = findCachedToolDef(context, server, toolName);
  if (cached || resolveMcpUiResourceUri(raw, null)) return cached;
  if (signal?.aborted) return null;
  // The tool already ran: this lookup is best effort and gets a short budget of its own plus
  // the call's cancellation, so a plain tool never waits the SDK request timeout here.
  const budgetMs = uiDefFetchTimeoutMs();
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const stop = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, budgetMs);
    controller.signal.addEventListener('abort', () => resolve(null), { once: true });
  });
  try {
    // The race also covers a transport that does not honour the abort signal.
    const tools = await Promise.race([
      fetchAllTools(client, { signal: controller.signal, timeout: budgetMs }),
      stop,
    ]);
    if (!Array.isArray(tools)) return null;
    rememberSharedMcpToolCatalog(server.id, mcpServerFingerprint(server), tools);
    return tools.find((tool) => tool?.name === toolName) || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    controller.abort();
  }
}

/** Budget of the post-call definition lookup; `CRETLI_MCP_APP_DEF_TIMEOUT_MS` overrides it. */
function uiDefFetchTimeoutMs() {
  const fromEnv = Number(process.env.CRETLI_MCP_APP_DEF_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : UI_DEF_FETCH_TIMEOUT_MS;
}

/**
 * Diagnostic connect + list; never steals a pooled session client.
 *
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 */
export async function testMcpServer(context, server) {
  if (server.kind === 'builtin-cretli') {
    const tools = listCretliMcpToolDefs({ operatorRun: isOperatorRunChatId(context?.chatId) }).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }));
    rememberMcpToolCatalog(server.id, tools, { diagnostic: true });
    markStatus(context, server, {
      connectionState: 'tested',
      configState: 'pending',
      tools,
      toolsFetchedAt: new Date().toISOString(),
      source: 'diagnostic',
    });
    return { ok: true, tools };
  }
  let entry = null;
  try {
    entry = await connectExternal(context, server, { pooled: false });
    const tools = await fetchAllTools(entry.client);
    rememberMcpToolCatalog(server.id, tools, { diagnostic: true });
    markStatus(context, server, {
      connectionState: 'tested',
      configState: 'pending',
      tools,
      toolsFetchedAt: new Date().toISOString(),
      source: 'diagnostic',
    });
    return { ok: true, tools };
  } catch (err) {
    return { ok: false, error: sanitizeMcpError(err?.message || err), tools: [] };
  } finally {
    if (entry) {
      try {
        await entry.client.close();
      } catch {
        // ignore
      }
      await closeTransport(entry.transport);
    }
  }
}

/**
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>} server
 * @param {string} toolName
 * @param {unknown} args
 * @param {AbortSignal} [signal]
 */
export async function callTool(context, server, toolName, args, signal) {
  const initial = authorizeMcpToolCall(context, server, toolName);
  if (!initial.ok) {
    return { ok: false, denied: initial.denied === true, output: initial.output, error: initial.error };
  }
  if (signal?.aborted) {
    return { ok: false, output: '', error: 'MCP call cancelled' };
  }
  // A Scout chat never reaches an external MCP server: those tools are opaque
  // to the host, so their read-only guarantee cannot be verified. Builtin tools
  // are handled below by the catalog, which allows reads and the scan submit.
  if (initial.server.kind !== 'builtin-cretli' && isScoutReadOnlySession(context)) {
    return {
      ok: false,
      denied: true,
      output: SCOUT_READ_ONLY_MESSAGE,
      error: SCOUT_READ_ONLY_MESSAGE,
    };
  }
  if (initial.server.kind === 'builtin-cretli') {
    const handlers = createCretliMcpToolHandlers(context?.builtinClient || {}, context);
    const handler = handlers[toolName];
    if (!handler) return { ok: false, output: '', error: `Unknown tool: ${toolName}` };
    const result = await handler(args && typeof args === 'object' ? /** @type {any} */ (args) : {}, { signal });
    const { output, compressed } = compressMcpResult(result, toolName);
    return { ok: result?.isError !== true, output, raw: result, compression: { compressed } };
  }
  const connected = await connectExternal(context, initial.server, { signal });
  const { client } = connected;
  const again = authorizeMcpToolCall(context, initial.server, toolName);
  if (!again.ok) {
    return { ok: false, denied: again.denied === true, output: again.output, error: again.error };
  }
  const controller = new AbortController();
  const endCall = beginActivity(connected);
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const result = await client.callTool(
      { name: String(toolName), arguments: /** @type {Record<string, unknown>} */ (args && typeof args === 'object' ? /** @type {any} */ (args) : {}) },
      undefined,
      { signal: controller.signal },
    );
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    const { output, compressed } = compressMcpResult(result, toolName);
    // The View is decided here, before any harness compresses the result; it never fails the call.
    let ui = null;
    if (result?.isError !== true) {
      ui = await resolveMcpAppUi({
        client,
        // Scoped to this isolated connection (and, inside the helper, to this client object).
        cacheKey: mcpConnectionKey(context, initial.server),
        serverId: String(initial.server.id || ''),
        chatId: String(context?.chatId || ''),
        toolName: String(toolName),
        raw: result,
        toolDef: await toolDefForUi(context, initial.server, String(toolName), client, result, signal),
        signal,
      }).catch(() => null);
    }
    return { ok: result?.isError !== true, output, raw: result, compression: { compressed }, ...(ui ? { ui } : {}) };
  } catch (err) {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    const failure = sanitizeMcpError(err?.message || err);
    // Only the tool name and the error class/code are logged: the message may echo arguments.
    recordMcpServerEvent(initial.server.id, 'call_failed', {
      level: 'warn',
      message: `Tool ${String(toolName).slice(0, 200)} failed (${describeToolCallError(err)})`,
    });
    return { ok: false, output: '', error: failure };
  } finally {
    endCall();
  }
}

/**
 * @param {string} key
 */
export async function disposeConnection(key) {
  const pending = connecting.get(key);
  if (pending) {
    connecting.delete(key);
  }
  const owner = connectingOwners.get(key);
  if (owner) owner.cancelled = true;
  const entry = liveClients.get(key);
  if (!entry) return;
  liveClients.delete(key);
  try {
    await entry.client.close();
  } catch {
    // ignore
  }
  await closeTransport(entry.transport);
}

/**
 * @param {string} serverId
 */
export async function invalidateServerConnections(serverId) {
  const id = String(serverId || '').trim();
  if (!id) return;
  markMcpServerStatusesStale(id);
  const open = [...liveClients.values()].filter((entry) => entry.serverId === id).length;
  if (open > 0) {
    recordMcpServerEvent(id, 'invalidated', { message: `Configuration changed: ${open} open connection(s) closed; chats reconnect on next use` });
  }
  // Shared catalogs and in-flight cold fetches of this server are stale now.
  clearMcpToolCatalogsForServer(id);
  clearMcpAppResourceCache(id);
  for (const key of [...catalogFetches.keys()]) {
    if (key.startsWith(`${id}\0`)) catalogFetches.delete(key);
  }
  for (const [key, entry] of [...liveClients.entries()]) {
    if (entry.serverId !== id) continue;
    await disposeConnection(key);
  }
  for (const [key, owner] of [...connectingOwners.entries()]) {
    if (owner.serverId === id) await disposeConnection(key);
  }
}

/**
 * Exact isolation match — never a workspace path prefix.
 *
 * @param {McpRuntimeContext} context
 * @param {Record<string, any>[]} servers
 */
export async function disposeContext(context, servers) {
  const wanted = isolationKey(context);
  const ids = new Set((servers || []).map((server) => server.id));
  for (const [key, entry] of [...liveClients.entries()]) {
    if (entry.contextKey !== wanted) continue;
    if (ids.size > 0 && !ids.has(entry.serverId)) continue;
    await disposeConnection(key);
  }
  for (const [key, owner] of [...connectingOwners.entries()]) {
    if (owner.contextKey !== wanted) continue;
    if (ids.size > 0 && !ids.has(owner.serverId)) continue;
    await disposeConnection(key);
  }
}

/**
 * Close every pooled connection of one chat session. Room teardown only knows
 * the session key and its cwd, not the workspace file/id the connection was
 * keyed with, so an exact isolation match would never find the stdio child
 * and it would outlive the room.
 *
 * @param {string} sessionId
 * @returns {Promise<number>} closed or cancelled connections
 */
export async function disposeSessionConnections(sessionId) {
  const wanted = String(sessionId || '').trim();
  if (!wanted) return 0;
  clearMcpSessionCache(wanted);
  const chromeClosed = await chromeExtensionBridge.closeSession(wanted);
  const keys = new Set();
  for (const [key, entry] of liveClients.entries()) {
    if (entry.sessionId === wanted) keys.add(key);
  }
  for (const [key, owner] of connectingOwners.entries()) {
    if (owner.sessionId === wanted && !owner.cancelled) keys.add(key);
  }
  for (const key of keys) await disposeConnection(key);
  return keys.size + chromeClosed;
}

/**
 * Read-only pool view for the resource observer: no secrets, no client handles.
 *
 * @returns {{ sessionId: string, harness: string, serverId: string, ownerGeneration: number, createdAt: number, lastUsedAt: number, activeCalls: number, pid: number }[]}
 */
export function snapshotPoolEntries() {
  return [...liveClients.values()].map((entry) => ({
    sessionId: entry.sessionId,
    harness: entry.harness || '',
    serverId: entry.serverId,
    ownerGeneration: entry.ownerGeneration || 0,
    createdAt: entry.createdAt || 0,
    lastUsedAt: entry.lastUsedAt || 0,
    activeCalls: entry.activeCalls || 0,
    pid: transportChildPids.get(entry.transport) || 0,
  }));
}

export function getCachedTools(serverId) {
  return getMcpToolCatalogByKey(String(serverId || ''));
}

export function getStatus(context) {
  return {
    runtimeNamePrefix: 'cretli_',
    sessionId: context?.sessionId || '',
    harness: context?.harness || '',
  };
}

export async function resetMcpRuntimeForTests() {
  await disposeAllConnections();
  clearMcpAppResourceCache();
}

export { toMcpRuntimeName };
