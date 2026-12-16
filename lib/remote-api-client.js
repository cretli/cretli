/**
 * Dependency-free HTTP client for the Cretli REST API.
 *
 * Used by out-of-process tooling (scripts/chat-cli.js, scripts/cretli-mcp.js)
 * so chat management always goes through the running server API instead of
 * touching data/ files directly (the server keeps state in memory and would
 * overwrite external edits).
 */

import { INITIATIVE_OPS } from './initiatives/initiative-ops.js';
import http from 'node:http';
import https from 'node:https';
import { decodeMcpToolName, ANDROID_INSTALL_TIMEOUT_MS, MCP_ANDROID_TEST_TOOL_NAMES } from './mcp/mcp-tool-names.js';
import { BUILTIN_CRETILI_SERVER_ID, toMcpRuntimeName } from './mcp/mcp-config.js';

const DEFAULT_BASE_URL = 'https://127.0.0.1:3011';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MUTATION_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/** HTTP failure with the server-provided error message when available. */
export class CretliApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.name = 'CretliApiError';
    this.status = status;
    /** @type {string} */
    this.code = '';
    /** @type {string} */
    this.reason = '';
    /** @type {Record<string, unknown>|null} */
    this.body = null;
  }
}

/** HTTP statuses that may carry a structured workspace-watcher denial body. */
const WATCHER_SOFT_DENIAL_STATUSES = new Set([403, 404]);

/**
 * Per-call budget for the bridge `delegation_verify` tool (the global API
 * timeout stays 30 s). Measured on this repo, three runs each: full catalog
 * 27.944 / 27.718 / 27.804 s; single id 0.213 / 0.211 / 0.215 s.
 * Max 27.944 s x 2, rounded up to a multiple of 30 s
 * = 60 s. It is a ceiling, not a guarantee: some harness MCP clients cap tool
 * calls near 60 s, so the skill's recovery path (delegation_show verify_running)
 * still applies.
 */
export const BRIDGE_VERIFY_TIMEOUT_MS = 60000;
export const BRIDGE_BROWSER_NAVIGATION_TIMEOUT_MS = 55000;

/** @param {unknown} err */
function isRequestTimeoutError(err) {
  return /request timed out/i.test(String(/** @type {any} */ (err)?.message || ''));
}

/**
 * A full verify catalog can outlast the bridge budget. The run keeps going on
 * the server and a repeated call joins it, so the timeout is a "still running"
 * answer with the next step, not a failure.
 *
 * @param {Record<string, any> | undefined} args
 */
export function bridgeVerifyStillRunningResult(args) {
  const id = String(args?.delegation_id || '').trim();
  const text = `review_verify=running delegation_id=${id || '-'}: the verify run outlasted the ${Math.round(BRIDGE_VERIFY_TIMEOUT_MS / 1000)} s bridge budget and continues on the server. Call delegation_verify again with the same arguments (it joins the running verify) or poll delegation_show (verify_running / review_verify). Nothing was recorded as failed.`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: { delegation_id: id, verify_result: { status: 'running', source: 'delegation_verify' } },
    isError: false,
  };
}
/** Consent wait plus extension startup and one upstream action. */
export const BRIDGE_CHROME_TIMEOUT_MS = 90_000;
/** Bridge HTTP budget for `delegation_wait`: above its 55 s extended maximum. */
export const BRIDGE_WAIT_TIMEOUT_MS = 60000;
/** `android_install`: the tool's own adb timeout plus a margin for policy checks and the reply. */
export const BRIDGE_ANDROID_INSTALL_TIMEOUT_MS = ANDROID_INSTALL_TIMEOUT_MS + 30_000;
/** `android_test_run`: up to 25 s consent wait plus run start. */
export const BRIDGE_ANDROID_TEST_RUN_TIMEOUT_MS = 60_000;

/**
 * True for the builtin server's `delegation_verify`, decoded exactly like the
 * /api/mcp/bridge/call route (never re-encoded). A harness-wrapped name
 * (`mcp__cretli_bridge__...`) decodes to another runtime and stays at 30 s;
 * the harness must strip that outer prefix before calling the stdio client.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isBridgeVerifyToolName(name) {
  const encoded = String(name || '').trim();
  const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
  return Boolean(decoded)
    && decoded.runtimeName === toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)
    && decoded.toolName === 'delegation_verify';
}

/** True for the builtin server's `delegation_wait` (same decoding as the verify check). */
export function isBridgeWaitToolName(name) {
  const encoded = String(name || '').trim();
  const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
  return Boolean(decoded)
    && decoded.runtimeName === toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)
    && decoded.toolName === 'delegation_wait';
}

export function isBridgeBrowserNavigationToolName(name) {
  const encoded = String(name || '').trim();
  const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
  return Boolean(decoded)
    && decoded.runtimeName === toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)
    && (decoded.toolName === 'browser_open' || decoded.toolName === 'browser_navigate');
}

export function isBridgeChromeToolName(name) {
  const encoded = String(name || '').trim();
  const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
  return Boolean(decoded)
    && decoded.runtimeName === toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)
    && (decoded.toolName === 'chrome_tools' || decoded.toolName === 'chrome_call');
}

/**
 * Bridge HTTP budget for long-running builtin Android tools, or 0 for the
 * default. Same decoding as the other per-tool checks.
 *
 * @param {unknown} name
 * @returns {number}
 */
export function bridgeAndroidToolTimeoutMs(name) {
  const encoded = String(name || '').trim();
  const decoded = decodeMcpToolName(encoded.startsWith('mcp__') ? encoded : `mcp__${encoded}`);
  if (!decoded || decoded.runtimeName !== toMcpRuntimeName(BUILTIN_CRETILI_SERVER_ID)) return 0;
  if (decoded.toolName === 'android_install') return BRIDGE_ANDROID_INSTALL_TIMEOUT_MS;
  if (decoded.toolName === MCP_ANDROID_TEST_TOOL_NAMES.run) return BRIDGE_ANDROID_TEST_RUN_TIMEOUT_MS;
  return 0;
}

/**
 * @param {string} baseUrl
 * @returns {boolean} true when the target host is local (self-signed cert is
 *   the default there, so TLS verification is relaxed unless disabled).
 */
export function isLoopbackUrl(baseUrl) {
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

/**
 * @param {string[]} setCookieValues
 * @returns {string} cookie header value with name=value pairs
 */
function joinSessionCookies(setCookieValues) {
  const pairs = [];
  for (const value of setCookieValues || []) {
    const pair = String(value).split(';')[0].trim();
    if (pair) pairs.push(pair);
  }
  return pairs.join('; ');
}

export class CretliApiClient {
  /**
   * @param {{ baseUrl?: string, password?: string, insecureTls?: boolean, bearerToken?: string }} options
   */
  constructor({ baseUrl, password, insecureTls, bearerToken } = {}) {
    this.baseUrl = String(baseUrl || process.env.CRETLI_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.password = String(password ?? '');
    this.bearerToken = String(bearerToken || process.env.CRETLI_MCP_TOKEN || '').trim();
    this.insecureTls = insecureTls === true || isLoopbackUrl(this.baseUrl);
    /** @type {string} */
    this.sessionCookie = '';
    /** @type {string} */
    this.csrfToken = '';
  }

  /**
   * @param {string} method
   * @param {string} pathname
   * @param {{ query?: Record<string, string|number|undefined>, body?: unknown, timeoutMs?: number }} [options]
   * @returns {Promise<{ status: number, json: any, headers: http.IncomingHttpHeaders }>}
   */
  #request(method, pathname, options = {}) {
    const url = new URL(pathname, this.baseUrl);
    for (const [key, value] of Object.entries(options.query || {})) {
      if (value !== undefined && value !== null && value !== '') {
        url.searchParams.set(key, String(value));
      }
    }
    const transport = url.protocol === 'http:' ? http : https;
    const headers = { Accept: 'application/json', 'x-cretli-agent': '1' };
    if (this.bearerToken) headers.Authorization = `Bearer ${this.bearerToken}`;
    if (this.sessionCookie) headers.Cookie = this.sessionCookie;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (MUTATION_METHODS.has(method) && this.csrfToken) {
      headers['x-cretli-csrf'] = this.csrfToken;
    }
    return new Promise((resolve, reject) => {
      const req = transport.request(
        url,
        {
          method,
          headers,
          rejectUnauthorized: !this.insecureTls,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch (_) {
              json = null;
            }
            resolve({ status: res.statusCode || 0, json, headers: res.headers });
          });
        },
      );
      req.on('error', reject);
      req.setTimeout(options.timeoutMs || 30000, () => req.destroy(new Error('Cretli API request timed out')));
      if (options.body !== undefined) req.write(JSON.stringify(options.body));
      req.end();
    });
  }

  /**
   * @param {string} method
   * @param {string} pathname
   * @param {{ query?: Record<string, string|number|undefined>, body?: unknown }} [options]
   */
  async #authorizedRequest(method, pathname, options = {}, { allowSoftDenial = false } = {}) {
    if (!this.bearerToken && !this.sessionCookie) await this.login();
    let res = await this.#request(method, pathname, options);
    if (res.status === 401 && !this.bearerToken) {
      this.sessionCookie = '';
      this.csrfToken = '';
      await this.login();
      res = await this.#request(method, pathname, options);
    }
    if (res.status >= 400) {
      if (
        allowSoftDenial
        && WATCHER_SOFT_DENIAL_STATUSES.has(res.status)
        && res.json
        && res.json.ok === false
        && typeof res.json.reason === 'string'
        && res.json.reason
      ) {
        return res;
      }
      const err = new CretliApiError(
        String(res.json?.error || `Cretli API ${method} ${pathname} failed (HTTP ${res.status})`),
        res.status,
      );
      err.code = String(res.json?.code || '');
      err.reason = String(res.json?.reason || '');
      err.body = res.json;
      throw err;
    }
    return res;
  }

  async login() {
    const res = await this.#request('POST', '/api/login', { body: { password: this.password } });
    if (res.status !== 200 || !res.json?.ok) {
      throw new CretliApiError(
        String(res.json?.error || `Login failed (HTTP ${res.status})`),
        res.status,
      );
    }
    this.sessionCookie = joinSessionCookies(res.headers['set-cookie']);
    this.csrfToken = String(res.json.csrfToken || '');
    return true;
  }

  async authStatus() {
    const res = await this.#request('GET', '/api/auth-status');
    return res.json;
  }

  /** @param {{ workspaceFolder?: string, chatId?: string }} [opts] */
  async listReviewLessons({ workspaceFolder, chatId } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/review-lessons', { query: { workspaceFolder, chatId } });
    return res.json.lessons || [];
  }

  /** @param {{ workspaceFolder?: string, chatId?: string, lesson?: Record<string, unknown> }} [opts] */
  async addReviewLesson({ workspaceFolder, chatId, lesson } = {}) {
    const res = await this.#authorizedRequest('POST', '/api/review-lessons', { body: { ...lesson, workspaceFolder, chatId } });
    return res.json.lesson;
  }

  /** @param {{ workspaceFolder?: string, chatId?: string, options?: Record<string, unknown> }} [opts] */
  async distillReviewLessons({ workspaceFolder, chatId, options } = {}) {
    const res = await this.#authorizedRequest('POST', '/api/review-lessons/distill', { body: { ...options, workspaceFolder, chatId } });
    return res.json;
  }

  /** @param {{ workspaceFolder?: string, chatId?: string, id?: string, patch?: Record<string, unknown>, expectedRevision?: string }} [opts] */
  async updateReviewLesson({ workspaceFolder, chatId, id, patch, expectedRevision } = {}) {
    const res = await this.#authorizedRequest('PATCH', `/api/review-lessons/${encodeURIComponent(id)}`, { body: { workspaceFolder, chatId, patch, expectedRevision } });
    return res.json.lesson;
  }

  /** @param {{ workspaceFolder?: string, chatId?: string, id?: string }} [opts] */
  async proposeLessonCheck({ workspaceFolder, chatId, id } = {}) {
    const res = await this.#authorizedRequest('POST', `/api/review-lessons/${encodeURIComponent(id)}/propose-check`, { body: { workspaceFolder, chatId } });
    return res.json;
  }

  /** @param {{ workspaceFolder?: string, chatId?: string, id?: string }} [opts] */
  async deleteReviewLesson({ workspaceFolder, chatId, id } = {}) {
    const res = await this.#authorizedRequest('DELETE', `/api/review-lessons/${encodeURIComponent(id)}`, { body: { workspaceFolder, chatId } });
    return res.json;
  }

  /** @returns {Promise<Array<object>>} */
  /** @param {{ includeArchived?: boolean }} [opts] */
  async listChats({ includeArchived } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/chats', {
      query: { includeArchived: includeArchived ? '1' : undefined },
    });
    return Array.isArray(res.json?.chats) ? res.json.chats : [];
  }

  /**
   * chat_find through GET /api/chats/search; the server applies the same scope rules as the in-process client.
   *
   * @param {{ params: Record<string, any>, workspaceFolder?: string, workspaceFile?: string, excludeChatId?: string }} request
   */
  async findChats({ params, workspaceFolder, workspaceFile, excludeChatId } = /** @type {any} */ ({})) {
    const p = params || {};
    const list = (v) => (Array.isArray(v) && v.length ? v.join(',') : undefined);
    const res = await this.#authorizedRequest('GET', '/api/chats/search', {
      query: {
        q: p.query || undefined,
        groups: p.groups ? JSON.stringify(p.groups) : undefined,
        scope: p.scope,
        workspace: p.workspace || undefined,
        workspaceFolder: workspaceFolder || undefined,
        workspaceFile: workspaceFile || undefined,
        archived: p.archived,
        harness: list(p.harness),
        roles: list(p.roles),
        since: p.since || undefined,
        until: p.until || undefined,
        collapse: p.collapse === false ? '0' : undefined,
        excludeChatId: p.excludeSelf !== false && excludeChatId ? excludeChatId : undefined,
        limit: p.limit,
        cursor: p.cursor || undefined,
      },
    });
    const body = res.json || {};
    return {
      items: Array.isArray(body.items) ? body.items : [], next_cursor: body.next_cursor ?? null, total: Number(body.total) || 0,
      page: body.page ?? null, query: body.query ?? null, took_ms: body.took_ms ?? null, index_status: body.index_status,
    };
  }

  /** @param {{ chatId?: string, workspaceFolder?: string, workspaceFile?: string, skipWorkspace?: boolean }} [opts] */
  async getChat({ chatId, workspaceFolder, workspaceFile, skipWorkspace } = {}) {
    const chats = await this.listChats({ includeArchived: true });
    const chat = chats.find((row) => row.id === chatId) || null;
    if (!chat) return null;
    if (skipWorkspace === true) return chat;
    const folder = String(workspaceFolder || '').trim();
    if (!folder) return chat;
    // Lazy: tool-context pulls in the storage layer, which the stdio bridge
    // (a thin HTTP proxy) must not load at startup.
    const { isChatInWorkspace } = await import('./mcp/builtin/tool-context.js');
    if (!isChatInWorkspace(chat, folder, workspaceFile)) {
      const err = new CretliApiError(`This chat is outside the current workspace (chat folder: ${String(chat.workspaceFolder || '(none)')}; session folder: ${folder || '(none)'}).`, 403);
      err.code = 'OUT_OF_SCOPE';
      throw err;
    }
    return chat;
  }

  /**
   * @param {string} chatId
   * @param {{ tail?: number, before?: number, since?: number, limit?: number, seq?: number }} [options]
   */
  async getChatHistory(chatId, options = {}) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/history`, {
      query: {
        tail: options.tail,
        before: options.before,
        since: options.since,
        limit: options.limit,
        seq: options.seq,
      },
    });
    return res.json;
  }

  /**
   * @param {string} chatId
   * @param {Record<string, unknown>} patch
   */
  async patchChat(chatId, patch) {
    const res = await this.#authorizedRequest('PATCH', `/api/chats/${encodeURIComponent(chatId)}`, {
      body: patch,
    });
    return res.json?.chat || null;
  }

  async archiveChat(chatId, archived = true) {
    return this.patchChat(chatId, { archived: archived === true });
  }

  /** @param {string} chatId */
  async getChatTitleHistory(chatId) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/title-history`);
    return Array.isArray(res.json?.history) ? res.json.history : [];
  }

  async renameChat(chatId, title) {
    return this.patchChat(chatId, { title: String(title || '').trim() });
  }

  /**
   * Nests a chat under `parentChatId`, or moves it to the top level when empty.
   *
   * @param {string} chatId
   * @param {string} [parentChatId]
   */
  async moveChat(chatId, parentChatId = '') {
    return this.patchChat(chatId, { forkParentChatId: String(parentChatId || '').trim() || null });
  }

  /** @param {string} chatId @param {string} title */
  async setAgentTitle(chatId, title) {
    const res = await this.#authorizedRequest('POST', `/api/chats/${encodeURIComponent(chatId)}/agent-title`, {
      body: { title: String(title || '') },
    });
    return res.json;
  }

  async deleteChat(chatId) {
    const res = await this.#authorizedRequest('DELETE', `/api/chats/${encodeURIComponent(chatId)}`);
    return res.json;
  }

  async listMcpIntegrations() {
    const res = await this.#authorizedRequest('GET', '/api/mcp/servers');
    return Array.isArray(res.json?.servers) ? res.json.servers : [];
  }

  /** @param {{ server?: string }} [options] */
  async refreshMcpTools({ server = '' } = {}) {
    const wanted = String(server || '').trim().toLowerCase();
    const rows = (await this.listMcpIntegrations())
      .filter((row) => row.enabled !== false && row.kind !== 'builtin-cretli')
      .filter((row) => !wanted || [row.id, row.name, row.runtimeName].some((key) => String(key || '').toLowerCase() === wanted));
    const results = [];
    for (const row of rows) {
      const res = await this.#authorizedRequest('POST', `/api/mcp/servers/${encodeURIComponent(row.id)}/refresh`);
      results.push({
        ok: res.json?.ok === true,
        serverId: row.id,
        name: row.name,
        tools: Number(res.json?.tools?.length ?? res.json?.tools) || 0,
        changed: res.json?.changed === true,
        error: String(res.json?.error || ''),
      });
    }
    return results;
  }

  async getMcpStatus(query = {}) {
    const res = await this.#authorizedRequest('GET', '/api/mcp/status', { query });
    return Array.isArray(res.json?.statuses) ? res.json.statuses : [];
  }

  async getMcpBridgeTools() {
    const res = await this.#authorizedRequest('GET', '/api/mcp/bridge/tools');
    return res.json;
  }

  async callMcpBridgeTool(name, args) {
    let res;
    try {
      res = await this.#authorizedRequest('POST', '/api/mcp/bridge/call', {
        body: { name, arguments: args || {} },
        ...(isBridgeVerifyToolName(name) ? { timeoutMs: BRIDGE_VERIFY_TIMEOUT_MS }
          : isBridgeWaitToolName(name) ? { timeoutMs: BRIDGE_WAIT_TIMEOUT_MS }
          : isBridgeChromeToolName(name) ? { timeoutMs: BRIDGE_CHROME_TIMEOUT_MS }
          : isBridgeBrowserNavigationToolName(name) ? { timeoutMs: BRIDGE_BROWSER_NAVIGATION_TIMEOUT_MS }
          : bridgeAndroidToolTimeoutMs(name) ? { timeoutMs: bridgeAndroidToolTimeoutMs(name) } : {}),
      });
    } catch (err) {
      if (isBridgeVerifyToolName(name) && isRequestTimeoutError(err)) return bridgeVerifyStillRunningResult(args);
      throw err;
    }
    return res.json;
  }

  /** @param {{ workspaceFolder?: string }} [opts] */
  async listTodos({ workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/todos', {
      query: { workspaceFolder },
    });
    return Array.isArray(res.json?.items) ? res.json.items : [];
  }

  /** @param {{ workspaceFolder?: string, todoId?: string }} [opts] */
  async getTodo({ workspaceFolder, todoId } = {}) {
    if (!todoId) return null;
    // Point read (GET /api/todos/:id): never downloads the whole workspace list.
    try {
      const res = await this.#authorizedRequest('GET', `/api/todos/${encodeURIComponent(todoId)}`, { query: { workspaceFolder } });
      return res.json?.item?.id === todoId ? res.json.item : null;
    } catch (err) {
      if (/** @type {any} */ (err)?.status === 404) return null;
      throw err;
    }
  }

  /** @param {{ workspaceFolder?: string, title?: string, body?: string, status?: string, deferredUntil?: string | null, deferredReason?: string, idempotencyKey?: string, priority?: string, parentId?: string, siblingIndex?: number, assignee?: Record<string, unknown>, runMode?: string, nonBlocking?: boolean, executionMode?: string, track?: string, planning?: string, checking?: string, planner?: string, preset?: string, reviewerPair?: Record<string, unknown>, orchestratorChatId?: string, sourceTodoId?: string, createdByChatId?: string, sourceHarness?: string }} [opts] */
  async createTodo({ workspaceFolder, title, body, status, priority, deferredUntil, deferredReason, idempotencyKey, parentId, siblingIndex, assignee, runMode, nonBlocking, executionMode, track, planning, checking, planner, preset, reviewerPair, orchestratorChatId, sourceTodoId, createdByChatId, sourceHarness } = {}) {
    const res = await this.#authorizedRequest('POST', '/api/todos', {
      body: {
        workspaceFolder,
        title,
        body,
        status,
        priority,
        deferredUntil,
        deferredReason,
        idempotencyKey,
        parentId,
        siblingIndex,
        assignee,
        runMode,
        nonBlocking,
        executionMode,
        track,
        planning,
        checking,
        planner,
        preset,
        reviewerPair,
        orchestratorChatId,
        sourceTodoId,
        createdByChatId,
        sourceHarness,
        strictStatus: true,
      },
    });
    return res.json;
  }

  /** @param {{ workspaceFolder?: string, todoId?: string, expectedUpdatedAt?: string, title?: string, body?: string, status?: string, priority?: string, deferredUntil?: string | null, deferredReason?: string, parentId?: string, siblingIndex?: number, assignee?: Record<string, unknown>, runMode?: string, nonBlocking?: boolean, executionMode?: string, track?: string, planning?: string, checking?: string, planner?: string, preset?: string, reviewerPair?: Record<string, unknown>, orchestratorChatId?: string, sourceTodoId?: string, linkedChatId?: string, appendChangelog?: boolean, plan?: Record<string, unknown> }} [opts] */
  async updateTodo({ workspaceFolder, todoId, expectedUpdatedAt, title, body, status, priority, deferredUntil, deferredReason, parentId, siblingIndex, assignee, runMode, nonBlocking, executionMode, track, planning, checking, planner, preset, reviewerPair, orchestratorChatId, sourceTodoId, linkedChatId, appendChangelog, plan } = {}) {
    const res = await this.#authorizedRequest('PATCH', `/api/todos/${encodeURIComponent(todoId)}`, {
      body: {
        workspaceFolder,
        title,
        body,
        status,
        priority,
        deferredUntil,
        deferredReason,
        parentId,
        siblingIndex,
        assignee,
        runMode,
        nonBlocking,
        executionMode,
        track,
        planning,
        checking,
        planner,
        preset,
        reviewerPair,
        orchestratorChatId,
        sourceTodoId,
        linkedChatId,
        appendChangelog,
        plan,
        expectedUpdatedAt,
        strictStatus: true,
      },
    });
    const items = Array.isArray(res.json?.items) ? res.json.items : [];
    return items.find((row) => row.id === todoId) || res.json?.item || null;
  }

  /**
   * Adds base64 images to a todo over REST. A local `path` is only accepted by the in-process
   * client, where the server can check it against the caller's workspace.
   *
   * @param {{ workspaceFolder?: string, todoId?: string, attachments?: Array<{ base64?: string, path?: string, filename?: string }>, expectedUpdatedAt?: string }} [opts]
   */
  async addTodoAttachments({ workspaceFolder, todoId, attachments, expectedUpdatedAt } = {}) {
    const list = Array.isArray(attachments) ? attachments : [];
    if (list.some((entry) => entry && entry.path)) {
      throw Object.assign(new Error('attachments_add.path is not supported over the remote API; send base64'), { code: 'VALIDATION' });
    }
    const res = await this.#authorizedRequest('POST', `/api/todos/${encodeURIComponent(String(todoId || ''))}/attachments`, {
      body: { workspaceFolder, expectedUpdatedAt, attachments: list.map((entry) => ({ base64: entry?.base64, filename: entry?.filename })) },
    });
    return { item: { id: todoId, updatedAt: res.json?.updatedAt, attachments: res.json?.attachments || [] }, added: (res.json?.added || []).map((/** @type {any} */ row) => row.id) };
  }

  /** @param {{ workspaceFolder?: string, todoId?: string, ids?: string[], expectedUpdatedAt?: string }} [opts] */
  async removeTodoAttachments({ workspaceFolder, todoId, ids, expectedUpdatedAt } = {}) {
    /** @type {any} */
    let last = null;
    let expected = expectedUpdatedAt;
    for (const id of Array.isArray(ids) ? ids : []) {
      const res = await this.#authorizedRequest('DELETE', `/api/todos/${encodeURIComponent(String(todoId || ''))}/attachments/${encodeURIComponent(String(id))}`, {
        query: { workspaceFolder, ...(expected ? { expectedUpdatedAt: expected } : {}) },
      });
      last = res.json;
      expected = res.json?.updatedAt || '';
    }
    return { item: { id: todoId, updatedAt: last?.updatedAt, attachments: last?.attachments || [] }, removed: Array.isArray(ids) ? ids : [] };
  }

  /** @param {{ chatId?: string, workspaceFolder?: string }} [opts] */
  async getChatPlan({ chatId, workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/plan`, {
      query: { workspaceFolder },
    });
    return res.json?.plan || res.json;
  }

  /** @param {{ chatId?: string, workspaceFolder?: string }} [opts] */
  async listDelegations({ chatId, workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/delegations`, {
      query: { workspaceFolder },
    });
    return Array.isArray(res.json?.delegations) ? res.json.delegations : [];
  }

  /**
   * Read-only delegation tree seen from `chatId`. The server scopes the view to
   * that chat (root: all descendants; child: own subtree + ancestors).
   * @param {{ chatId?: string, workspaceFolder?: string, workspaceFile?: string, rootDelegationId?: string, status?: string, cursor?: string, limit?: number }} [opts]
   */
  async getDelegationTree({ chatId, workspaceFolder, workspaceFile, rootDelegationId, status, cursor, limit } = {}) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/delegation-tree`, {
      query: { workspaceFolder, workspaceFile, rootDelegationId, status, cursor, limit },
    });
    return res.json?.tree || null;
  }

  /** @param {{ todoId?: string, workspaceFolder?: string, coordinatorChatId?: string, cooperationMode?: string }} [opts] */
  async ensurePlanReviewerSession({ todoId, workspaceFolder, coordinatorChatId, cooperationMode } = {}) {
    const res = await this.#authorizedRequest('POST', `/api/todos/${encodeURIComponent(todoId)}/plan-reviewer-session`, {
      body: { workspaceFolder, coordinatorChatId, cooperationMode, reuseCurrentRevision: true },
    });
    return res.json;
  }

  async keepAlive(payload = {}) {
    const res = await this.#authorizedRequest('POST', '/api/usage/keep-alive', { body: payload });
    return res.json;
  }

  /** @param {{ delegationId?: string, workspaceFolder?: string }} [opts] */
  async getDelegation({ delegationId, workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', `/api/delegations/${encodeURIComponent(delegationId)}`, {
      query: { workspaceFolder },
    });
    return res.json?.delegation || null;
  }

    /** @param {Record<string, any>} [params] */
    async startDelegation({
      chatId,
      workspaceFolder,
      planRevision,
      harness,
      model,
      extraInstructions,
      selectedSkillIds,
      selected_skill_ids,
      pickReason,
      pickId,
      pick_id,
      manualSource,
      manual_source,
      pickFallbackFrom,
      pick_fallback_from,
      continuationOf,
      continuation_of,
      idempotencyKey,
      sourceKind,
      historySeq,
      contentHash,
      taskText,
      executionMode,
      assignment,
      reviewSubject,
      review_subject,
      requestedRole,
      requested_role,
      leafId,
      leaf_id,
      todoId,
      todo_id,
      resumeRounds,
      resume_rounds,
      maxRounds,
      max_rounds,
      returnWhenStarting,
      allowFlashReview,
      allowHighInfra,
      allowPremium,
      allowChildDelegations,
      allowVerifyFailedReview,
      allow_verify_failed_review,
      allow_recheck,
      allowRecheck,
      deadlineAt,
      deadline_at,
      planReviewerSessionId,
      plan_reviewer_session_id,
      planReviewerPhase,
      plan_reviewer_phase,
      planReviewerSlot,
      plan_reviewer_slot,
      resumeSessionOf,
      resume_session_of,
      exchangeOfDelegationId,
      exchange_of_delegation_id,
      originDelegationId,
      origin_delegation_id,
    } = {}) {
      const resolvedLeafId = leafId ?? leaf_id ?? todoId ?? todo_id;
      const resolvedResumeRounds = resumeRounds ?? resume_rounds;
      const resolvedMaxRounds = maxRounds ?? max_rounds;
      const res = await this.#authorizedRequest('POST', `/api/chats/${encodeURIComponent(chatId)}/delegations`, {
        body: {
          workspaceFolder,
          planRevision,
          executor: { transport: harness, model },
          extraInstructions,
          selectedSkillIds: selectedSkillIds ?? selected_skill_ids,
          pickReason,
          pickId: pickId ?? pick_id,
          manualSource: manualSource ?? manual_source,
          pickFallbackFrom: pickFallbackFrom ?? pick_fallback_from,
          continuationOf: continuationOf ?? continuation_of,
          idempotencyKey,
          sourceKind,
          historySeq,
          contentHash,
          taskText,
          executionMode,
          assignment,
          reviewSubject: reviewSubject ?? review_subject,
          requestedRole: requestedRole ?? requested_role,
          leafId: resolvedLeafId,
          resumeRounds: resolvedResumeRounds,
          maxRounds: resolvedMaxRounds,
          returnWhenStarting,
          allowFlashReview,
          allowHighInfra,
          allowPremium,
          allowChildDelegations,
          allowVerifyFailedReview: allowVerifyFailedReview === true || allow_verify_failed_review === true,
          allowRecheck: allowRecheck === true || allow_recheck === true,
          deadlineAt: deadlineAt ?? deadline_at,
          planReviewerSessionId: planReviewerSessionId ?? plan_reviewer_session_id,
          planReviewerPhase: planReviewerPhase ?? plan_reviewer_phase,
          planReviewerSlot: planReviewerSlot ?? plan_reviewer_slot,
          resumeSessionOf: resumeSessionOf ?? resume_session_of,
          exchangeOfDelegationId: exchangeOfDelegationId
            ?? exchange_of_delegation_id
            ?? originDelegationId
            ?? origin_delegation_id,
        },
      });
      return res.json;
    }

    /** @param {{ chatId?: string, workspaceFolder?: string, body?: string, historySeq?: number, contentHash?: string, idempotencyKey?: string, delegationId?: string, replyKind?: string, verdict?: string, attemptId?: string, runId?: string, taskOutcome?: string }} [opts] */
    async replyDelegation({ chatId, workspaceFolder, body, historySeq, contentHash, idempotencyKey, delegationId, replyKind, verdict, attemptId, runId, taskOutcome } = {}) {
      const res = await this.#authorizedRequest('POST', `/api/chats/${encodeURIComponent(chatId)}/mailbox/reply`, {
        body: {
          workspaceFolder,
          body,
          historySeq,
          contentHash,
          idempotencyKey,
          delegationId,
          replyKind,
          verdict,
          attemptId,
          runId,
          taskOutcome,
        },
      });
      return res.json;
    }

    /** @param {{ chatId?: string, workspaceFolder?: string }} [opts] */
    async listMailbox({ chatId, workspaceFolder } = {}) {
      const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/mailbox`, {
        query: { workspaceFolder },
      });
      return Array.isArray(res.json?.messages) ? res.json.messages : [];
    }

  /** @param {{ delegationId?: string, workspaceFolder?: string, tree?: boolean, chatId?: string }} [opts] */
  async cancelDelegation({ delegationId, workspaceFolder, tree, chatId } = {}) {
    const res = await this.#authorizedRequest('POST', `/api/delegations/${encodeURIComponent(delegationId)}/cancel`, {
      body: tree === true ? { workspaceFolder, tree: true, chatId } : { workspaceFolder, chatId },
    });
    return res.json;
  }

  /**
   * Parent-channel rating for the MCP `delegation_rate` tool. Chat-scoped like
   * `updateDelegationWorkflow`; the server fixes `rater=parent` from the route.
   *
   * @param {{ chatId?: string, delegationId?: string, workspaceFolder?: string,
   *   score?: unknown, tags?: unknown, note?: unknown }} [input]
   */
  async rateDelegation({ chatId, delegationId, workspaceFolder, score, tags, note } = {}) {
    const res = await this.#authorizedRequest(
      'POST',
      `/api/chats/${encodeURIComponent(chatId)}/delegation-rate`,
      {
        body: {
          workspaceFolder,
          delegationId,
          score,
          tags,
          note,
        },
      },
    );
    return res.json;
  }

  /**
   * Parent-channel acknowledgement for the MCP `delegation_ack` tool. Chat-scoped
   * like `delegation-rate`: the calling session must be the job parent, so the
   * route fixes the parent channel and rejects a child chat.
   *
   * @param {{ chatId?: string, delegationId?: string, workspaceFolder?: string,
   *   reason?: unknown }} [input]
   */
  async acknowledgeDelegation({ chatId, delegationId, workspaceFolder, reason } = {}) {
    const res = await this.#authorizedRequest(
      'POST',
      `/api/chats/${encodeURIComponent(chatId)}/delegation-ack`,
      {
        body: {
          workspaceFolder,
          delegationId,
          reason,
        },
      },
    );
    return res.json;
  }

  /** Transfer orchestration of a todo subtree to `chatId` (MCP `todo_takeover`). */
  /** @param {{ chatId?: string, workspaceFolder?: string, todoId?: string, idempotencyKey?: string, reason?: string, forceUnavailable?: boolean, scope?: string }} [opts] */
  async orchestrationTakeover({ chatId, workspaceFolder, todoId, idempotencyKey, reason, forceUnavailable, scope } = {}) {
    const res = await this.#authorizedRequest(
      'POST',
      `/api/chats/${encodeURIComponent(chatId)}/orchestration-takeover`,
      { body: { workspaceFolder, todoId, idempotencyKey, reason, forceUnavailable, scope } },
    );
    return res.json;
  }

  /** @param {{ chatId?: string, workspaceFolder?: string, leafId?: string }} [opts] */
  async getDelegationWorkflow({ chatId, workspaceFolder, leafId } = {}) {
    const res = await this.#authorizedRequest('GET', `/api/chats/${encodeURIComponent(chatId)}/delegation-workflow`, {
      query: { workspaceFolder, leafId },
    });
    return res.json?.workflow || null;
  }

  /**
   * @param {{ chatId?: string, workspaceFolder?: string, role?: string, round?: number, maxRounds?: number,
   *   lastImplementer?: string, lastModel?: string, lastReviewer?: string, findingsText?: string,
   *   findingsHash?: string, lastVerdict?: string, reportText?: string, fanoutVerdicts?: string[],
   *   stopReason?: string, clearStop?: boolean, deadlineAt?: string, budgetTokens?: number,
   *   budgetCostUsd?: number, treeBudgetTokens?: number, treeBudgetCostUsd?: number,
   *   materialRevision?: string, idempotencyKey?: string, leafId?: string, resumeRounds?: boolean,
   *   rejectedFindings?: unknown[] }} [opts]
   */
  async updateDelegationWorkflow({
    chatId,
    workspaceFolder,
    role,
    round,
    maxRounds,
    lastImplementer,
    lastModel,
    lastReviewer,
    findingsText,
    findingsHash,
    lastVerdict,
    reportText,
    fanoutVerdicts,
      stopReason,
      clearStop,
      deadlineAt,
      budgetTokens,
      budgetCostUsd,
      treeBudgetTokens,
      treeBudgetCostUsd,
      materialRevision,
      idempotencyKey,
      leafId,
      resumeRounds,
      rejectedFindings,
    } = {}) {
    const res = await this.#authorizedRequest('POST', `/api/chats/${encodeURIComponent(chatId)}/delegation-workflow`, {
      body: {
        workspaceFolder,
        leafId,
        resumeRounds,
        role,
        round,
        maxRounds,
        lastImplementer,
        lastModel,
        lastReviewer,
        findingsText,
        findingsHash,
        lastVerdict,
        reportText,
        fanoutVerdicts,
        stopReason,
        clearStop,
        deadlineAt,
        budgetTokens,
        budgetCostUsd,
        treeBudgetTokens,
        treeBudgetCostUsd,
        materialRevision,
        idempotencyKey,
        rejectedFindings,
      },
    });
    return res.json;
  }

  /** @param {{ workspaceFolder?: string, workspaceFile?: string }} [opts] */
  async listWorkspaceTasks({ workspaceFolder, workspaceFile } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/tasks', {
      query: { workspaceFolder, workspaceFile },
    });
    return { tasks: Array.isArray(res.json?.tasks) ? res.json.tasks : [] };
  }

  /** @param {{ workspaceFolder?: string }} [opts] */
  async listTaskRuns({ workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/task-runs', {
      query: { workspaceFolder },
    });
    return Array.isArray(res.json?.runs) ? res.json.runs : [];
  }

  /** @param {{ workspaceFolder?: string }} [opts] */
  async listWorkspaceAgents({ workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/agents', {
      query: { workspaceFolder },
    });
    return { agents: Array.isArray(res.json?.agents) ? res.json.agents : [] };
  }

  async listHarnessCatalog() {
    const res = await this.#authorizedRequest('GET', '/api/harness-catalog/harnesses');
    return Array.isArray(res.json?.items) ? res.json.items : [];
  }

  /** @param {{ harness?: string, query?: string, enabledOnly?: boolean, workspaceFolder?: string, role?: string }} [opts] */
  async listHarnessModels({ harness, query, enabledOnly, workspaceFolder, role } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/harness-catalog/models', {
      query: {
        harness,
        query,
        enabled_only: enabledOnly === true ? '1' : undefined,
        workspaceFolder,
        role,
      },
    });
    return {
      items: Array.isArray(res.json?.items) ? res.json.items : [],
      source: res.json?.source || 'remote',
      warning: res.json?.warning || '',
      favorites_configured: res.json?.favorites_configured === true,
    };
  }

  /** @param {{ workspaceFolder?: string }} [opts] */
  async workspaceWatcherShow({ workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/workspace-watcher', {
      query: { workspaceFolder },
    });
    return res.json;
  }

  /**
   * Latest stored Watcher decision (no recomputation) plus the watcher mode.
   *
   * @param {{ workspaceFolder?: string }} [opts]
   */
  async workspaceWatcherLastDecision({ workspaceFolder } = {}) {
    const res = await this.#authorizedRequest('GET', '/api/workspace-watcher/decisions', {
      query: { workspaceFolder, limit: 1 },
    });
    const json = res.json || {};
    return {
      mode: String(json.mode || 'off'),
      enabled: json.enabled !== false,
      decision: Array.isArray(json.decisions) ? json.decisions.at(-1) || null : null,
    };
  }

  async decisionRequest(input = {}) {
    return (await this.#authorizedRequest('POST', '/api/decisions/request', { body: input })).json;
  }

  /**
   * Read-only card lookup scoped to the workspace (the decision widget). The read route answers 404 for a
   * missing card or one from another workspace; that maps to `OUT_OF_SCOPE` like the in-process client.
   * @param {{ decisionId?: string, workspaceFolder?: string }} [input]
   */
  async decisionReadInWorkspace({ decisionId, workspaceFolder } = {}) {
    const id = String(decisionId || '').trim();
    const outOfScope = () => Object.assign(new Error('Decision outside calling workspace'), { code: 'OUT_OF_SCOPE' });
    // These names are routes under /api/decisions, not card ids. Reject path segments
    // before dispatch so a read cannot accidentally call list or policy endpoints.
    if (!id || !/^[A-Za-z0-9_-]+$/.test(id) || new Set(['history', 'metrics', 'policy']).has(id)) throw outOfScope();
    try {
      const res = await this.#authorizedRequest('GET', `/api/decisions/${encodeURIComponent(id)}`, { query: { workspaceFolder } });
      const decision = res?.json?.decision;
      if (res?.json?.ok !== true || !decision || typeof decision !== 'object' || Array.isArray(decision)
        || decision.id !== id || typeof decision.status !== 'string' || !decision.status) throw outOfScope();
      return res.json;
    } catch (error) {
      if (error?.code === 'OUT_OF_SCOPE') throw error;
      if (error instanceof CretliApiError && error.status === 404) {
        throw outOfScope();
      }
      throw error;
    }
  }

  async docRequest({ op, scope = {}, args = {} } = /** @type {any} */ ({})) {
    const { DOC_OPS } = await import('./docs/doc-ops.js');
    const spec = Object.hasOwn(DOC_OPS, op) ? DOC_OPS[op] : null;
    if (!spec) throw new Error(`Unknown Docs operation: ${String(op)}`);
    const { method = 'GET', path: pathname, query, body } = spec.http(args);
    const scoped = { workspaceId: scope.workspaceId, workspaceFile: scope.workspaceFile, workspaceFolder: scope.workspaceFolder };
    return (await this.#authorizedRequest(method, pathname, method === 'GET'
      ? { query: { ...query, ...scoped } } : { query: scoped, body })).json;
  }

  /** Runs one initiative op (lib/initiatives/initiative-ops.js) against the server API; scope is resolved server-side. */
  async initiativeRequest({ op, scope = {}, args = {} } = /** @type {any} */ ({})) {
    const spec = INITIATIVE_OPS[op];
    if (!spec) throw new Error(`Unknown initiative operation: ${String(op)}`);
    const { method, path: pathname, query, body } = spec.http(args);
    const scoped = { workspaceId: scope.workspaceId, workspaceFile: scope.workspaceFile, workspaceFolder: scope.workspaceFolder };
    const res = await this.#authorizedRequest(method, pathname, method === 'GET'
      ? { query: { ...scoped, ...query } }
      : { query: scoped, body });
    return res.json;
  }

  async workspaceWatcherUpdate(input = {}) {
    const workspaceFolder = String(input.workspaceFolder || '').trim();
    const action = String(input.action || 'configure').trim().toLowerCase();
    if (action === 'tick') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/tick', {
        body: { workspaceFolder },
      });
      return { ...res.json, view: await this.workspaceWatcherShow({ workspaceFolder }) };
    }
    if (action === 'run_cycle') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/run-cycle', {
        body: { workspaceFolder },
      });
      return { ...res.json, view: await this.workspaceWatcherShow({ workspaceFolder }) };
    }
    if (action === 'claim_next') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/claim-next', {
        body: {
          workspaceFolder,
          sourceChatId: input.sourceChatId,
          claimedByChatId: input.claimedByChatId,
          ttlMs: input.ttlMs,
        },
      }, { allowSoftDenial: true });
      return res.json;
    }
    if (action === 'reset_plan_requests') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/reset-plan-requests', {
        body: { workspaceFolder, todoId: input.todoId },
      });
      return res.json;
    }
    if (action === 'recover_todo') {
      const todoId = String(input.todoId || '').trim();
      const res = await this.#authorizedRequest('POST', `/api/workspace-watcher/todos/${encodeURIComponent(todoId)}/recover`, {
        body: {
          workspaceFolder,
          expectedUpdatedAt: input.expectedUpdatedAt,
          idempotencyKey: input.idempotencyKey,
        },
      }, { allowSoftDenial: true });
      return { ...res.json, view: res.json?.view || await this.workspaceWatcherShow({ workspaceFolder }) };
    }
    if (action === 'record_findings') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/findings', {
        body: {
          workspaceFolder,
          hash: input.findingsHash,
          todoId: input.todoId,
          findingsText: input.findingsText,
        },
      });
      return res.json;
    }
    if (action === 'report') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/report', {
        body: {
          workspaceFolder,
          sourceChatId: input.sourceChatId,
          outcome: input.outcome,
          todoIds: input.todoIds,
          cycleId: input.cycleId,
          reportId: input.reportId,
          message: input.message,
          reasonCode: input.reasonCode,
          reasonDate: input.reasonDate,
          options: input.options, recommended: input.recommended, why: input.why,
        },
      }, { allowSoftDenial: true });
      return { ...res.json, view: await this.workspaceWatcherShow({ workspaceFolder }) };
    }
    if (action === 'save_plan') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/save-plan', {
        body: {
          workspaceFolder,
          todoId: input.todoId,
          expectedUpdatedAt: input.expectedUpdatedAt,
          planMarkdown: input.planMarkdown,
          sourceChatId: input.sourceChatId,
        },
      });
      return res.json;
    }
    const res = await this.#authorizedRequest('PATCH', '/api/workspace-watcher', {
      body: {
        workspaceFolder,
        mode: input.mode,
        enabled: input.enabled,
        paused: input.paused,
        stopReason: input.stopReason,
        policy: input.policy,
      },
    });
    return { ...res.json, view: await this.workspaceWatcherShow({ workspaceFolder }) };
  }

  async workspaceWatcherScout(input = {}) {
    const workspaceFolder = String(input.workspaceFolder || '').trim();
    const action = String(input.action || 'list').trim().toLowerCase() || 'list';
    if (action === 'list') {
      const res = await this.#authorizedRequest('GET', '/api/workspace-watcher/scout', {
        query: {
          workspaceFolder,
          status: input.status,
          category: input.category,
          scoutId: input.scoutId || input.scout_id,
          max: input.max,
        },
      });
      return res.json;
    }
    const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/scout', {
      body: {
        workspaceFolder,
        action,
        ids: input.ids,
        id: input.id,
        findings: input.findings,
        text: input.text,
        status: input.status,
        category: input.category,
        scoutId: input.scoutId || input.scout_id,
        max: input.max,
        sourceChatId: input.sourceChatId,
        scanId: input.scanId,
        scoutSubmitToken: input.scoutSubmitToken || input.submitToken,
      },
    }, { allowSoftDenial: true });
    return res.json;
  }

  /**
   * Scout profile configuration surface (stage 4a). Mirrors the new REST
   * endpoints; a 409/404 surfaces as a CretliApiError the MCP layer maps back
   * onto CONFLICT / NOT_FOUND.
   *
   * @param {Record<string, any>} [input]
   * @returns {Promise<object>}
   */
  async workspaceWatcherScoutProfiles(input = {}) {
    const workspaceFolder = String(input.workspaceFolder || '').trim();
    const action = String(input.action || 'list').trim().toLowerCase() || 'list';
    const scoutId = String(input.scoutId || input.scout_id || '').trim();
    if (action === 'list') {
      const res = await this.#authorizedRequest('GET', '/api/workspace-watcher/scout/profiles', {
        query: { workspaceFolder },
      });
      return res.json;
    }
    if (action === 'get') {
      const res = await this.#authorizedRequest(
        'GET',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}`,
        { query: { workspaceFolder } },
      );
      return res.json;
    }
    if (action === 'create') {
      const res = await this.#authorizedRequest('POST', '/api/workspace-watcher/scout/profiles', {
        body: { workspaceFolder, profile: input.profile },
      });
      return res.json;
    }
    if (action === 'update') {
      const res = await this.#authorizedRequest(
        'PATCH',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}`,
        {
          body: {
            workspaceFolder,
            profile: input.profile,
            expectedRevision: input.expectedRevision ?? input.expected_revision,
          },
        },
      );
      return res.json;
    }
    if (action === 'duplicate') {
      const res = await this.#authorizedRequest(
        'POST',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}/duplicate`,
        { body: { workspaceFolder } },
      );
      return res.json;
    }
    if (action === 'archive') {
      const res = await this.#authorizedRequest(
        'POST',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}/archive`,
        { body: { workspaceFolder } },
      );
      return res.json;
    }
    if (action === 'preview') {
      const res = await this.#authorizedRequest(
        'GET',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}/preview`,
        { query: { workspaceFolder } },
      );
      return res.json;
    }
    if (action === 'history') {
      const res = await this.#authorizedRequest('GET', '/api/workspace-watcher/scout/history', {
        query: { workspaceFolder, scoutId: scoutId || undefined, max: input.max },
      });
      return res.json;
    }
    if (action === 'run') {
      if (!scoutId) throw new Error('scoutId is required for run');
      const res = await this.#authorizedRequest(
        'POST',
        `/api/workspace-watcher/scout/profiles/${encodeURIComponent(scoutId)}/run`,
        { body: { workspaceFolder } },
      );
      return res.json;
    }
    throw new Error('action must be one of: list, get, create, update, duplicate, archive, preview, history, run');
  }
}

/**
 * Resolve a chat reference: exact/short id prefix or unique title substring.
 *
 * @param {Array<Record<string, any>>} chats
 * @param {string} ref
 * @returns {{ chat: Record<string, any> } | { matches: Record<string, any>[] }}
 */
export function findChatByRef(chats, ref) {
  const value = String(ref || '').trim();
  if (!value) return { matches: [] };
  /** @type {Map<string, Record<string, any>>} */
  const candidates = new Map();
  const add = (chat) => candidates.set(chat.id, chat);
  const idPrefix = value.toLowerCase().replace(/[^0-9a-f-]/g, '');
  if (idPrefix.length >= 4) {
    for (const chat of chats) {
      if (String(chat.id || '').toLowerCase().startsWith(idPrefix)) add(chat);
    }
  }
  if (candidates.size === 0) {
    const needle = value.toLowerCase();
    for (const chat of chats) {
      if (String(chat.title || '').toLowerCase().includes(needle)) add(chat);
    }
  }
  if (candidates.size === 1) return { chat: [...candidates.values()][0] };
  return { matches: [...candidates.values()] };
}
